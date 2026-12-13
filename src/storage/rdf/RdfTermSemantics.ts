import { createHash, randomUUID } from 'node:crypto';
import { DataFactory, termToId } from 'n3';
import type { Literal, Term } from '@rdfjs/types';
import { rdfExpressionBlankNode, rdfExpressionNow } from './RdfExpressionContext';
import type {
  RdfBindingRow, RdfCastDatatype, RdfDateTimeFunction, RdfNumericBinaryOperator, RdfNumericUnaryFunction,
  RdfQueryAggregate, RdfScalarFunction,
} from './types';

export function joinSolutionMappings(left: RdfBindingRow[], right: RdfBindingRow[]): RdfBindingRow[] {
  const output: RdfBindingRow[] = [];
  for (const leftRow of left) {
    for (const rightRow of right) {
      const compatible = Object.entries(rightRow).every(([name, term]) =>
        !Object.prototype.hasOwnProperty.call(leftRow, name) || leftRow[name].equals(term));
      if (compatible) output.push({ ...leftRow, ...rightRow });
    }
  }
  return output;
}

export function hasCompatibleSharedBinding(left: RdfBindingRow, right: RdfBindingRow, graphPartitionVariable?: string): boolean {
  if (graphPartitionVariable !== undefined) {
    const graph = left[graphPartitionVariable];
    const otherGraph = right[graphPartitionVariable];
    if (!graph || !otherGraph || !graph.equals(otherGraph)) return false;
  }
  let sharesVariable = false;
  for (const [name, term] of Object.entries(right)) {
    if (name === graphPartitionVariable) continue;
    if (!Object.prototype.hasOwnProperty.call(left, name)) continue;
    const bound = left[name];
    if (!bound.equals(term)) return false;
    sharesVariable = true;
  }
  return sharesVariable;
}

export const RDF_NUMERIC_DATATYPES = [
  'http://www.w3.org/2001/XMLSchema#integer',
  'http://www.w3.org/2001/XMLSchema#decimal',
  'http://www.w3.org/2001/XMLSchema#double',
  'http://www.w3.org/2001/XMLSchema#float',
  'http://www.w3.org/2001/XMLSchema#long',
  'http://www.w3.org/2001/XMLSchema#int',
  'http://www.w3.org/2001/XMLSchema#short',
  'http://www.w3.org/2001/XMLSchema#byte',
  'http://www.w3.org/2001/XMLSchema#nonNegativeInteger',
  'http://www.w3.org/2001/XMLSchema#nonPositiveInteger',
  'http://www.w3.org/2001/XMLSchema#positiveInteger',
  'http://www.w3.org/2001/XMLSchema#negativeInteger',
  'http://www.w3.org/2001/XMLSchema#unsignedLong',
  'http://www.w3.org/2001/XMLSchema#unsignedInt',
  'http://www.w3.org/2001/XMLSchema#unsignedShort',
  'http://www.w3.org/2001/XMLSchema#unsignedByte',
] as const;

export function isRdfNumericDatatype(datatype: string): boolean {
  return RDF_NUMERIC_DATATYPES.includes(datatype as typeof RDF_NUMERIC_DATATYPES[number]);
}

export function isFiniteNumericLexical(value: string | number): boolean {
  return Number.isFinite(Number(value));
}

export function rdfNumericValue(value: string | number): number {
  return Number(value);
}

export function isRdfNumericTerm(term: Term): boolean {
  return term.termType === 'Literal'
    && isRdfNumericDatatype(term.datatype.value)
    && isFiniteNumericLexical(term.value);
}

/**
 * Completes the numeric ORDER BY relation where SPARQL value comparison is
 * unordered: Xpod and QLever place NaN after every other numeric value.
 * All non-NaN comparisons stay owned by the query evaluator.
 */
export function compareRdfNumericNaNOrder(left: Term | undefined, right: Term | undefined): -1 | 0 | 1 | undefined {
  if (!isRdfNumericLiteral(left) || !isRdfNumericLiteral(right)) {
    return undefined;
  }
  const leftNaN = isRdfNaNTerm(left);
  const rightNaN = isRdfNaNTerm(right);
  if (!leftNaN && !rightNaN) {
    return undefined;
  }
  if (leftNaN === rightNaN) {
    return 0;
  }
  return leftNaN ? 1 : -1;
}

export function requiresSparqlAggregation(aggregate: RdfQueryAggregate): boolean {
  return aggregate.sparqlSemantics === true || aggregate.type === 'group_concat' || aggregate.type === 'sample';
}

export function sparqlAggregateLiteral(bindings: RdfBindingRow[], aggregate: RdfQueryAggregate): Term | undefined {
  const { type, variable, distinct } = aggregate;
  if (!variable || type === 'count') return undefined;
  if (type === 'min' || type === 'max') return sparqlExtremum(bindings, variable, type === 'max');
  if (type === 'sample') return bindings.find((binding) => binding[variable] !== undefined)?.[variable];
  if (type === 'group_concat') return sparqlGroupConcat(bindings, variable, aggregate.separator ?? ' ', distinct);
  const values: Literal[] = [];
  const seen = new Set<string>();
  let unbound = false;
  for (const binding of bindings) {
    const term = binding[variable];
    if (!term) {
      unbound = true;
      continue;
    }
    if (term.termType !== 'Literal' || !isRdfNumericTermType(term)) return undefined;
    if (distinct) {
      const key = JSON.stringify([term.value, term.datatype.value]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    values.push(term);
  }
  // AVG yields integer zero when COUNT is zero. Otherwise an unbound
  // argument produces an error in SUM, including the SUM used by AVG.
  if (type === 'avg' && values.length === 0) return numericLiteral('0', 'integer');
  if (unbound) return undefined;
  return sparqlNumericTotal(values, type === 'avg');
}

function sparqlGroupConcat(bindings: RdfBindingRow[], variable: string, separator: string, distinct?: boolean): Literal | undefined {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const term = binding[variable];
    if (!isStringLiteral(term)) return undefined;
    if (distinct) {
      const key = JSON.stringify([term.value, term.language, term.datatype.value]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    values.push(term.value);
  }
  return DataFactory.literal(values.join(separator));
}

function sparqlExtremum(bindings: RdfBindingRow[], variable: string, maximum: boolean): Term | undefined {
  let result: Term | undefined;
  for (const binding of bindings) {
    const term = binding[variable];
    if (!term) continue;
    if (!result || (maximum ? compareSparqlExtremaTerms(term, result) > 0 : compareSparqlExtremaTerms(term, result) < 0)) {
      result = term;
    }
  }
  return result;
}

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function numericLiteral(value: string, datatype: 'integer' | 'decimal' | 'float' | 'double'): Literal {
  return DataFactory.literal(value, DataFactory.namedNode(XSD + datatype));
}

function sparqlNumericTotal(values: Literal[], average: boolean): Literal {
  const hasDouble = values.some((term) => term.datatype.value === XSD + 'double');
  const hasFloat = values.some((term) => term.datatype.value === XSD + 'float');
  if (hasDouble || hasFloat) {
    const cast = hasDouble ? Number : Math.fround;
    const sum = values.reduce((accumulated, term) => cast(accumulated + cast(floatingNumericValue(term))), 0);
    const result = average ? cast(sum / cast(values.length)) : sum;
    const lexical = result === Infinity ? 'INF' : result === -Infinity ? '-INF' : String(result);
    return numericLiteral(lexical, hasDouble ? 'double' : 'float');
  }
  const fractionDigits = values.reduce((scale, term) => Math.max(scale, decimalScale(term.value)), 0);
  const sum = values.reduce((total, term) => total + scaledDecimal(term.value, fractionDigits), 0n);
  if (average) {
    // Keep the input scale and add precision for non-terminating quotients.
    const extraScale = 24;
    const dividend = sum * 10n ** BigInt(extraScale);
    const quotient = divideRoundedHalfEven(dividend, BigInt(values.length));
    return numericLiteral(decimalLexical(quotient, fractionDigits + extraScale), 'decimal');
  }
  return values.some((term) => term.datatype.value === XSD + 'decimal')
    ? numericLiteral(decimalLexical(sum, fractionDigits), 'decimal')
    : numericLiteral(String(sum), 'integer');
}

function divideRoundedHalfEven(dividend: bigint, positiveDivisor: bigint): bigint {
  const quotient = dividend / positiveDivisor;
  const remainder = dividend % positiveDivisor;
  const doubled = (remainder < 0n ? -remainder : remainder) * 2n;
  if (doubled > positiveDivisor || (doubled === positiveDivisor && quotient % 2n !== 0n)) {
    return quotient + (dividend < 0n ? -1n : 1n);
  }
  return quotient;
}

function decimalLexical(value: bigint, scale: number): string {
  const absolute = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  const point = absolute.length - scale;
  const fraction = absolute.slice(point).replace(/0+$/u, '');
  return (value < 0n ? '-' : '') + absolute.slice(0, point) + (fraction ? '.' + fraction : '');
}

export function compareSparqlOrderTerms(left: Term | undefined, right: Term | undefined, rdfTermOrder = false): number {
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  if (rdfTermOrder) return compareSparqlExtremaTerms(left, right);
  if (isRdfNumericTerm(left) && isRdfNumericTerm(right)) {
    const difference = rdfNumericValue(left.value) - rdfNumericValue(right.value);
    return difference < 0 ? -1 : difference > 0 ? 1 : 0;
  }
  if (left.termType === 'Literal' && right.termType === 'Literal'
    && left.datatype.value === XSD_STRING && right.datatype.value === XSD_STRING) {
    return compareSparqlExtremaTerms(left, right);
  }
  return termToId(left as Parameters<typeof termToId>[0]).localeCompare(termToId(right as Parameters<typeof termToId>[0]));
}

export function compareSparqlExtremaTerms(left: Term, right: Term): number {
  if (left.termType === 'Literal' && right.termType === 'Literal') {
    const numericOrder = compareNumericLiterals(left, right);
    if (numericOrder !== undefined) return numericOrder;
    if (left.datatype.value === right.datatype.value && !left.language && !right.language) {
      if (left.datatype.value === XSD + 'dateTime' && [left, right].every(({ value }) => /(?:Z|[+-]\d{2}:\d{2})$/u.test(value))) {
        const leftTime = Date.parse(left.value);
        const rightTime = Date.parse(right.value);
        if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
          if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
          const fraction = (value: string) => '0.' + (value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1] ?? '0');
          return compareDecimalLexical(fraction(left.value), fraction(right.value));
        }
      }
      if (left.datatype.value === XSD + 'boolean' && [left, right].every(({ value }) => /^(?:true|false|0|1)$/u.test(value))) {
        const booleanOrder = (value: string): number => value === 'true' || value === '1' ? 1 : 0;
        return booleanOrder(left.value) - booleanOrder(right.value);
      }
    }
  }
  return compareRdfTermKinds(left, right) || compareLexical(left.value, right.value)
    || (left.termType === 'Literal' && right.termType === 'Literal'
      ? compareLexical(left.datatype.value, right.datatype.value) || compareLexical(left.language, right.language) : 0);
}

function compareRdfTermKinds(left: Term, right: Term): number {
  const rank = (term: Term) => term.termType === 'BlankNode' ? 0 : term.termType === 'NamedNode' ? 1 : 2;
  return rank(left) - rank(right);
}

function compareLexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNumericLiterals(left: Literal, right: Literal): number | undefined {
  if (!isRdfNumericTermType(left) || !isRdfNumericTermType(right)) return undefined;
  if (!isFloatingType(left) && !isFloatingType(right)) return compareDecimalLexical(left.value, right.value);
  const nanOrder = compareRdfNumericNaNOrder(left, right);
  if (nanOrder !== undefined) return nanOrder;
  const useFloat = left.datatype.value !== XSD + 'double' && right.datatype.value !== XSD + 'double';
  const cast = useFloat ? Math.fround : Number;
  const leftNumber = cast(floatingNumericValue(left));
  const rightNumber = cast(floatingNumericValue(right));
  return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
}

function floatingNumericValue(term: Literal): number {
  const value = Number(term.value.replace(/INF$/u, 'Infinity'));
  return term.datatype.value === XSD + 'float' ? Math.fround(value) : value;
}

function isFloatingType(term: Literal): boolean {
  return term.datatype.value === XSD + 'float' || term.datatype.value === XSD + 'double';
}

function isRdfNumericTermType(term: Literal): boolean {
  if (!isRdfNumericDatatype(term.datatype.value)) return false;
  if (isFloatingType(term)) return /^(?:NaN|[-+]?INF|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)$/u.test(term.value);
  if (term.datatype.value === XSD + 'decimal') return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(term.value);
  return /^[-+]?\d+$/u.test(term.value);
}

function compareDecimalLexical(left: string, right: string): number {
  const scale = Math.max(decimalScale(left), decimalScale(right));
  const leftNumber = scaledDecimal(left, scale);
  const rightNumber = scaledDecimal(right, scale);
  return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
}

function decimalScale(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}

function scaledDecimal(value: string, scale: number): bigint {
  const [integer, fraction = ''] = value.split('.');
  return BigInt(integer + fraction.padEnd(scale, '0'));
}

function isRdfNumericLiteral(term: Term | undefined): term is Term & { termType: 'Literal' } {
  return term?.termType === 'Literal' && isRdfNumericDatatype(term.datatype.value);
}

function isRdfNaNTerm(term: Term & { termType: 'Literal' }): boolean {
  const datatype = term.datatype.value;
  return term.value === 'NaN'
    && (datatype === 'http://www.w3.org/2001/XMLSchema#double'
      || datatype === 'http://www.w3.org/2001/XMLSchema#float');
}

const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

const RDF_SCALAR_ARITY: Readonly<Record<RdfScalarFunction, number | readonly number[] | { minimum: number }>> = {
  '+': 2,
  '-': 2,
  '*': 2,
  '/': 2,
  abs: 1,
  ceil: 1,
  floor: 1,
  round: 1,
  uplus: 1,
  uminus: 1,
  in: { minimum: 1 },
  notin: { minimum: 1 },
  '=': 2,
  '!=': 2,
  '<': 2,
  '<=': 2,
  '>': 2,
  '>=': 2,
  '!': 1,
  '&&': 2,
  '||': 2,
  bound: 1,
  isiri: 1,
  isuri: 1,
  isblank: 1,
  isliteral: 1,
  isnumeric: 1,
  sameterm: 2,
  regex: [2, 3],
  langmatches: 2,
  datatype: 1,
  lang: 1,
  str: 1,
  strlen: 1,
  now: 0,
  rand: 0,
  uuid: 0,
  struuid: 0,
  bnode: [0, 1],
  strbefore: 2,
  strafter: 2,
  strstarts: 2,
  strends: 2,
  contains: 2,
  encode_for_uri: 1,
  replace: [3, 4],
  year: 1,
  month: 1,
  day: 1,
  hours: 1,
  minutes: 1,
  seconds: 1,
  timezone: 1,
  tz: 1,
  'xsd:string': 1,
  'xsd:boolean': 1,
  'xsd:integer': 1,
  'xsd:decimal': 1,
  'xsd:float': 1,
  'xsd:double': 1,
  'xsd:datetime': 1,
  md5: 1,
  sha1: 1,
  sha256: 1,
  sha384: 1,
  sha512: 1,
};

export function isRdfScalarFunction(name: string): name is RdfScalarFunction {
  return Object.prototype.hasOwnProperty.call(RDF_SCALAR_ARITY, name);
}

export function hasRdfScalarArity(name: RdfScalarFunction, length: number): boolean {
  const arity = RDF_SCALAR_ARITY[name];
  if (typeof arity === 'number') return length === arity;
  return 'minimum' in arity ? length >= arity.minimum : arity.includes(length);
}

export function effectiveRdfBoolean(term?: Term): boolean | undefined {
  if (term?.termType !== 'Literal') return undefined;
  const datatype = term.datatype.value;
  if (datatype === XSD_STRING) return term.value.length > 0;
  if (datatype === XSD + 'boolean' || isRdfNumericDatatype(datatype)) {
    return castRdfLiteral('boolean', term)?.value === 'true';
  }
  return undefined;
}

export function evaluateRdfScalarFunction(functionName: RdfScalarFunction, args: (Term | undefined)[],
  binding?: RdfBindingRow): Term | undefined {
  if (!hasRdfScalarArity(functionName, args.length)) return undefined;
  const [left, right] = args;
  switch (functionName) {
    case 'in':
    case 'notin':
      return membershipResult(args, functionName === 'notin');
    case '=':
    case '!=': {
      const equal = sparqlValueEquals(left, right);
      return equal === undefined ? undefined : booleanLiteral(functionName === '=' ? equal : !equal);
    }
    case '<':
    case '<=':
    case '>':
    case '>=':
      return sparqlOrdering(functionName, left, right);
    case '!': {
      const value = effectiveRdfBoolean(left);
      return value === undefined ? undefined : booleanLiteral(!value);
    }
    case '&&':
    case '||': {
      const l = effectiveRdfBoolean(left);
      const r = effectiveRdfBoolean(right);
      const decisive = functionName === '||';
      if (l === decisive || r === decisive) return booleanLiteral(decisive);
      return l === undefined || r === undefined ? undefined : booleanLiteral(!decisive);
    }
    case 'bound':
      return booleanLiteral(left !== undefined);
    case 'isiri':
    case 'isuri':
      return left && booleanLiteral(left.termType === 'NamedNode');
    case 'isblank':
      return left && booleanLiteral(left.termType === 'BlankNode');
    case 'isliteral':
      return left && booleanLiteral(left.termType === 'Literal');
    case 'isnumeric':
      return left && booleanLiteral(left.termType === 'Literal' && isRdfNumericTermType(left));
    case 'sameterm':
      return left && right && booleanLiteral(left.equals(right));
    case 'langmatches': {
      if (!isSimpleString(left) || !isSimpleString(right)) return undefined;
      const tag = left.value.toLowerCase();
      const range = right.value.toLowerCase();
      return booleanLiteral(range === '*' ? tag.length > 0 : tag === range || tag.startsWith(range + '-'));
    }
    case 'regex': {
      const flags = args[2];
      if (!isStringLiteral(left) || !isSimpleString(right) || (args.length === 3 && !isSimpleString(flags))) return undefined;
      const expression = compileSparqlRegex(right.value, flags?.value ?? '');
      return expression && booleanLiteral(expression.test(left.value));
    }
    case '+':
    case '-':
    case '*':
    case '/':
      if (left?.termType !== 'Literal' || right?.termType !== 'Literal'
        || !isRdfNumericTermType(left) || !isRdfNumericTermType(right)) return undefined;
      return numericBinary(functionName, left, right);
    case 'abs':
    case 'ceil':
    case 'floor':
    case 'round':
    case 'uplus':
    case 'uminus':
      return left?.termType === 'Literal' && isRdfNumericTermType(left) ? numericUnary(functionName, left) : undefined;
    case 'datatype':
      return left?.termType === 'Literal' ? left.datatype : undefined;
    case 'lang':
      return left?.termType === 'Literal' ? DataFactory.literal(left.language) : undefined;
    case 'str':
      return left?.termType === 'Literal' || left?.termType === 'NamedNode' ? DataFactory.literal(left.value) : undefined;
    case 'strlen': {
      const length = sparqlStringLength(left);
      return length === undefined ? undefined : numericLiteral(String(length), 'integer');
    }
    case 'now':
      return rdfExpressionNow();
    case 'rand':
      return numericLiteral(String(Math.random()), 'double');
    case 'uuid':
      return DataFactory.namedNode('urn:uuid:' + randomUUID());
    case 'struuid':
      return DataFactory.literal(randomUUID());
    case 'bnode':
      return args.length === 0 || isSimpleString(left) ? rdfExpressionBlankNode(binding, left?.value) : undefined;
    case 'strbefore':
    case 'strafter':
    case 'strstarts':
    case 'strends':
    case 'contains':
      if (!isStringLiteral(left) || !isStringLiteral(right)) return undefined;
      if (right.language && right.language.toLowerCase() !== left.language.toLowerCase()) return undefined;
      if (functionName === 'strstarts') return booleanLiteral(left.value.startsWith(right.value));
      if (functionName === 'strends') return booleanLiteral(left.value.endsWith(right.value));
      if (functionName === 'contains') return booleanLiteral(left.value.includes(right.value));
      return sparqlSplitString(left, right, functionName === 'strafter');
    case 'encode_for_uri':
      if (!isStringLiteral(left)) return undefined;
      try {
        return DataFactory.literal(encodeURIComponent(left.value).replace(/[!'()*]/gu,
          (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase()));
      } catch {
        return undefined;
      }
    case 'replace':
      return sparqlReplace(args);
    case 'year':
    case 'month':
    case 'day':
    case 'hours':
    case 'minutes':
    case 'seconds':
    case 'timezone':
    case 'tz':
      return dateTimeComponent(functionName, left);
    case 'xsd:datetime':
      return castRdfLiteral('dateTime', left);
    case 'xsd:string':
    case 'xsd:boolean':
    case 'xsd:integer':
    case 'xsd:decimal':
    case 'xsd:float':
    case 'xsd:double':
      return castRdfLiteral(functionName.split(':', 2)[1] as RdfCastDatatype, left);
    case 'md5':
    case 'sha1':
    case 'sha256':
    case 'sha384':
    case 'sha512':
      return isSimpleString(left)
        ? DataFactory.literal(createHash(functionName).update(left.value, 'utf8').digest('hex'))
        : undefined;
  }
}

function sparqlOrdering(operator: '<' | '<=' | '>' | '>=', left?: Term, right?: Term): Literal | undefined {
  if (left?.termType !== 'Literal' || right?.termType !== 'Literal') return undefined;
  const lt = left.datatype.value;
  const rt = right.datatype.value;
  let comparison: number | undefined;
  if (isRdfNumericDatatype(lt) && isRdfNumericDatatype(rt)) {
    comparison = compareNumericLiterals(left, right);
    if (comparison !== undefined && (isRdfNaNTerm(left) || isRdfNaNTerm(right))) return booleanLiteral(false);
  } else if (lt === XSD_STRING && rt === XSD_STRING) {
    comparison = compareLexical(left.value, right.value);
  } else if (lt === XSD + 'boolean' && rt === lt) {
    const l = parseBooleanLiteral(trimXmlWhitespace(left.value));
    const r = parseBooleanLiteral(trimXmlWhitespace(right.value));
    if (l && r) comparison = compareLexical(l.value, r.value);
  } else if ((lt === XSD + 'dateTime' || lt === XSD + 'dateTimeStamp')
    && (rt === XSD + 'dateTime' || rt === XSD + 'dateTimeStamp')) {
    const l = parseRdfDateTime(trimXmlWhitespace(left.value), lt === XSD + 'dateTimeStamp');
    const r = parseRdfDateTime(trimXmlWhitespace(right.value), rt === XSD + 'dateTimeStamp');
    if (l && r && Boolean(l.zone) === Boolean(r.zone)) {
      const lSeconds = dateTimeSeconds(l);
      const rSeconds = dateTimeSeconds(r);
      comparison = lSeconds < rSeconds ? -1 : lSeconds > rSeconds ? 1 : compareLexical(l.fractionalSeconds, r.fractionalSeconds);
    }
  }
  if (comparison === undefined) return undefined;
  if (comparison === 0) return booleanLiteral(operator === '<=' || operator === '>=');
  return booleanLiteral(operator.startsWith('<') ? comparison < 0 : comparison > 0);
}

function membershipResult(args: (Term | undefined)[], negated: boolean): Literal | undefined {
  const [left, ...candidates] = args;
  let errored = false;
  for (const candidate of candidates) {
    const equal = sparqlValueEquals(left, candidate);
    if (equal === true) return booleanLiteral(!negated);
    if (equal === undefined) errored = true;
  }
  return errored ? undefined : booleanLiteral(negated);
}

function sparqlValueEquals(left?: Term, right?: Term): boolean | undefined {
  if (!left || !right) return undefined;
  if (left.termType !== 'Literal' || right.termType !== 'Literal') return left.equals(right);
  const lt = left.datatype.value;
  const rt = right.datatype.value;
  if (isRdfNumericDatatype(lt) && isRdfNumericDatatype(rt)) {
    const comparison = compareNumericLiterals(left, right);
    if (comparison === undefined) return undefined;
    return !isRdfNaNTerm(left) && !isRdfNaNTerm(right) && comparison === 0;
  }
  if (lt === XSD + 'boolean' && rt === lt) {
    const l = parseBooleanLiteral(trimXmlWhitespace(left.value));
    const r = parseBooleanLiteral(trimXmlWhitespace(right.value));
    return l && r ? l.value === r.value : undefined;
  }
  if ((lt === XSD + 'dateTime' || lt === XSD + 'dateTimeStamp')
    && (rt === XSD + 'dateTime' || rt === XSD + 'dateTimeStamp')) {
    const l = parseRdfDateTime(trimXmlWhitespace(left.value), lt === XSD + 'dateTimeStamp');
    const r = parseRdfDateTime(trimXmlWhitespace(right.value), rt === XSD + 'dateTimeStamp');
    return l && r ? dateTimeSeconds(l) === dateTimeSeconds(r) && l.fractionalSeconds === r.fractionalSeconds : undefined;
  }
  if (isStringLiteral(left) && isStringLiteral(right)) return left.equals(right);
  return left.equals(right) ? true : undefined;
}

function dateTimeSeconds(date: NonNullable<ReturnType<typeof parseRdfDateTime>>): bigint {
  const year = date.month <= 2 ? date.year - 1n : date.year;
  const era = (year < 0n ? year - 399n : year) / 400n;
  const relativeYear = year - era * 400n;
  const month = date.month + (date.month > 2 ? -3 : 9);
  const days = era * 146097n + relativeYear * 365n + relativeYear / 4n - relativeYear / 100n
    + BigInt(Math.floor((153 * month + 2) / 5) + date.day - 1);
  const offset = date.zone.length === 6
    ? (date.zone.startsWith('-') ? -1 : 1) * (Number(date.zone.slice(1, 3)) * 60 + Number(date.zone.slice(4)))
    : 0;
  return days * 86400n + BigInt((date.hours * 60 + date.minutes - offset) * 60 + date.seconds);
}

function numericBinary(operator: RdfNumericBinaryOperator, left: Literal, right: Literal): Literal | undefined {
  const datatypes = [left.datatype.value, right.datatype.value];
  const hasDouble = datatypes.includes(XSD + 'double');
  if (hasDouble || datatypes.includes(XSD + 'float')) {
    const promote = hasDouble ? Number : Math.fround;
    const l = promote(floatingNumericValue(left));
    const r = promote(floatingNumericValue(right));
    const value = operator === '+' ? l + r : operator === '-' ? l - r : operator === '*' ? l * r : l / r;
    return numericLiteral(serializeFloating(promote(value)), hasDouble ? 'double' : 'float');
  }
  const type = operator === '/' || datatypes.includes(XSD + 'decimal') ? 'decimal' : 'integer';
  const leftScale = decimalScale(left.value);
  const rightScale = decimalScale(right.value);
  if (operator === '*') {
    const product = scaledDecimal(left.value, leftScale) * scaledDecimal(right.value, rightScale);
    return numericLiteral(decimalLexical(product, leftScale + rightScale), type);
  }
  const scale = Math.max(leftScale, rightScale);
  const l = scaledDecimal(left.value, scale);
  const r = scaledDecimal(right.value, scale);
  if (operator !== '/') return numericLiteral(decimalLexical(operator === '+' ? l + r : l - r, scale), type);
  if (r === 0n) return undefined;
  // The shared scale cancels. Keep precision even when the denominator is much larger.
  const numerator = r < 0n ? -l : l;
  const divisor = r < 0n ? -r : r;
  const precision = 24 + Math.max(0, String(divisor).length - String(numerator < 0n ? -numerator : numerator).length);
  const quotient = divideRoundedHalfEven(numerator * 10n ** BigInt(precision), divisor);
  return numericLiteral(decimalLexical(quotient, precision), type);
}

const FLOATING_UNARY_OPERATIONS: Record<RdfNumericUnaryFunction, (value: number) => number> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  uplus: (value) => value,
  uminus: (value) => -value,
};

function numericUnary(operator: RdfNumericUnaryFunction, term: Literal): Literal {
  if (isFloatingType(term)) {
    const value = FLOATING_UNARY_OPERATIONS[operator](floatingNumericValue(term));
    return numericLiteral(serializeFloating(value),
      term.datatype.value === XSD + 'float' ? 'float' : 'double');
  }
  const type = term.datatype.value === XSD + 'decimal' ? 'decimal' : 'integer';
  const scale = decimalScale(term.value);
  const value = scaledDecimal(term.value, scale);
  if (operator === 'uplus') return numericLiteral(decimalLexical(value, scale), type);
  if (operator === 'uminus') return numericLiteral(decimalLexical(-value, scale), type);
  if (operator === 'abs') return numericLiteral(decimalLexical(value < 0n ? -value : value, scale), type);
  const divisor = 10n ** BigInt(scale);
  let result = value / divisor;
  const remainder = value % divisor;
  if (operator === 'floor' && remainder < 0n) result -= 1n;
  if (operator === 'ceil' && remainder > 0n) result += 1n;
  if (operator === 'round') {
    if (2n * remainder >= divisor) result += 1n;
    if (2n * remainder < -divisor) result -= 1n;
  }
  return numericLiteral(String(result), type);
}

function trimXmlWhitespace(value: string): string {
  return value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/gu, '');
}

function castRdfLiteral(target: RdfCastDatatype, term: Term | undefined): Literal | undefined {
  if (term?.termType === 'NamedNode' && target === 'string') return DataFactory.literal(term.value);
  if (term?.termType !== 'Literal') return undefined;
  const value = trimXmlWhitespace(term.value);
  const datatype = term.datatype.value;
  const dateInput = datatype === XSD + 'dateTime' || datatype === XSD + 'dateTimeStamp';
  if (dateInput || target === 'dateTime') {
    if ((target !== 'dateTime' && target !== 'string') || (!dateInput && !isSimpleString(term))) return undefined;
    const date = parseRdfDateTime(value, datatype === XSD + 'dateTimeStamp');
    if (!date) return undefined;
    // Casting to dateTime retains the explicit offset for later TZ and HOURS calls.
    return target === 'string' ? DataFactory.literal(formatRdfDateTime(date))
      : DataFactory.literal(value, DataFactory.namedNode(XSD + 'dateTime'));
  }
  if (datatype === XSD_STRING) {
    if (target === 'string') return term;
    if (target === 'boolean') return parseBooleanLiteral(value);
    const candidate = numericLiteral(value, target);
    if (!isRdfNumericTermType(candidate)) return undefined;
    if (target === 'integer' || target === 'decimal') return numericLiteral(normalizeDecimal(value), target);
    return numericLiteral(serializeFloating(floatingNumericValue(candidate)), target);
  }
  if (datatype === XSD + 'boolean') {
    const bool = parseBooleanLiteral(value);
    if (!bool || target === 'boolean') return bool;
    if (target === 'string') return DataFactory.literal(bool.value);
    return numericLiteral(bool.value === 'true' ? '1' : '0', target);
  }
  const source = DataFactory.literal(value, term.datatype);
  if (!isRdfNumericTermType(source)) return undefined;
  const floating = isFloatingType(source);
  const numeric = floatingNumericValue(source);
  if (target === 'boolean') return booleanLiteral(floating
    ? numeric !== 0 && !Number.isNaN(numeric)
    : scaledDecimal(value, decimalScale(value)) !== 0n);
  if (target === 'float' || target === 'double') {
    return numericLiteral(serializeFloating(target === 'float' ? Math.fround(numeric) : numeric), target);
  }
  if (target === 'string') return DataFactory.literal(floating
    ? floatingToString(numeric, datatype === XSD + 'float') : normalizeDecimal(value));
  if (floating && !Number.isFinite(numeric)) return undefined;
  if (target === 'integer') {
    const scale = decimalScale(value);
    const integer = floating ? BigInt(Math.trunc(numeric)) : scaledDecimal(value, scale) / (10n ** BigInt(scale));
    return numericLiteral(String(integer), 'integer');
  }
  return numericLiteral(normalizeDecimal(floating ? expandExponent(String(numeric)) : value), 'decimal');
}

function parseBooleanLiteral(value: string): Literal | undefined {
  if (value === 'true' || value === '1') return booleanLiteral(true);
  if (value === 'false' || value === '0') return booleanLiteral(false);
  return undefined;
}

function normalizeDecimal(value: string): string {
  const scale = decimalScale(value);
  return decimalLexical(scaledDecimal(value, scale), scale);
}

function serializeFloating(value: number): string {
  if (value === Infinity) return 'INF';
  if (value === -Infinity) return '-INF';
  return Object.is(value, -0) ? '-0' : String(value);
}

function floatingToString(value: number, single: boolean): string {
  if (!Number.isFinite(value) || value === 0) return serializeFloating(value);
  let shortest = String(value);
  if (single) {
    for (let digits = 1; digits <= 9; digits += 1) {
      const candidate = value.toPrecision(digits);
      if (Math.fround(Number(candidate)) !== value) continue;
      shortest = String(Number(candidate));
      break;
    }
  }
  const magnitude = Math.abs(value);
  if (magnitude >= 1e-6 && magnitude < 1e6) return expandExponent(shortest);
  const [mantissa, exponent] = Number(shortest).toExponential().split('e');
  return (mantissa.includes('.') ? mantissa : mantissa + '.0') + 'E' + Number(exponent);
}

function expandExponent(value: string): string {
  const [mantissa, exponent] = value.split('e');
  if (!exponent) return value;
  const sign = mantissa.startsWith('-') ? '-' : '';
  const [integer, fraction = ''] = mantissa.slice(sign.length).split('.');
  const digits = integer + fraction;
  const point = integer.length + Number(exponent);
  if (point <= 0) return sign + '0.' + '0'.repeat(-point) + digits;
  if (point >= digits.length) return sign + digits.padEnd(point, '0');
  return sign + digits.slice(0, point) + '.' + digits.slice(point);
}

function parseRdfDateTime(lexical: string, requiresTimezone: boolean) {
  const date = /^(-?(?:\d{4}|[1-9]\d{4,}))-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-4]):([0-5]\d):([0-5]\d)(\.\d+)?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/u.exec(lexical);
  if (!date) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = '', zone = ''] = date;
  if (requiresTimezone && !zone) return undefined;
  let year = BigInt(yearText);
  let month = Number(monthText);
  let day = Number(dayText);
  let hours = Number(hourText);
  const minutes = Number(minuteText);
  const seconds = Number(secondText);
  const leap = year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > monthDays) return undefined;
  const fractionalSeconds = fraction.replace(/0+$/u, '').replace(/\.$/u, '');
  if (hours === 24) {
    if (minutes || seconds || fractionalSeconds) return undefined;
    hours = 0;
    day += 1;
    if (day > monthDays) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1n;
      }
    }
  }
  return { year, month, day, hours, minutes, seconds, fractionalSeconds, zone };
}

function formatRdfDateTime(date: NonNullable<ReturnType<typeof parseRdfDateTime>>): string {
  const { year, month, day, hours, minutes, seconds, fractionalSeconds, zone } = date;
  const pad = (value: number) => String(value).padStart(2, '0');
  const yearText = (year < 0n ? '-' : '') + String(year < 0n ? -year : year).padStart(4, '0');
  const suffix = zone === '+00:00' || zone === '-00:00' ? 'Z' : zone;
  return yearText + '-' + pad(month) + '-' + pad(day) + 'T' + pad(hours) + ':' + pad(minutes) + ':' + pad(seconds)
    + fractionalSeconds + suffix;
}

function dateTimeComponent(functionName: RdfDateTimeFunction, term: Term | undefined): Literal | undefined {
  if (term?.termType !== 'Literal') return undefined;
  const datatype = term.datatype.value;
  if (datatype === XSD + 'date') {
    if (functionName !== 'year' && functionName !== 'month' && functionName !== 'day') return undefined;
    // The QLever backend also accepts xsd:date for calendar components.
    // Reuse the dateTime calendar and timezone validation without exposing a clock.
    const lexical = trimXmlWhitespace(term.value);
    const matched = /^(-?\d{4,}-\d\d-\d\d)(Z|[+-]\d\d:\d\d)?$/u.exec(lexical);
    const date = matched && parseRdfDateTime(`${matched[1]}T00:00:00${matched[2] ?? ''}`, false);
    return date ? numericLiteral(String(date[functionName]), 'integer') : undefined;
  }
  if (datatype !== XSD + 'dateTime' && datatype !== XSD + 'dateTimeStamp') return undefined;
  const date = parseRdfDateTime(trimXmlWhitespace(term.value), datatype === XSD + 'dateTimeStamp');
  if (!date) return undefined;
  if (functionName === 'tz') return DataFactory.literal(date.zone);
  if (functionName === 'timezone') return timezoneDuration(date.zone);
  if (functionName === 'seconds') return numericLiteral(String(date.seconds) + date.fractionalSeconds, 'decimal');
  return numericLiteral(String(date[functionName]), 'integer');
}

function timezoneDuration(zone: string): Literal | undefined {
  if (!zone) return undefined;
  const hours = Number(zone.slice(1, 3));
  const minutes = Number(zone.slice(4));
  const offset = hours || minutes
    ? (zone.startsWith('-') ? '-PT' : 'PT') + (hours ? hours + 'H' : '') + (minutes ? minutes + 'M' : '')
    : 'PT0S';
  return DataFactory.literal(offset, DataFactory.namedNode(XSD + 'dayTimeDuration'));
}

function sparqlReplace(args: (Term | undefined)[]): Literal | undefined {
  const [input, pattern, replacement, flagTerm] = args;
  if (!isStringLiteral(input) || !isSimpleString(pattern) || !isSimpleString(replacement)
    || (args.length === 4 && !isSimpleString(flagTerm))) return undefined;
  const flags = flagTerm?.value ?? '';
  const parts = replacement.value.match(/\\[\\$]|\$[0-9]+|[^\\$]+/gu) ?? [];
  if (parts.join('') !== replacement.value) return undefined;
  const expression = compileSparqlRegex(pattern.value, flags, true);
  if (!expression) return undefined;
  try {
    if (expression.test('')) return undefined;
    let value = '';
    let offset = 0;
    for (const match of input.value.matchAll(expression)) {
      if (match.index === undefined || match[0].length === 0) return undefined;
      value += input.value.slice(offset, match.index);
      value += parts.map((part) => {
        if (part.startsWith('\\')) return part.slice(1);
        if (!part.startsWith('$')) return part;
        const digits = part.slice(1);
        let end = digits.length;
        while (Number(digits.slice(0, end)) > 9 && Number(digits.slice(0, end)) >= match.length) end -= 1;
        return (match[Number(digits.slice(0, end))] ?? '') + digits.slice(end);
      }).join('');
      offset = match.index + match[0].length;
    }
    return DataFactory.literal(value + input.value.slice(offset), input.language || undefined);
  } catch {
    return undefined;
  }
}

function compileSparqlRegex(pattern: string, flags: string, global = false): RegExp | undefined {
  if (!/^[imsx]*$/u.test(flags)) return undefined;
  const source = flags.includes('x')
    ? pattern.replace(/\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|[ \t\r\n]+/gu,
      (token) => /^[ \t\r\n]/u.test(token) ? '' : token)
    : pattern;
  try {
    return new RegExp(source, (global ? 'gu' : 'u') + [...new Set(flags.replaceAll('x', ''))].join(''));
  } catch {
    return undefined;
  }
}

function booleanLiteral(value: boolean): Literal {
  return DataFactory.literal(String(value), DataFactory.namedNode(XSD + 'boolean'));
}

function sparqlSplitString(left: Literal, right: Literal, after: boolean): Literal {
  const position = left.value.indexOf(right.value);
  if (position < 0) return DataFactory.literal('');
  const value = after ? left.value.slice(position + right.value.length) : left.value.slice(0, position);
  return DataFactory.literal(value, left.language || undefined);
}

function isSimpleString(term: Term | undefined): term is Literal {
  return term?.termType === 'Literal' && term.datatype.value === XSD_STRING;
}

function isStringLiteral(term: Term | undefined): term is Literal {
  return term?.termType === 'Literal' && (term.datatype.value === XSD_STRING || Boolean(term.language));
}

export function sparqlStringCase(term: Term | undefined, upper: boolean): Literal | undefined {
  if (!isStringLiteral(term)) return undefined;
  return DataFactory.literal(upper ? term.value.toUpperCase() : term.value.toLowerCase(), term.language || undefined);
}

export function sparqlStringLength(term: Term | undefined): number | undefined {
  return isStringLiteral(term) ? Array.from(term.value).length : undefined;
}

export function sparqlSubstring(term: Term | undefined, start: number, length?: number): Literal | undefined {
  if (!isStringLiteral(term)) return undefined;
  const from = Math.round(start) - 1;
  const end = length === undefined ? undefined : Math.max(0, from + Math.round(length));
  const value = Array.from(term.value).slice(Math.max(0, from), end).join('');
  return DataFactory.literal(value, term.language || undefined);
}

export function sparqlConcat(terms: (Term | undefined)[]): Literal | undefined {
  if (!terms.every(isStringLiteral)) return undefined;
  const language = terms[0]?.language ?? '';
  return DataFactory.literal(terms.map(({ value }) => value).join(''),
    language && terms.every((term) => term.language === language) ? language : undefined);
}

export function sparqlStrdt(lexical: Term | undefined, datatype: Term | undefined): Literal | undefined {
  if (!isSimpleString(lexical) || datatype?.termType !== 'NamedNode') return undefined;
  return DataFactory.literal(lexical.value, datatype);
}

export function sparqlStrlang(lexical: Term | undefined, language: Term | undefined): Literal | undefined {
  if (!isSimpleString(lexical) || !isSimpleString(language) || !/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(language.value)) {
    return undefined;
  }
  return DataFactory.literal(lexical.value, language.value);
}

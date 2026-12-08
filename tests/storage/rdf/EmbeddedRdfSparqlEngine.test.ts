import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DataFactory } from 'n3';
import { expect, it } from 'vitest';
import { EmbeddedRdfSparqlEngine, PostgresRdfEngine, SolidRdfEngine } from '../../../src/storage/rdf';
import { RdfSparqlAdapter } from '../../../src/storage/rdf/RdfSparqlAdapter';

const storageBackends = [
  ['SQLite', () => new SolidRdfEngine({ index: { path: ':memory:' } })],
  ['PGlite', () => new PostgresRdfEngine({ driver: 'pglite' })],
] as const;

it.each(storageBackends)('scopes volatile functions to each query or solution on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/volatile/';
  const query = `SELECT ?inside ?now ?first ?same ?anonymous ?uuid ?random WHERE {
    { SELECT (NOW() AS ?inside) WHERE {} }
    VALUES ?item { 1 1 }
    BIND(NOW() AS ?now)
    BIND(BNODE("label") AS ?first)
    BIND(BNODE("label") AS ?same)
    BIND(BNODE() AS ?anonymous)
    BIND(UUID() AS ?uuid)
    BIND(RAND() AS ?random)
  }`;
  try {
    await engine.open();
    const uuids = new Set<string>();
    for (const _ of [1, 2]) {
      const rows = [];
      for await (const row of await sparql.queryBindings(query, basePath, { basePath, mode: 'read' })) rows.push(row);
      expect(rows).toHaveLength(2);
      const nodes = new Set<string>();
      for (const row of rows) {
        const first = row.get('first')!;
        const anonymous = row.get('anonymous')!;
        const uuid = row.get('uuid')!;
        expect(row.get('now')?.equals(row.get('inside')!)).toBe(true);
        expect(first.termType).toBe('BlankNode');
        expect(first.equals(row.get('same')!)).toBe(true);
        expect(anonymous.termType).toBe('BlankNode');
        expect(uuid.termType).toBe('NamedNode');
        expect(uuid.value).toMatch(/^urn:uuid:/);
        const random = Number(row.get('random')?.value);
        expect(random).toBeGreaterThanOrEqual(0);
        expect(random).toBeLessThan(1);
        nodes.add(first.value);
        nodes.add(anonymous.value);
        uuids.add(uuid.value);
      }
      expect(nodes.size).toBe(4);
    }
    expect(uuids.size).toBe(4);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('keeps aggregate input, grouped projection, and trailing values in order on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/aggregate-expressions/';
  try {
    await engine.open();
    const result = await sparql.queryBindings(`PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
      SELECT ?g (AVG(IF(isNumeric(?n), ?n, COALESCE(xsd:double(?n), 0))) AS ?average)
        ((MIN(?n) + MAX(?n)) / 2 AS ?middle) (SUM(?n) AS ?sum)
      WHERE { VALUES (?g ?n) { (1 2) (1 4) (2 10) (2 "bad") } }
      GROUP BY ?g ORDER BY LCASE(?name) DESC(?middle + 1)
      VALUES (?g ?name) { (1 "Zulu") (2 "Alpha") }`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term.value])));
    expect(rows).toEqual([{ g: '2', average: '5' }, { g: '1', average: '3', middle: '3', sum: '6' }]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('keeps nested negation scoped and preserves filter multiplicity on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/negation/';
  const { namedNode, quad } = DataFactory;
  const scope = {
    basePath,
    mode: 'read' as const,
    deniedGraphPrefixes: [basePath + 'private_/'],
  };
  const fact = (s: string, p: string, path = 'privateX/open.ttl') => quad(namedNode('urn:' + s), namedNode('urn:' + p),
    namedNode('urn:o'), namedNode(basePath + path));
  const read = async (query: string) => {
    const subjects = [];
    for await (const row of await sparql.queryBindings(query, basePath, scope)) subjects.push(row.get('s')?.value);
    return subjects;
  };
  try {
    await engine.open();
    await engine.put([fact('a', 'p'), fact('b', 'p'), fact('a', 'q'), fact('b', 'q'), fact('b', 'blocked')],
      { source: { source: basePath + 'privateX/open.ttl', workspace: basePath, contentType: 'text/turtle' } });
    // Attribute the denied graph to an allowed source. Permissions still use the graph identity.
    await engine.put(fact('a', 'blocked', 'private_/data.ttl'),
      { source: { source: basePath + 'privateX/open.ttl', workspace: basePath, contentType: 'text/turtle' } });
    await expect(read('SELECT ?s WHERE { ?s <urn:blocked> <urn:o> } ORDER BY ?s LIMIT 1')).resolves.toEqual(['urn:b']);
    const count = await sparql.queryBindings('SELECT (COUNT(*) AS ?count) WHERE { ?s <urn:blocked> <urn:o> }', basePath, scope);
    const counts = [];
    for await (const row of count) counts.push(row.get('count')?.value);
    expect(counts).toEqual(['1']);
    await expect(read(`SELECT ?s WHERE {
      ?s <urn:p> <urn:o> .
      FILTER EXISTS { ?s <urn:q> <urn:o> FILTER NOT EXISTS { ?s <urn:blocked> <urn:o> } }
      FILTER (?s = <urn:a> || EXISTS { ?s <urn:q> <urn:o> })
    }`)).resolves.toEqual(['urn:a']);
    await expect(read(`SELECT ?s WHERE {
      ?s <urn:p> <urn:o> . MINUS { ?s <urn:q> <urn:o> MINUS { ?s <urn:blocked> <urn:o> } }
    }`)).resolves.toEqual(['urn:b']);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('evaluates value membership with SPARQL error precedence on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/membership/';
  const scope = { basePath, mode: 'read' as const };
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  try {
    await engine.open();
    const selected = await sparql.queryBindings(`PREFIX xsd: <${xsd}>
      SELECT (2 IN (1 / 0, 2.0) AS ?found) (2 NOT IN (2.0, 1 / 0) AS ?excluded)
        (2 IN (3, 1 / 0) AS ?error) (2 NOT IN () AS ?empty)
        ("1"^^xsd:boolean = true AS ?boolean)
        ("2024-02-29T23:30:00-01:00"^^xsd:dateTime = "2024-03-01T00:30:00Z"^^xsd:dateTime AS ?instant)
        ("NaN"^^xsd:double IN ("NaN"^^xsd:double) AS ?nan)
        (9007199254740993 IN (9007199254740992.0) AS ?precise)
      WHERE { }`, basePath, scope);
    const rows = [];
    for await (const row of selected) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term.value])));
    expect(rows).toEqual([{ found: 'true', excluded: 'false', empty: 'true', boolean: 'true', instant: 'true', nan: 'false', precise: 'false' }]);
    await expect(sparql.queryBoolean(`ASK { VALUES (?n ?target) { (3.0 2) }
      FILTER(?n IN (1 / 0, ?target + 1)) FILTER(!(2 NOT IN (2.0, 1 / 0))) }`, basePath, scope)).resolves.toBe(true);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('preserves numeric types through SPARQL operators on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/numeric/';
  const typed = (value: string, datatype: string) => DataFactory.literal(value,
    DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#' + datatype));
  try {
    await engine.open();
    const result = await sparql.queryBindings(`SELECT
      (?big * 2 AS ?product) (?big - 9007199254740993 AS ?difference) (4 / 8 AS ?fraction)
      (1 / 10000000000000000000000000000000000000000 AS ?tiny)
      (ROUND(-2.5) AS ?tie) (FLOOR(-2.01) AS ?floor) (CEIL(-2.01) AS ?ceil)
      (ABS(-2.01) AS ?abs) (ROUND(-0.25e0) AS ?negativeZero)
      ((-?big) AS ?negative) ((+?big) AS ?positive) (1e0 / 0e0 AS ?infinity) (1 / 0 AS ?bad)
      WHERE { VALUES ?big { 9007199254740994 } }`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term])));
    expect(rows).toEqual([{
      product: typed('18014398509481988', 'integer'), difference: typed('1', 'integer'),
      fraction: typed('0.5', 'decimal'), tiny: typed('0.' + '0'.repeat(39) + '1', 'decimal'),
      tie: typed('-2', 'decimal'), floor: typed('-3', 'decimal'), ceil: typed('-2', 'decimal'), abs: typed('2.01', 'decimal'),
      negativeZero: typed('-0', 'double'), negative: typed('-9007199254740994', 'integer'),
      positive: typed('9007199254740994', 'integer'), infinity: typed('INF', 'double'),
    }]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('casts XSD literals without losing integer precision on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/casts/';
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  const { literal, namedNode } = DataFactory;
  const typed = (value: string, datatype: string) => literal(value, namedNode(xsd + datatype));
  try {
    await engine.open();
    const result = await sparql.queryBindings(`PREFIX xsd: <${xsd}>
      SELECT (xsd:integer(-9007199254740993.875) AS ?integer)
        (xsd:decimal(xsd:double("1E-7")) AS ?decimal) (xsd:string(xsd:float("0.1")) AS ?floatString)
        (xsd:boolean("NaN"^^xsd:double) AS ?false) (xsd:string(<urn:test>) AS ?iri)
        (TZ(xsd:dateTime("2024-01-01T00:00:00+05:30")) AS ?zone)
        (xsd:integer("2.5") AS ?badInt) (xsd:double("0x10") AS ?badDouble)
        (xsd:decimal("INF"^^xsd:double) AS ?badDecimal) (xsd:dateTime("2024-02-30T00:00:00Z") AS ?badDate)
      WHERE { }`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term])));
    expect(rows).toEqual([{
      integer: typed('-9007199254740993', 'integer'), decimal: typed('0.0000001', 'decimal'),
      floatString: literal('0.1'), false: typed('false', 'boolean'), iri: literal('urn:test'), zone: literal('+05:30'),
    }]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('extracts typed date-time components on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/dates/';
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  const typed = (value: string, datatype: string) => DataFactory.literal(value, DataFactory.namedNode(xsd + datatype));
  try {
    await engine.open();
    const result = await sparql.queryBindings(`PREFIX xsd: <${xsd}>
      SELECT (YEAR(?midnight) AS ?year) (MONTH(?midnight) AS ?month) (DAY(?midnight) AS ?day)
        (HOURS(?local) AS ?hours) (SECONDS(?local) AS ?seconds) (TIMEZONE(?local) AS ?offset)
        (TZ(?unzoned) AS ?zone) (TIMEZONE(?unzoned) AS ?missing) (DAY(?invalid) AS ?bad)
      WHERE { VALUES (?midnight ?local ?unzoned ?invalid) {
        ("2024-12-31T24:00:00Z"^^xsd:dateTime "2024-02-29T23:07:05.012345678900-05:30"^^xsd:dateTime
         "2024-01-01T00:00:00"^^xsd:dateTime "2100-02-29T00:00:00Z"^^xsd:dateTime)
      } }`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term])));
    expect(rows).toEqual([{
      year: typed('2025', 'integer'), month: typed('1', 'integer'), day: typed('1', 'integer'),
      hours: typed('23', 'integer'), seconds: typed('5.0123456789', 'decimal'),
      offset: typed('-PT5H30M', 'dayTimeDuration'), zone: DataFactory.literal(''),
    }]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('evaluates SPARQL replacement and expression errors on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/replace/';
  try {
    await engine.open();
    const result = await sparql.queryBindings(String.raw`SELECT ?r ?escaped ?bad ?empty ?missing WHERE {
      VALUES (?text ?unknown) { ("aba"@en UNDEF) }
      BIND(REPLACE(?text, "( A B ) | ( A )", "[$1:$2]", "ix") AS ?r)
      BIND(REPLACE(?text, "(b)", "\\$-$0-\\\\") AS ?escaped)
      BIND(REPLACE(?text, "[", "x") AS ?bad)
      BIND(REPLACE(?text, "a*", "x") AS ?empty)
      BIND(REPLACE(?text, "a", "x", ?unknown) AS ?missing)
    }`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push([...row].map(([key, term]) => [key.value, term]));
    expect(rows).toEqual([[
      ['r', DataFactory.literal('[ab:][:a]', 'en')],
      ['escaped', DataFactory.literal('a$-b-\\a', 'en')],
    ]]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('groups rows without exposing an aggregate on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/grouping/';
  const { literal, namedNode, quad } = DataFactory;
  const graph = namedNode(basePath + 'data.ttl');
  const read = async (query: string) => {
    const rows = [];
    for await (const row of await sparql.queryBindings(query, basePath, { basePath, mode: 'read' })) {
      rows.push([...row].map(([variable, value]) => [variable.value, value.value]));
    }
    return rows;
  };
  try {
    await engine.open();
    await engine.put([
      quad(namedNode('urn:a'), namedNode('urn:p'), literal('one'), graph),
      quad(namedNode('urn:a'), namedNode('urn:p'), literal('two'), graph),
      quad(namedNode('urn:b'), namedNode('urn:p'), literal('one'), graph),
    ]);
    await expect(read(`SELECT ?s { ?s <urn:p> ?o } GROUP BY ?s ORDER BY ?s LIMIT 1 OFFSET 1`))
      .resolves.toEqual([[['s', 'urn:b']]]);
    await expect(read(`SELECT ?s { ?s <urn:p> ?o } GROUP BY ?s HAVING (COUNT(*) > 1) (COUNT(*) < 3)`))
      .resolves.toEqual([[['s', 'urn:a']]]);
    await expect(read(`SELECT ?s ?missing { ?s <urn:p> ?o OPTIONAL { ?s <urn:absent> ?missing } }
      GROUP BY ?s ?missing ORDER BY ?s`)).resolves.toEqual([[['s', 'urn:a']], [['s', 'urn:b']]]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('projects query-level VALUES after grouping on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/grouped-values/';
  const { namedNode, quad } = DataFactory;
  try {
    await engine.open();
    const graph = namedNode(`${basePath}data.ttl`);
    await engine.put([quad(namedNode('urn:s'), namedNode('urn:p'), namedNode('urn:o'), graph)]);
    const result = await sparql.queryBindings(`SELECT ?s ?v ?label WHERE {
      { SELECT ?s ?v (STR(?v) AS ?label) WHERE { ?s <urn:p> ?o }
        GROUP BY ?s VALUES ?v { 1 2 } }
    } ORDER BY ?v`, basePath, { basePath, mode: 'read' });
    const rows = [];
    for await (const row of result) rows.push([row.get('s')?.value, row.get('v')?.value, row.get('label')?.value]);
    expect(rows).toEqual([['urn:s', '1', '1'], ['urn:s', '2', '2']]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('evaluates FILTER and IF with SPARQL effective boolean values on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/effective-boolean/';
  const scope = { basePath, mode: 'read' } as const;
  try {
    await engine.open();
    const result = await sparql.queryBindings(`SELECT ?n
      (IF(1/0, "wrong", "wrong") AS ?error)
      (IF(<urn:not-a-boolean>, "wrong", "wrong") AS ?iriError)
      (IF(?missing, "wrong", "wrong") AS ?unbound)
      (IF("", 1/0, "empty") AS ?empty)
      (IF(?n, "nonzero", 1/0) AS ?number)
      (IF(?missing || true, "true wins", "wrong") AS ?disjunction)
      (IF(?missing && false, "wrong", "false wins") AS ?conjunction)
      WHERE { VALUES ?n { -3 1 2 "3" } FILTER(ABS(?n) >= 2) } ORDER BY ?n`, basePath, scope);
    const rows = [];
    for await (const row of result) rows.push(Object.fromEntries([...row].map(([key, term]) => [key.value, term.value])));
    expect(rows).toEqual(['-3', '2'].map((n) => ({
      n, empty: 'empty', number: 'nonzero', disjunction: 'true wins', conjunction: 'false wins',
    })));
    await expect(sparql.queryBoolean('ASK { FILTER(1/0) }', basePath, scope)).resolves.toBe(false);
    await expect(sparql.queryBoolean('ASK { FILTER("false") }', basePath, scope)).resolves.toBe(true);
    await expect(sparql.queryBoolean('ASK { FILTER(!(1/0 > 0)) }', basePath, scope)).resolves.toBe(false);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('keeps unbound expression inputs out of SELECT wildcard scope on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/unbound/';
  const scope = { basePath, mode: 'read' } as const;
  const { namedNode, quad } = DataFactory;
  try {
    await engine.open();
    const graph = namedNode(`${basePath}data.ttl`);
    await engine.put([quad(namedNode('urn:s'), namedNode('urn:p'), namedNode('urn:o'), graph)]);
    const result = await sparql.queryBindings(`SELECT * WHERE {
      VALUES ?outer { 7 }
      { BIND(?outer + 1 AS ?result) } UNION { BIND(COALESCE(?missing, 9) AS ?result) }
      BIND(?missing AS ?unbound)
      FILTER EXISTS { <urn:s> <urn:p> ?inner }
      FILTER NOT EXISTS { <urn:s> <urn:absent> ?other }
    }`, basePath, scope);
    expect((await result.metadata()).variables.map((variable) => variable.value)).toEqual(['outer', 'result', 'unbound']);
    const rows = [];
    for await (const row of result) rows.push([row.get('outer')?.value, row.get('result')?.value, row.get('unbound')?.value]);
    expect(rows).toEqual([['7', undefined, undefined], ['7', '9', undefined]]);
    await expect(sparql.queryBoolean('ASK { FILTER EXISTS { <urn:s> <urn:absent> ?other } }', basePath, scope)).resolves.toBe(false);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('applies BIND between graph patterns on %s', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/ordered-bind/';
  const { literal, namedNode, quad } = DataFactory;
  const graph = namedNode(`${basePath}data.ttl`);
  const integer = namedNode('http://www.w3.org/2001/XMLSchema#integer');
  const read = async (query: string, columns: string[]) => {
    const rows = [];
    for await (const row of await sparql.queryBindings(query, basePath, { basePath, mode: 'read' })) {
      rows.push(columns.map((column) => row.get(column)?.value));
    }
    return rows;
  };
  try {
    await engine.open();
    await engine.put([
      quad(namedNode('urn:one'), namedNode('urn:number'), literal('1', integer), graph),
      quad(namedNode('urn:two'), namedNode('urn:number'), literal('2', integer), graph),
    ]);
    await expect(read(`SELECT ?match ?z (?final + 1 AS ?projection) WHERE {
      FILTER(?final = 3)
      VALUES ?n { 1 1 }
      BIND(?n + 1 AS ?z)
      ?match <urn:number> ?z .
      BIND(?z + 1 AS ?final)
    }`, ['match', 'z', 'projection'])).resolves.toEqual([
      ['urn:two', '2', '4'], ['urn:two', '2', '4'],
    ]);
    await expect(read(`SELECT ?s ?computed ?later WHERE {
      BIND(?later + 1 AS ?computed)
      ?s <urn:number> ?later .
    } ORDER BY ?s`, ['s', 'computed', 'later'])).resolves.toEqual([
      ['urn:one', undefined, '1'], ['urn:two', undefined, '2'],
    ]);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('evaluates graph groups on %s once per visible exact graph', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/graph-groups/';
  const parent = basePath + 'container/';
  const child = parent + 'child.ttl';
  const denied = basePath + 'private/secret.ttl';
  const { namedNode, quad, literal } = DataFactory;
  const p = namedNode('urn:p');
  const scope = { basePath, mode: 'read' as const, principal: 'urn:reader', deniedGraphPrefixes: [basePath + 'private/'] };
  try {
    await engine.open();
    await engine.put([
      quad(namedNode('urn:z-parent'), p, literal('parent'), namedNode(parent)),
      quad(namedNode('urn:z-parent'), namedNode('urn:other'), literal('parent'), namedNode(parent)),
      quad(namedNode('urn:a-child'), p, literal('child'), namedNode(child)),
      quad(namedNode('urn:denied'), p, literal('private'), namedNode(denied)),
    ]);
    const read = async (query: string, column: string) => {
      const rows = [];
      for await (const row of await sparql.queryBindings(query, basePath, scope)) {
        rows.push([row.get('g')?.value, row.get(column)?.value]);
      }
      return rows;
    };
    await expect(read('SELECT ?g ?value WHERE { GRAPH ?g { VALUES ?value { "yes" } } } ORDER BY ?g', 'value'))
      .resolves.toEqual([[parent, 'yes'], [child, 'yes']]);
    await expect(read('SELECT ?g ?s WHERE { GRAPH ?g { SELECT ?s WHERE { ?s <urn:p> ?o } ORDER BY ?s LIMIT 1 } } ORDER BY ?g', 's'))
      .resolves.toEqual([[parent, 'urn:z-parent'], [child, 'urn:a-child']]);
    await expect(read('SELECT ?g ?value WHERE { GRAPH ?g { OPTIONAL { ?s <urn:absent> ?value } } } ORDER BY ?g', 'value'))
      .resolves.toEqual([[parent, undefined], [child, undefined]]);
    await expect(sparql.queryBoolean(`ASK { GRAPH <${denied}> { } }`, basePath, scope)).resolves.toBe(false);
    await expect(sparql.queryBoolean(`ASK { GRAPH <${basePath}missing.ttl> { } }`, basePath, scope)).resolves.toBe(false);
  } finally {
    await sparql.close();
  }
});

it.each(storageBackends)('traverses scoped properties on %s without exposing denied edges', async (_backend, makeEngine) => {
  const engine = makeEngine();
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/paths/';
  const openGraph = DataFactory.namedNode(basePath + 'open.ttl');
  const otherGraph = DataFactory.namedNode(basePath + 'other.ttl');
  const privateGraph = DataFactory.namedNode(basePath + 'private/secret.ttl');
  const { namedNode, quad } = DataFactory;
  const p = namedNode('urn:p');
  const scope = { basePath, mode: 'read' as const, principal: 'urn:reader', deniedGraphPrefixes: [basePath + 'private/'] };
  try {
    await engine.open();
    await engine.put([
      quad(namedNode('urn:a'), p, namedNode('urn:b'), openGraph),
      quad(namedNode('urn:b'), p, namedNode('urn:a'), openGraph),
      quad(namedNode('urn:b'), p, namedNode('urn:c'), openGraph),
      quad(namedNode('urn:a'), p, namedNode('urn:c'), openGraph),
      quad(namedNode('urn:c'), p, namedNode('urn:d'), otherGraph),
      quad(namedNode('urn:c'), p, namedNode('urn:denied'), privateGraph),
    ]);
    const read = async (query: string) => {
      const rows = [];
      for await (const row of await sparql.queryBindings(query, basePath, scope)) rows.push(row.get('end')?.value);
      return rows;
    };
    await expect(read('SELECT ?end WHERE { <urn:a> <urn:p>+ ?end } ORDER BY ?end'))
      .resolves.toEqual(['urn:a', 'urn:b', 'urn:c', 'urn:d']);
    await expect(read('SELECT ?end WHERE { GRAPH ?g { <urn:a> <urn:p>+ ?end } } ORDER BY ?end'))
      .resolves.toEqual(['urn:a', 'urn:b', 'urn:c']);
    await expect(read('SELECT ?end WHERE { <urn:d> ^<urn:p> / <urn:p>? ?end } ORDER BY ?end'))
      .resolves.toEqual(['urn:c', 'urn:d']);
    await expect(read('SELECT ?end WHERE { <urn:a> (<urn:p>|<urn:p>) ?end } ORDER BY ?end'))
      .resolves.toEqual(['urn:b', 'urn:b', 'urn:c', 'urn:c']);
    await expect(read('SELECT ?end WHERE { <urn:outside> <urn:p>* ?end }')).resolves.toEqual(['urn:outside']);
    await expect(read(`SELECT ?end WHERE {
      VALUES ?start { <urn:outside> } OPTIONAL { ?start <urn:p>+ ?middle . ?middle <urn:p> ?end }
    }`)).resolves.toEqual([undefined]);
    await expect(sparql.queryBoolean(`ASK { GRAPH <${privateGraph.value}> { <urn:c> <urn:p>* <urn:c> } }`,
      basePath, scope)).resolves.toBe(false);
  } finally {
    await sparql.close();
  }
});

it('evaluates scalar projections with RDF types, language tags and expression errors', async () => {
  const engine = new SolidRdfEngine({ index: { path: ':memory:' } });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/scalars/';
  try {
    await engine.open();
    const result = await sparql.queryBindings(
      `SELECT ?amount (DATATYPE(?amount) AS ?datatype)
         (STRBEFORE("café🙂/etc"@fr, "/") AS ?prefix)
         (STRAFTER("café🙂/etc"@fr, "/"@fr) AS ?suffix)
         (STRBEFORE("café"@fr, "z") AS ?absent)
         (STRBEFORE("café"@fr, "a"@en) AS ?incompatible)
         (ENCODE_FOR_URI("🙂!'()*") AS ?encoded)
         (SHA256("café") AS ?digest)
       WHERE { BIND(9007199254740993 + 0.5 AS ?amount) }`,
      basePath, { basePath, mode: 'read', principal: 'urn:user' },
    );
    const rows = [];
    for await (const row of result) {
      rows.push({
        amount: [row.get('amount')?.value, row.get('datatype')?.value],
        prefix: row.get('prefix'),
        suffix: row.get('suffix'),
        absent: row.get('absent'),
        incompatible: row.get('incompatible'),
        encoded: row.get('encoded')?.value,
        digest: row.get('digest')?.value,
      });
    }
    expect(rows).toEqual([{
      amount: ['9007199254740993.5', 'http://www.w3.org/2001/XMLSchema#decimal'],
      prefix: DataFactory.literal('café🙂', 'fr'),
      suffix: DataFactory.literal('etc', 'fr'),
      absent: DataFactory.literal(''),
      incompatible: undefined,
      encoded: '%F0%9F%99%82%21%27%28%29%2A',
      digest: '850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e',
    }]);
  } finally {
    await sparql.close();
  }
});

it('groups VALUES as solution rows and joins trailing VALUES before sorting and slicing', async () => {
  const engine = new SolidRdfEngine({ index: { path: ':memory:' } });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/aggregates/';
  const scope = { basePath, mode: 'read' as const, principal: 'urn:user' };
  try {
    await engine.open();
    const aggregate = await sparql.queryBindings(
      `SELECT (GROUP_CONCAT(DISTINCT ?text; SEPARATOR=":") AS ?joined) (SAMPLE(?text) AS ?sample)
       WHERE { VALUES ?text { "one"@en "one"@en "one"@fr "two"@en } }`,
      basePath, scope,
    );
    const aggregateRows = [];
    for await (const row of aggregate) aggregateRows.push([row.get('joined'), row.get('sample')]);
    expect(aggregateRows).toHaveLength(1);
    const [joined, sample] = aggregateRows[0];
    expect(joined?.value.split(':').sort()).toEqual(['one', 'one', 'two']);
    expect(joined).toEqual(DataFactory.literal(joined!.value));
    const candidates = [DataFactory.literal('one', 'en'), DataFactory.literal('one', 'fr'), DataFactory.literal('two', 'en')];
    expect(candidates.some((term) => sample?.equals(term))).toBe(true);

    const grouped = await sparql.queryBindings(
      `SELECT ?g (COUNT(*) AS ?count) WHERE { VALUES ?g { "g" "g" } }
       GROUP BY ?g ORDER BY ?g LIMIT 1 VALUES (?g ?rank) { ("g" 1) ("g" 2) }`,
      basePath, scope,
    );
    const counts = [];
    for await (const row of grouped) counts.push(row.get('count')?.value);
    expect(counts).toEqual(['2']);

    const constructed = await sparql.queryQuads(
      `CONSTRUCT { ?s <urn:rank> ?rank } WHERE { VALUES ?s { <urn:b> <urn:a> } }
       ORDER BY ?s LIMIT 1 VALUES (?s ?rank) { (<urn:a> 1) (<urn:b> 2) }`,
      basePath, scope,
    );
    const subjects = [];
    for await (const quad of constructed) subjects.push(quad.subject.value);
    expect(subjects).toEqual(['urn:a']);
  } finally {
    await sparql.close();
  }
});

it('preserves SUM and AVG types and keeps groups with aggregate errors', async () => {
  const engine = new SolidRdfEngine({ index: { path: ':memory:' } });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/totals/';
  const graph = DataFactory.namedNode(basePath + 'values.ttl');
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  const number = (value: string, datatype: string) => DataFactory.literal(value, DataFactory.namedNode(xsd + datatype));
  const p = DataFactory.namedNode('urn:amount');
  try {
    await engine.open();
    for (const [group, values] of [
      ['integer', [number('9007199254740993', 'integer'), number('1', 'int')]],
      ['decimal', [number('0.1', 'decimal'), number('0.2', 'decimal')]],
      ['float', [number('1.75', 'float'), number('0.25', 'decimal')]],
      ['double', [number('1.25', 'double'), number('0.25', 'float')]],
      ['invalid', [number('1', 'integer'), DataFactory.namedNode('urn:not-a-number')]],
    ] as const) {
      engine.put(values.map((value) => DataFactory.quad(DataFactory.namedNode('urn:' + group), p, value, graph)));
    }
    const scope = { basePath, mode: 'read' as const, principal: 'urn:user' };
    const bindings = await sparql.queryBindings(
      'SELECT ?g (SUM(?amount) AS ?sum) (AVG(DISTINCT ?amount) AS ?avg) WHERE { ?g <urn:amount> ?amount } GROUP BY ?g',
      basePath, scope,
    );
    const results = new Map();
    for await (const row of bindings) results.set(row.get('g')?.value, [row.get('sum'), row.get('avg')]);
    expect(results).toEqual(new Map([
      ['urn:integer', [number('9007199254740994', 'integer'), number('4503599627370497', 'decimal')]],
      ['urn:decimal', [number('0.3', 'decimal'), number('0.15', 'decimal')]],
      ['urn:float', [number('2', 'float'), number('1', 'float')]],
      ['urn:double', [number('1.5', 'double'), number('0.75', 'double')]],
      ['urn:invalid', [undefined, undefined]],
    ]));
    const empty = await sparql.queryBindings(
      'SELECT (SUM(?amount) AS ?sum) (AVG(?amount) AS ?avg) WHERE { ?g <urn:empty> ?amount }', basePath, scope,
    );
    const rows = [];
    for await (const row of empty) rows.push([row.get('sum'), row.get('avg')]);
    expect(rows).toEqual([[number('0', 'integer'), number('0', 'integer')]]);
  } finally {
    await sparql.close();
  }
});

it('selects exact RDF extrema without requiring numeric filters or coercing results to decimal', async () => {
  const engine = new SolidRdfEngine({ index: { path: ':memory:' } });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/extrema/';
  const graph = DataFactory.namedNode(basePath + 'values.ttl');
  const decimal = DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#decimal');
  const integer = DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#integer');
  const double = DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#double');
  const lower = DataFactory.literal('9007199254740992.5', decimal);
  const higher = DataFactory.literal('9007199254740993', integer);
  const infinity = DataFactory.literal('INF', double);
  const nan = DataFactory.literal('NaN', double);
  try {
    await engine.open();
    for (const [predicate, values] of [
      ['urn:exact', [higher, lower]],
      ['urn:special', [infinity, nan]],
    ] as const) {
      engine.put(values.map((value) =>
        DataFactory.quad(DataFactory.namedNode('urn:s'), DataFactory.namedNode(predicate), value, graph)));
    }
    const scope = { basePath, mode: 'read' as const, principal: 'urn:user' };
    const extrema = async (predicate: string) => {
      const rows = await sparql.queryBindings(
        `SELECT (MIN(?value) AS ?min) (MAX(DISTINCT ?value) AS ?max) WHERE { ?s <${predicate}> ?value }`,
        basePath, scope,
      );
      for await (const row of rows) return [row.get('min'), row.get('max')];
      return [];
    };
    await expect(extrema('urn:exact')).resolves.toEqual([lower, higher]);
    await expect(extrema('urn:special')).resolves.toEqual([infinity, nan]);
    await expect(extrema('urn:empty')).resolves.toEqual([undefined, undefined]);
  } finally {
    await sparql.close();
  }
});

it('runs scoped SELECT, ASK, CONSTRUCT and graph discovery on file-backed RDF-3X', async () => {
  await mkdir('.test-data', { recursive: true });
  const root = await mkdtemp(join('.test-data', 'embedded-sparql-'));
  const engine = new SolidRdfEngine({ index: { path: join(root, 'facts.sqlite') }, derivedIndexProfile: 'rdf3x' });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/alice/';
  const allowed = DataFactory.namedNode(basePath + 'allowed.ttl');
  const denied = DataFactory.namedNode(basePath + 'denied.ttl');
  const p = DataFactory.namedNode('urn:p');
  const initial = DataFactory.quad(DataFactory.namedNode('urn:allowed'), p, DataFactory.literal('visible'), allowed);
  const scope = { basePath, mode: 'read' as const, principal: 'urn:reader', deniedGraphUrls: [denied.value] };
  try {
    await engine.open();
    engine.put([initial, DataFactory.quad(DataFactory.namedNode('urn:denied'), p, DataFactory.literal('hidden'), denied)]);
    const query = 'SELECT ?item WHERE { ?item <urn:p> ?value }';
    const compiled = new RdfSparqlAdapter().compile(query, basePath);
    expect(engine.query(compiled.query).bindings).toHaveLength(2);
    expect(engine.refreshDerivedIndexes()).toMatchObject({
      derivedIndexProfile: 'rdf3x',
      rdf3x: { refreshed: true, syncedWithFacts: true },
    });
    expect(engine.query(compiled.query).metrics.plan.some((entry) => entry.startsWith('Rdf3xPrimary'))).toBe(true);

    const stream = await sparql.queryBindings(query, basePath, scope);
    const rows = [];
    for await (const row of stream) rows.push(row.get('item')?.value);
    expect(rows).toEqual(['urn:allowed']);
    await expect(sparql.queryBoolean('ASK { <urn:denied> <urn:p> ?value }', basePath, scope)).resolves.toBe(false);
    const graph = await sparql.constructGraph(allowed.value, basePath, scope);
    const objectValues = [];
    for await (const quad of graph) objectValues.push(quad.object.value);
    expect(objectValues).toEqual(['visible']);
    await expect(sparql.listGraphs(basePath, scope)).resolves.toEqual(new Set([allowed.value]));
    const detail = DataFactory.blankNode('detail');
    engine.put([
      DataFactory.quad(initial.subject, DataFactory.namedNode('urn:detail'), detail, allowed),
      DataFactory.quad(detail, p, DataFactory.literal('nested'), allowed),
      DataFactory.quad(detail, p, DataFactory.literal('private'), denied),
    ]);
    const description = await sparql.queryQuads('DESCRIBE <urn:allowed>', basePath, scope);
    const literals = [];
    for await (const quad of description) if (quad.object.termType === 'Literal') literals.push(quad.object.value);
    expect(literals.sort()).toEqual(['nested', 'visible']);

    await expect(sparql.queryVoid()).rejects.toMatchObject({ code: 'rdf.sparql.update_authority_required' });
  } finally {
    await sparql.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps physical default, exact source and scoped union separate with read permissions', async () => {
  const engine = new SolidRdfEngine({ index: { path: ':memory:' } });
  const sparql = new EmbeddedRdfSparqlEngine(engine);
  const basePath = 'https://pod.example/alice/';
  const allowed = basePath + 'allowed.ttl';
  const denied = basePath + 'denied.ttl';
  const foreign = 'https://pod.example/bob/foreign.ttl';
  const p = DataFactory.namedNode('urn:label');
  const defaultGraph = DataFactory.defaultGraph();
  try {
    await engine.open();
    for (const [source, label, graph] of [
      [allowed, 'physical-allowed', defaultGraph],
      [denied, 'physical-denied', defaultGraph],
      [foreign, 'physical-foreign', defaultGraph],
      [allowed, 'named-allowed', DataFactory.namedNode(allowed)],
      [denied, 'named-denied', DataFactory.namedNode(denied)],
    ] as const) {
      engine.put(DataFactory.quad(DataFactory.namedNode(`urn:${label}`), p, DataFactory.literal(label), graph), {
        source: { source, workspace: basePath, contentType: 'text/turtle' },
      });
    }
    // Source-less quads in the physical graph have no Pod provenance.
    engine.put(DataFactory.quad(DataFactory.namedNode('urn:unattributed'), p, DataFactory.literal('unattributed'), defaultGraph));
    const scope = { basePath, mode: 'read' as const, principal: 'urn:reader', deniedSourceUrls: [denied] };
    const read = async (defaultDataset: 'physical' | 'exactSource' | 'scopedUnion', changes = {}, sourceUri?: string) => {
      const stream = await sparql.queryBindings('SELECT ?label WHERE { ?s <urn:label> ?label } ORDER BY ?label', basePath,
        { ...scope, ...changes }, { defaultDataset, sourceUri });
      const values = [];
      for await (const row of stream) values.push(row.get('label')?.value);
      return values;
    };
    await expect(read('physical')).resolves.toEqual(['physical-allowed']);
    await expect(read('physical', { allowedGraphUrls: [allowed] })).resolves.toEqual([]);
    await expect(read('exactSource', {}, allowed)).resolves.toEqual(['named-allowed']);
    await expect(read('scopedUnion')).resolves.toEqual(['named-allowed', 'physical-allowed']);
    await expect(read('scopedUnion', { allowedGraphUrls: [allowed] })).resolves.toEqual(['named-allowed']);
    engine.put(DataFactory.quad(DataFactory.namedNode('urn:physical-allowed'), p, DataFactory.literal('physical-allowed'), DataFactory.namedNode(allowed)), {
      source: { source: allowed, workspace: basePath, contentType: 'text/turtle' },
    });
    await expect(read('scopedUnion')).resolves.toEqual(['named-allowed', 'physical-allowed', 'physical-allowed']);
    const nested = await sparql.queryBindings(
      'SELECT ?label WHERE { { SELECT ?label WHERE { ?s <urn:label> ?label } } } ORDER BY ?label',
      basePath,
      scope,
      { defaultDataset: 'scopedUnion' },
    );
    const nestedValues = [];
    for await (const row of nested) nestedValues.push(row.get('label')?.value);
    expect(nestedValues).toEqual(['named-allowed', 'physical-allowed', 'physical-allowed']);
  } finally {
    await sparql.close();
  }
});

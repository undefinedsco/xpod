import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { DataFactory } from 'n3';
import type { BlankNode, Literal, Term } from '@rdfjs/types';
import type { RdfBindingRow } from './types';

interface RdfExpressionContext {
  now?: Literal;
  blankNodes: WeakMap<RdfBindingRow, Map<string, BlankNode>>;
}

const context = new AsyncLocalStorage<RdfExpressionContext>();
const volatileFunctions = new Set(['now', 'rand', 'uuid', 'struuid', 'bnode']);

export function withRdfExpressionContext<T>(evaluate: () => T): T {
  return context.getStore() ? evaluate() : context.run({ blankNodes: new WeakMap() }, evaluate);
}

export function hasVolatileRdfExpression(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasVolatileRdfExpression);
  if (value === null || typeof value !== 'object' || 'termType' in value) return false;
  if ('type' in value && value.type === 'scalar' && 'functionName' in value && typeof value.functionName === 'string'
    && volatileFunctions.has(value.functionName)) return true;
  return Object.values(value).some(hasVolatileRdfExpression);
}

export function rdfExpressionNow(): Literal {
  const execution = context.getStore();
  if (execution?.now) return execution.now;
  const now = DataFactory.literal(new Date().toISOString(), DataFactory.namedNode('http://www.w3.org/2001/XMLSchema#dateTime'));
  if (execution) execution.now = now;
  return now;
}

export function rdfExpressionBlankNode(binding?: RdfBindingRow, label?: string): BlankNode {
  const execution = context.getStore();
  if (!execution || !binding || label === undefined) return DataFactory.blankNode(randomUUID());
  let nodes = execution.blankNodes.get(binding);
  if (!nodes) {
    nodes = new Map();
    execution.blankNodes.set(binding, nodes);
  }
  const existing = nodes.get(label);
  if (existing) return existing;
  const node = DataFactory.blankNode(randomUUID());
  nodes.set(label, node);
  return node;
}

export function extendRdfExpressionBinding(binding: RdfBindingRow, variable: string, value: Term): RdfBindingRow {
  const extended = { ...binding, [variable]: value };
  const execution = context.getStore();
  const nodes = execution?.blankNodes.get(binding);
  if (nodes) execution?.blankNodes.set(extended, nodes);
  return extended;
}

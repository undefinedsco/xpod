import { configureSparqlEngine, type SPARQLQueryEngine } from '@undefineds.co/drizzle-solid';
import { PodSparqlEngine } from '../pod-sparql/PodSparqlEngine';

let configured = false;

export async function createBundledQueryEngine(): Promise<SPARQLQueryEngine> {
  return new PodSparqlEngine();
}

export function ensureDrizzleSolidRuntimeConfigured(): void {
  if (configured) return;
  configureSparqlEngine({ createQueryEngine: createBundledQueryEngine });
  configured = true;
}

ensureDrizzleSolidRuntimeConfigured();

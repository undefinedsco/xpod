import { QueryEngine } from '@comunica/query-sparql-solid';
import * as json from '@comunica/actor-query-result-serialize-sparql-json';
import * as stats from '@comunica/actor-query-result-serialize-stats';
import type { SPARQLQueryEngine } from '@undefineds.co/drizzle-solid';

/** Frozen reference for the retired injected engine; never imported by runtime code. */
export function createLegacyPodSparql(): SPARQLQueryEngine {
  for (const module of [json, stats]) {
    const prototype = (module as any).ActionObserverHttp?.prototype;
    if (prototype && !prototype.__xpodObservedActorsPatched) {
      const original = prototype.onRun;
      prototype.onRun = function(actor: unknown, action: unknown, output: unknown) {
        if (!Array.isArray(this.observedActors)) this.observedActors = [];
        return original.call(this, actor, action, output);
      };
      prototype.__xpodObservedActorsPatched = true;
    }
  }
  return new QueryEngine() as unknown as SPARQLQueryEngine;
}

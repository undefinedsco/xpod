import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { communitySolidServerCssRunner } from '../../src/runtime/runner/node/CommunitySolidServerCssRunner';
import type { CssRuntimeRunner } from '../../src/runtime/runner/types';

const RDF_ENGINE = 'urn:undefineds:xpod:SolidRdfEngine';
const SPARQL_ENGINE = 'urn:undefineds:xpod:DefaultSparqlEngine';

type Component = Record<string, unknown> & { '@id': string; '@type': string };

function overrideComponent(component: Component, overrides: Record<string, unknown>): object {
  const { '@id': id, comment: _comment, ...parameters } = component;
  return {
    '@type': 'Override',
    overrideInstance: { '@id': id },
    overrideParameters: { ...parameters, ...overrides },
  };
}

/** Ordinary PostgreSQL has no QLever extension. Use it only in reference test stacks. */
export const cloudReferencePgCssRunner: CssRuntimeRunner = {
  name: 'cloud-reference-postgres',
  async start(options) {
    const cloudConfig = JSON.parse(await readFile(path.join(options.packageRoot, 'config/cloud.json'), 'utf8')) as {
      '@graph': Component[];
    };
    const facts = cloudConfig['@graph'].find(component => component['@id'] === RDF_ENGINE);
    const sparql = cloudConfig['@graph'].find(component => component['@id'] === SPARQL_ENGINE);
    if (!facts || !sparql) {
      throw new Error('Cloud reference PostgreSQL test fixture cannot locate the RDF and SPARQL components');
    }
    const generatedConfig = JSON.parse(await readFile(options.configPath, 'utf8')) as {
      '@graph'?: object[];
    };
    generatedConfig['@graph'] = [
      ...(generatedConfig['@graph'] ?? []),
      overrideComponent(facts, { options_nativeSparqlEnabled: false }),
      overrideComponent(sparql, { '@type': 'EmbeddedRdfSparqlEngine' }),
    ];
    await writeFile(options.configPath, JSON.stringify(generatedConfig));
    return communitySolidServerCssRunner.start(options);
  },
};

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { communitySolidServerCssRunner } from '../../src/runtime/runner/node/CommunitySolidServerCssRunner';
import type { CssRuntimeRunner } from '../../src/runtime/runner/types';

/** Change the owned fixture profile, retaining Xpod's real accessor and patcher chain. */
export const fallbackPatcherCssRunner: CssRuntimeRunner = {
  name: 'css-patcher-fallback-acceptance',
  async start(options) {
    const config = JSON.parse(await readFile(options.configPath, 'utf8'));
    const base = pathToFileURL(options.configPath);
    const source = (config.import as string[]).map(item => new URL(item, base))
      .find(url => url.protocol === 'file:' && path.basename(fileURLToPath(url)) === 'local.json');
    if (!source) throw new Error('Fixture could not locate its local profile import');
    const local = JSON.parse(await readFile(source, 'utf8'));
    const backend = local['@graph'].find((item: any) => item.overrideInstance?.['@id'] === 'urn:solid-server:default:ResourceStore_Backend');
    if (!backend) throw new Error('Fixture could not locate its backend override');
    local['@context'].push({
      fallbackAccessor: 'DataAccessorBasedStore:_accessor',
      fallbackIdentifiers: 'DataAccessorBasedStore:_identifierStrategy',
      fallbackAuxiliary: 'DataAccessorBasedStore:_auxiliaryStrategy',
      fallbackMetadata: 'DataAccessorBasedStore:_metadataStrategy',
    });
    backend.overrideParameters = {
      '@type': 'DataAccessorBasedStore',
      fallbackAccessor: { '@id': 'urn:undefineds:xpod:MixDataAccessor' },
      fallbackIdentifiers: { '@id': 'urn:solid-server:default:IdentifierStrategy' },
      fallbackAuxiliary: { '@id': 'urn:solid-server:default:AuxiliaryStrategy' },
      fallbackMetadata: { '@id': 'urn:solid-server:default:MetadataStrategy' },
    };
    local.import = local.import.map((item: string) => item.startsWith('.') ? new URL(item, source).href : item);
    const target = path.join(path.dirname(options.configPath), 'fallback-local.json');
    await writeFile(target, JSON.stringify(local));
    config.import = config.import.map((item: string) => new URL(item, base).href === source.href ? pathToFileURL(target).href : item);
    await writeFile(options.configPath, JSON.stringify(config));
    return communitySolidServerCssRunner.start(options);
  },
};

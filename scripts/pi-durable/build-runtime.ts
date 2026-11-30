import { realpathSync } from 'node:fs';
import path from 'node:path';
import { piDurableTransportSource, piDurableFileOrigin } from './build-source-contract';
export { PI_DURABLE_TRANSPORT_SOURCES } from './build-source-contract';
import { PI_DURABLE_DEVICE_ENTRY } from './product-contract';

/** Use the same compiler configuration for the producer and sparse replay. */
export function buildPiDurableRuntime(
  root: string,
  { onLoad, sourcemap }: { onLoad?: (file: string) => void; sourcemap?: 'external' } = {},
) {
  const buildRoot = realpathSync(root);
  return Bun.build({
    plugins: [{ name: 'durable-public-source-contracts', setup(build) {
      build.onResolve({ filter: /^@undefineds\.co\/(?:xpod-afs\/workcopy\/PodSolidFsHttpClient|solid-sdk\/local-route-fetch)$/u }, input => {
        const canonical = piDurableTransportSource(input.path);
        if (!canonical) throw Error('Unexpected durable public source contract ' + input.path);
        return { path: path.join(buildRoot, canonical) };
      });
      if (onLoad) build.onLoad({ filter: /./u, namespace: 'file' }, input => {
        onLoad(piDurableFileOrigin(buildRoot, input.path));
      });
    } }],
    entrypoints: [PI_DURABLE_DEVICE_ENTRY], target: 'node', format: 'esm', metafile: true,
    // Replay parses package originals without executing their source at build time.
    macros: false,
    define: { __XPOD_PACKAGED_CAPABILITIES__: 'true' },
    ...(sourcemap ? { sourcemap } : {}),
  });
}

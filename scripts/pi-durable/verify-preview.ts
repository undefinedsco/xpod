// Exercise the packed artifact through the production ModuleStore admission path.
// Default archive mode replays registry-shaped responses backed by the actual
// local archive. `--registry` instead uses the runtime's genuine fetch against the
// public registry, while still taking the expected SRI and exact length from that
// same local archive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { ModuleStore } from '../../packages/xpod-cli/src/module-store';
import { modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { InstalledPiDurableModule } from '../../src/api/runs/InstalledPiDurableModule';
import { openLocalPiDevice } from '../../src/api/runs/openLocalPiDevice';
import { isCandidateVersion } from './product-version';

const [archivePath, ...args] = process.argv.slice(2);
const compiledEntry = args[0] && !args[0].startsWith('-') ? path.resolve(args.shift()!) : undefined;
const consumerEvidence = args.at(-1) === '--consumer-evidence';
if (consumerEvidence) args.pop();
const version = args[1];
const registry = args[2] === '--registry';
const archiveArguments = args.length === 0 || (args.length === 2 && args[0] === '--version' && isCandidateVersion(version));
// The registry path is only meaningful for one exact candidate, never a tag.
const registryArguments = args.length === 3 && args[0] === '--version' && args[2] === '--registry'
  && isCandidateVersion(version);
if (!archivePath || !(registry ? registryArguments : archiveArguments)
  || (consumerEvidence && !isCandidateVersion(version))) {
  throw new Error('Usage: verify-preview.ts archive [compiled-loader] [--version exact-version] [--registry] [--consumer-evidence]');
}
const archive = await fs.readFile(archivePath);
const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
const name = modulePackageName('pi-durable', process.platform, process.arch)!;
const expectedVersion = version ?? '0.0.0-preview.1';
const registryOrigin = 'https://registry.npmjs.org';
const metadataUrl = registryOrigin + '/' + encodeURIComponent(name) + '/' + (version ?? 'latest');
// npm's canonical scoped tarball path: the scope stays in the path and the
// filename is the unscoped package name.
const canonicalTarball = registryOrigin + '/' + name + '/-/'
  + name.slice(name.lastIndexOf('/') + 1) + '-' + expectedVersion + '.tgz';
const tarball = 'https://registry.npmjs.org/preview.tgz';

/** Read at most `limit` bytes; the metadata endpoint must stay small. */
async function boundedMetadata(response: Response, limit: number): Promise<Uint8Array> {
  assert.ok(response.body, 'Registry metadata response has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Registry metadata exceeded ' + limit + ' bytes');
      chunks.push(value);
    }
  } catch (cause) {
    await reader.cancel(cause).catch(() => undefined);
    throw cause;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Cap the registry body at the exact archive length supplied by the local artifact. */
function cappedArchive(body: ReadableStream<Uint8Array>, expectedLength: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let received = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (received !== expectedLength) {
            throw new Error('Registry archive length ' + received + ' did not match expected ' + expectedLength);
          }
          controller.close();
          return;
        }
        received += value.byteLength;
        if (received > expectedLength) throw new Error('Registry archive exceeded expected length ' + expectedLength);
        controller.enqueue(value);
      } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        controller.error(cause);
      }
    },
    async cancel(reason) { await reader.cancel(reason); },
  });
}
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xpod-pi-admission-'));
let downloads = 0;
let attempts = 0;
let metadataValidated = false;
// Genuine runtime transport, captured before any test stubbing.
const genuineFetch: typeof fetch = globalThis.fetch.bind(globalThis);
const archiveFetch: typeof fetch = async input => {
  const url = String(input);
  if (url === tarball) {
    downloads++;
    return new Response(archive);
  }
  assert.equal(url, metadataUrl);
  if (++attempts === 1) return new Response(null, { status: 503 });
  metadataValidated = true;
  return Response.json({ name, version: expectedVersion, dist: { integrity, tarball } });
};
// --registry talks to the public registry only: two fixed HTTPS URLs, no
// credentials, no redirects and no fallback. Metadata is fully validated against
// the local archive's expected identity before a tarball request is allowed.
const registryFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  assert.equal(init?.redirect, 'error', 'Registry requests must not follow redirects');
  new Headers(init?.headers).forEach((_value, key) => {
    assert.ok(!['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase()),
      'Registry request carried credentials');
  });
  const request = { signal: init?.signal ?? undefined, redirect: 'error' as const, credentials: 'omit' as const };
  if (url === metadataUrl) {
    assert.equal(metadataValidated, false, 'Registry metadata requested more than once');
    attempts++;
    const response = await genuineFetch(url, request);
    assert.equal(response.status, 200, 'Registry metadata was unavailable (' + response.status + ')');
    const bytes = await boundedMetadata(response, 256 * 1024);
    const metadata = JSON.parse(new TextDecoder().decode(bytes)) as {
      name?: unknown; version?: unknown; dist?: { integrity?: unknown; tarball?: unknown };
    };
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, expectedVersion);
    assert.equal(metadata.dist?.integrity, integrity);
    assert.equal(metadata.dist?.tarball, canonicalTarball);
    metadataValidated = true;
    return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json' } });
  }
  assert.equal(url, canonicalTarball, 'Registry request used a non-canonical URL');
  assert.equal(metadataValidated, true, 'Registry tarball requested before metadata validation');
  downloads++;
  const response = await genuineFetch(url, request);
  assert.equal(response.status, 200, 'Registry archive was unavailable (' + response.status + ')');
  const body = response.body;
  assert.ok(body, 'Registry archive has no body');
  // ModuleStore hashes the streamed body against the expected SRI; this stream
  // independently caps the ACTUAL body at the local archive's exact length.
  return new Response(cappedArchive(body, archive.length), { status: 200 });
};
// The injected store keeps the strict offline admission path: only the explicit
// first-use installer may reach the registry, and the archive mode is unchanged.
const store = new ModuleStore({
  root: path.join(temporary, 'modules'),
  seed: path.join(temporary, 'seed'),
  offline: true,
  fetch: registry ? registryFetch : archiveFetch,
});
const Runtime: typeof InstalledPiDurableModule = compiledEntry
  ? createRequire(compiledEntry)(compiledEntry).InstalledPiDurableModule
  : InstalledPiDurableModule;
let runtime = new Runtime(store);
let opened: Awaited<ReturnType<typeof openLocalPiDevice>>;
const scope = { webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mini' };
const baseUrl = 'https://gateway.example/v1';
let modelRequests = 0;
const open = () => openLocalPiDevice({
  scope, storageRoot: path.join(temporary, 'state'),
  async resolvePodContext() { return undefined; },
  pod: {
    createRunApprovalSource() { throw new Error('Unreachable Pod'); },
    async syncNextLocalRunProjection() { throw new Error('Unreachable Pod'); },
    async isProjectedRunCancellationRequested() { return false; },
  },
  gateway: {
    canonicalBaseUrl: baseUrl, runtimeBaseUrl: baseUrl, modelIds: ['fixture'], defaultModelId: 'fixture',
    async resolveInvocation() { return { baseUrl, apiKey: 'fixture' }; },
    fetch: (async (input, init) => {
      const req = new Request(input, init);
      assert.equal(req.url, baseUrl + '/chat/completions');
      assert.equal(req.headers.get('x-xpod-pod-url'), scope.podIri);
      assert.equal((await req.json()).model, 'fixture');
      modelRequests++;
      return new Response('data: {"id":"one","model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch,
  },
}, () => runtime.load());
try {
  await assert.rejects(store.run('pi-durable', []), /library/);
  await assert.rejects(runtime.load(), /not staged/);
  assert.equal(attempts, 0);
  const install = () => runtime.loadFirstUse({ version });
  if (!registry) {
    // Legacy archive mode keeps its simulated transient 503 and its one retry.
    await assert.rejects(install(), /unavailable.*503/);
    assert.equal(downloads, 0);
  }
  const [first, second] = await Promise.all([install(), install()]);
  assert.equal(first, second);
  // One successful metadata read and one archive download, shared by the
  // concurrent callers. Archive mode additionally spent one simulated 503 first.
  assert.equal(attempts, registry ? 1 : 2);
  assert.equal(downloads, 1);
  assert.equal(metadataValidated, true);
  const installed = await store.current('pi-durable');
  assert(installed);
  assert.equal(installed.version, expectedVersion);
  assert.equal(installed.package, name);
  // Registry installs carry the verified archive SRI; the seed prefix never does.
  assert.equal(installed.integrity, integrity);
  await assert.rejects(store.remove('pi-durable'), /Another module operation/);
  opened = await open();
  assert.equal(opened?.sdkVersion, '1.7.0');
  assert.equal(await open(), undefined);
  const conversation = { thread: scope.podIri + '.data/chat/default/index.ttl#thread_preview',
    clientRequestId: 'preview', body: 'hello', workspace: scope.podIri, runner: 'pi:pi' };
  assert.equal((await opened.device.startThread(conversation, scope).read()).length, 2);
  assert.equal(modelRequests, 1);
  await opened.close();
  await runtime.close();
  if (compiledEntry) {
    // A JS distribution loads its verified cache without access to source modules.
    // Supply the desktop's normal writable root in this isolated test process.
    process.env.XPOD_MODULES_ROOT = path.join(temporary, 'modules');
    process.env.XPOD_MODULES_SEED = path.join(temporary, 'seed');
    process.env.XPOD_MODULES_OFFLINE = '1';
    runtime = new Runtime();
    globalThis.fetch = () => { throw new Error('Offline reopen attempted a network request'); };
  } else {
    runtime = new InstalledPiDurableModule(store);
  }
  opened = await open();
  assert.equal(opened?.sdkVersion, '1.7.0');
  assert.equal((await opened.device.startThread(conversation, scope).read()).length, 2);
  assert.equal(modelRequests, 1);
  assert.equal(downloads, 1);
  assert.equal(attempts, registry ? 1 : 2);
  console.log(registry
    ? 'Verified ' + name + '@' + expectedVersion + ' live registry install from registry.npmjs.org, module lease, SDK '
      + opened.sdkVersion + ', native turn and durable offline reopen'
    : 'Verified ' + name + '@' + expectedVersion + ' first-use install, retry, module lease, SDK '
      + opened.sdkVersion + ', native turn and durable reopen');
  if (consumerEvidence) {
    console.log('Pi Durable consumer evidence ' + JSON.stringify({
      schemaVersion: 1, kind: 'pi-durable-installed-consumer', name: installed.package, version: installed.version,
      integrity: installed.integrity, manifestSha256: installed.manifestSha256, platform: process.platform,
      arch: process.arch, runtime: process.versions.bun ? 'bun' : 'node',
      runtimeVersion: process.versions.bun ?? process.versions.node, transport: registry ? 'registry' : 'archive',
      metadataRequests: attempts, archiveDownloads: downloads, modelRequests, reopened: true,
    }));
  }
} finally {
  try { await opened?.close(); } finally {
    try { await runtime.close(); } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  }
}

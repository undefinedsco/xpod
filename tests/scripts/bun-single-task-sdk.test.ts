import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants } from 'node:zlib';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '../..');

describe('single-binary Task SDK', () => {
  it('loads the Agent and Gateway SDKs through the compiled Bun bootstrap', async () => {
    const parent = path.join(root, '.test-data/bun-single-task-sdk');
    fs.mkdirSync(parent, { recursive: true });
    const temporary = fs.mkdtempSync(path.join(parent, 'compiled-'));
    const stageRoot = path.join(temporary, 'package');
    try {
      const { stageRuntimeEsmPackages } = require('../../scripts/lib/runtime-esm-packages.cjs');
      const { createSingleBinaryEntry } = require('../../scripts/lib/bun-single-runtime-entry.cjs');
      const { encodeArchive } = require('../../scripts/lib/bun-single-archive.cjs');
      await stageRuntimeEsmPackages({ nodeModulesRoot: path.join(root, 'node_modules'), stageRoot });
      // Exercise the real lazy loader without pulling unrelated service startup into
      // this packaging regression. Same AST extraction pattern as the logger test.
      const source = ts.createSourceFile('driver.ts', fs.readFileSync(path.join(root,
        'src/api/runs/PiAgentRuntimeDriver.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
      const driver = source.statements.find(value => ts.isClassDeclaration(value)
        && value.name?.text === 'PiAgentRuntimeDriver') as ts.ClassDeclaration;
      const loader = driver.members.find(value => ts.isMethodDeclaration(value)
        && ts.isIdentifier(value.name) && value.name.text === 'loadPiSdk');
      expect(loader).toBeDefined();
      const cli = await esbuild.transform(`
        const fs = require('node:fs'); const path = require('node:path');
        const { pathToFileURL } = require('node:url');
        const PACKAGE_ROOT = path.dirname(__dirname);
        class PiAgentRuntimeDriver { static sdkPromise; options = {}; ${loader!.getText(source)} }
        (async () => {
          const sdk = await new PiAgentRuntimeDriver().loadPiSdk();
          if (typeof sdk.createAgentSession !== 'function') throw new Error('SDK factory missing');
          const gateway = await require('./gateway-probe.cjs').probe();
          console.log(JSON.stringify({ compiledLoader: true, sdkVersion: sdk.VERSION, gateway }));
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `, { loader: 'ts', format: 'cjs', target: 'node24' });
      fs.mkdirSync(path.join(stageRoot, 'dist'));
      fs.writeFileSync(path.join(stageRoot, 'dist/__cli__.cjs'), cli.code);
      fs.writeFileSync(path.join(stageRoot, 'package.json'), '{}');
      const piPackage = path.join(stageRoot, 'node_modules/@earendil-works/pi-ai/package.json');
      const piSdk = JSON.parse(fs.readFileSync(piPackage, 'utf8'));
      await esbuild.build({
        stdin: {
          resolveDir: root,
          contents: String.raw`
            import { strict as assert } from 'node:assert';
            import { existsSync, readFileSync } from 'node:fs';
            import { once } from 'node:events';
            import { createServer } from 'node:http';
            import path from 'node:path';
            import { AnthropicRuntimeAdapter } from './src/api/ai-gateway/providers/AnthropicRuntimeAdapter';
            import { PiCompatibleChatRuntimeAdapter } from './src/api/ai-gateway/providers/PiCompatibleChatRuntimeAdapter';
            import { PiOpenAiResponsesRuntimeAdapter } from './src/api/ai-gateway/providers/PiOpenAiResponsesRuntimeAdapter';
            import { ProviderHttpTransport } from './src/api/service/provider-http-transport';
            import { loadPiSubpath } from './src/api/ai-gateway/providers/PiRuntimeSupport';
            async function probeAnthropic() {
              const requests = [];
              const frames = [
                { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant',
                  model: 'fixture', content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'bundled Messages SDK' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
                { type: 'message_stop' },
              ];
              const server = createServer(async (req, res) => {
                let body = '';
                for await (const chunk of req) body += chunk;
                requests.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body) });
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
              });
              server.listen(0, '127.0.0.1');
              await once(server, 'listening');
              try {
                const origin = 'http://127.0.0.1:' + server.address().port;
                const baseUrl = origin + '/v1';
                const adapter = new AnthropicRuntimeAdapter({
                  defaultBaseUrl: baseUrl, safeBaseUrls: [baseUrl],
                  transport: new ProviderHttpTransport({ allowedPrivateOrigins: [origin], fetch: (url, init) => {
                    assert.equal(new URL(url).origin, origin);
                    return fetch(url, init);
                  } }),
                });
                const events = [];
                for await (const event of adapter.execute({
                  apiKey: 'gateway-fixture',
                  request: { model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
                    tools: [], stream: true, protocolExtensions: {} },
                })) events.push(event);
                assert.equal(requests.length, 1);
                const [request] = requests;
                assert.equal(request.method, 'POST');
                assert.equal(request.path, '/v1/messages');
                assert.equal(request.headers['x-api-key'], 'gateway-fixture');
                assert.equal(request.headers.authorization, undefined);
                assert.equal(request.headers['anthropic-version'], '2023-06-01');
                assert.equal(request.body.model, 'fixture');
                assert.equal(request.body.stream, true);
                return { text: events.find(event => event.type === 'text.delta')?.text,
                  finishReason: events.find(event => event.type === 'response.completed')?.finishReason };
              } finally {
                server.closeAllConnections();
                await new Promise(resolve => server.close(resolve));
              }
            }
            export async function probe() {
              const sdkPath = path.resolve(__dirname, '../node_modules/@earendil-works/pi-ai');
              const { version, exports } = JSON.parse(readFileSync(path.join(sdkPath, 'package.json'), 'utf8'));
              for (const subpath of ['models', 'api/anthropic-messages', 'api/openai-completions', 'api/openai-responses', 'utils/transcript']) {
                assert.equal(exports['./' + subpath], './dist/' + subpath + '.js');
                assert(existsSync(path.join(sdkPath, exports['./' + subpath])));
              }
              const { createModels, createProvider, hasApi } = await loadPiSubpath('models');
              assert.equal(typeof createModels, 'function');
              assert.equal(typeof createProvider, 'function');
              assert.equal(typeof hasApi, 'function');
              let requests = 0;
              const adapter = new PiCompatibleChatRuntimeAdapter({
                provider: 'fixture',
                defaultBaseUrl: 'https://provider.invalid/v1',
                safeBaseUrls: ['https://provider.invalid/v1'],
                transport: new ProviderHttpTransport({
                  resolver: async () => [{ address: '93.184.216.34', family: 4 }],
                  fetch: async (url, options) => {
                    requests++;
                    assert.equal(String(url), 'https://provider.invalid/v1/chat/completions');
                    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer gateway-fixture');
                    const chunk = { id: 'fixture', choices: [{ index: 0,
                      delta: { content: 'bundled SDK' }, finish_reason: 'stop' }] };
                    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
                      { headers: { 'content-type': 'text/event-stream' } });
                  },
                }),
              });
              const events = [];
              for await (const event of adapter.execute({
                apiKey: 'gateway-fixture',
                request: {
                  model: 'fixture',
                  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
                  tools: [], stream: true, protocolExtensions: {},
                },
              })) events.push(event);
              let responsesRequests = 0;
              const responseAdapter = new PiOpenAiResponsesRuntimeAdapter({
                defaultBaseUrl: 'https://provider.invalid/v1',
                safeBaseUrls: ['https://provider.invalid/v1'],
                transport: new ProviderHttpTransport({
                  resolver: async () => [{ address: '93.184.216.34', family: 4 }],
                  fetch: async (url, options) => {
                    responsesRequests++;
                    assert.equal(String(url), 'https://provider.invalid/v1/responses');
                    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer gateway-fixture');
                    const item = { id: 'msg_fixture', type: 'message' };
                    const frames = [
                      { type: 'response.created', response: { id: 'resp_fixture' } },
                      { type: 'response.output_item.added', output_index: 0, item },
                      { type: 'response.output_text.delta', output_index: 0, delta: 'bundled Responses SDK' },
                      { type: 'response.output_item.done', output_index: 0, item },
                      { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed' } },
                    ];
                    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
                      { headers: { 'content-type': 'text/event-stream' } });
                  },
                }),
              });
              const responseEvents = [];
              for await (const event of responseAdapter.execute({
                apiKey: 'gateway-fixture',
                request: {
                  model: 'fixture',
                  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
                  tools: [], stream: true, protocolExtensions: {},
                },
              })) responseEvents.push(event);
              const anthropic = await probeAnthropic();
              assert(require.cache[path.join(sdkPath, exports['./api/anthropic-messages'])],
                'Gateway did not load Anthropic Messages from the extracted SDK');
              return {
                version, requests, anthropic,
                text: events.find(event => event.type === 'text.delta')?.text,
                finishReason: events.find(event => event.type === 'response.completed')?.finishReason,
                responsesRequests,
                responsesText: responseEvents.find(event => event.type === 'text.delta')?.text,
                responsesFinishReason: responseEvents.find(event => event.type === 'response.completed')?.finishReason,
              };
            }
          `,
        },
        outfile: path.join(stageRoot, 'dist/gateway-probe.cjs'),
        bundle: true, format: 'cjs', platform: 'node', target: 'node22',
        external: Object.keys(piSdk.exports).map(subpath => piSdk.name + subpath.slice(1)),
      });
      const files = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true })
        .flatMap(entry => entry.isDirectory() ? files(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);
      const entries = files(stageRoot).map(file => ({ path: path.relative(stageRoot, file).split(path.sep).join('/'),
        content: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 }));
      const archive = brotliCompressSync(encodeArchive(entries).container, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      const entry = path.join(temporary, 'entry.ts');
      const binary = path.join(temporary, 'xpod-test');
      fs.writeFileSync(entry, createSingleBinaryEntry(createHash('sha256').update(archive).digest('hex'), archive));
      execFileSync('bun', ['build', '--compile', entry, '--outfile', binary], { timeout: 60_000, stdio: 'pipe' });
      const output = execFileSync(binary, [], { cwd: temporary, encoding: 'utf8', timeout: 30_000,
        env: { PATH: process.env.PATH, XPOD_BUN_SINGLE_CACHE_DIR: path.join(temporary, 'cache'), NODE_PATH: '',
          ANTHROPIC_API_KEY: 'unused-ambient-fixture', ANTHROPIC_AUTH_TOKEN: 'unused-ambient-token' } });
      expect(JSON.parse(output.trim())).toEqual({
        compiledLoader: true,
        sdkVersion: '1.7.0',
        gateway: {
          version: '1.7.0', requests: 1, text: 'bundled SDK', finishReason: 'stop',
          anthropic: { text: 'bundled Messages SDK', finishReason: 'end_turn' },
          responsesRequests: 1, responsesText: 'bundled Responses SDK', responsesFinishReason: 'completed',
        },
      });
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }, 90_000);

  it('creates a real agent session using only the staged runtime dependencies', async () => {
    const parent = path.join(root, '.test-data/bun-single-task-sdk');
    fs.mkdirSync(parent, { recursive: true });
    const stageRoot = fs.mkdtempSync(path.join(parent, 'case-'));
    try {
      const { stageRuntimeEsmPackages } = require('../../scripts/lib/runtime-esm-packages.cjs');
      await stageRuntimeEsmPackages({ nodeModulesRoot: path.join(root, 'node_modules'), stageRoot });
      const output = execFileSync('node', ['--input-type=module', '-e', `
        import { registerHooks, isBuiltin } from 'node:module';
        import { fileURLToPath, pathToFileURL } from 'node:url';
        import path from 'node:path';
        const root = ${JSON.stringify(stageRoot)};
        registerHooks({ resolve(specifier, context, nextResolve) {
          const result = nextResolve(specifier, context);
          if (!isBuiltin(specifier) && result.url.startsWith('file:')
            && !fileURLToPath(result.url).startsWith(root + path.sep)) {
            throw new Error('Runtime dependency escaped the installed package: ' + specifier);
          }
          return result;
        } });
        const stagedRoot = path.join(root, 'node_modules/@earendil-works/pi-coding-agent');
        const sdk = await import(pathToFileURL(path.join(stagedRoot, 'dist/index.js')));
        // V01: report the version the staged artifact actually loaded, not just the manifest pin.
        const sdkVersion = sdk.VERSION ?? sdk.default?.VERSION;
        if (sdkVersion !== '1.7.0') {
          throw new Error('Staged SDK version mismatch: ' + sdkVersion);
        }
        const cwd = path.join(root, 'workspace');
        for (const name of ['createCodingTools', 'createReadOnlyTools', 'createBashTool',
          'createEditTool', 'createReadTool', 'createWriteTool']) {
          if (!sdk[name](cwd)) throw new Error('Task tool factory is unavailable: ' + name);
        }
        const credentials = { entries: new Map(),
          async read(id) { return this.entries.get(id); },
          async list() { return [...this.entries].map(([providerId, credential]) => ({ providerId, type: credential.type })); },
          async modify(id, fn) { const next = await fn(this.entries.get(id));
            if (next !== undefined) this.entries.set(id, next); return next; },
          async delete(id) { this.entries.delete(id); } };
        await credentials.modify('xpod', async () => ({ type: 'api_key', key: 'fixture-only' }));
        const modelRuntime = await sdk.ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
        modelRuntime.registerProvider('xpod', { baseUrl: 'https://example.invalid/v1', api: 'openai-completions',
          models: [{ id: 'fixture', name: 'fixture', provider: 'xpod', api: 'openai-completions',
            baseUrl: 'https://example.invalid/v1', input: ['text'], reasoning: false,
            contextWindow: 1024, maxTokens: 128, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
        const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir: path.join(root, 'agent'),
          noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true });
        await resourceLoader.reload();
        const { session } = await sdk.createAgentSession({ cwd, modelRuntime, resourceLoader,
          settingsManager: sdk.SettingsManager.inMemory(), sessionManager: sdk.SessionManager.inMemory(cwd),
          tools: [], customTools: [], model: modelRuntime.getModel('xpod', 'fixture') });
        if (!session.agent) throw new Error('Task agent session was not created');
        session.dispose();
        console.log(JSON.stringify({ imported: true, sessionCreated: true, isolated: true,
          sdkVersion }));
      `], { cwd: stageRoot, encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_PATH: '' } });
      expect(JSON.parse(output.trim())).toEqual({ imported: true, sessionCreated: true, isolated: true, sdkVersion: '1.7.0' });
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const childProgram = String.raw`
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { askWorker, readWorkerReply } from './src/cli/commands/superagent-control';

import { startSuperAgentControllerRenewal } from './src/api/runs/SuperAgentControllerRenewal';

let renewal;
const deviceOrigin = process.env.XPOD_HANDOFF_FIXTURE_DEVICE_ORIGIN;
const gatewayUrl = process.env.XPOD_GATEWAY_URL;
const fixtureFetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === deviceOrigin) return fetch(new URL(url.pathname + url.search, gatewayUrl), init);
  if (url.origin !== gatewayUrl) throw new Error('Unexpected fixture destination');
  return fetch(input, init);
};

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.kind === 'hold-lease') {
    // Renewal must die with this process and keep running during a long Worker question.
    renewal ??= startSuperAgentControllerRenewal({
      relay: { origin: gatewayUrl, token: process.env.XPOD_INVOCATION_TOKEN },
      podPath: new URL(process.env.XPOD_POD_URL).pathname,
      signal: new AbortController().signal,
    });
    process.stdout.write(JSON.stringify({ id: request.id, ok: true }) + '\n');
    continue;
  }
  if (request.kind === 'read-spec') {
    try {
      const source = new URL('handoff-spec.txt', process.env.XPOD_POD_URL);
      const target = new URL(source.pathname, gatewayUrl);
      const response = await fetch(target, {
        headers: { authorization: 'Bearer ' + process.env.XPOD_INVOCATION_TOKEN, accept: 'text/plain' },
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Pod spec unavailable');
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, data: await response.text() }) + '\n');
    } catch {
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, code: 'spec_unavailable' }) + '\n');
    }
    continue;
  }
  if (request.kind !== 'command') {
    try {
      const options = { fetchImpl: fixtureFetch, waitMs: request.waitMs };
      const data = await (request.kind === 'ask' ? askWorker(request.input, options) : readWorkerReply(request.input, options));
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, data }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, code: error?.code, status: error?.data?.status }) + '\n');
    }
    continue;
  }
  const command = spawnSync('bun', ['src/cli/index.ts', ...request.args, '--json'], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 256 * 1024,
  });
  let envelope;
  try {
    const stdout = command.stdout.trim();
    const start = stdout.lastIndexOf('\n{\n  "ok":');
    envelope = JSON.parse(start < 0 ? stdout : stdout.slice(start + 1));
  } catch { /* Unstructured CLI output stays private. */ }
  const response = command.status === 0 && envelope?.ok
    ? { id: request.id, ok: true, data: envelope.data }
    : { id: request.id, ok: false, code: envelope?.code, status: envelope?.data?.status };
  process.stdout.write(JSON.stringify(response) + '\n');
}
await renewal?.close();
`;

interface WorkerQuestion {
  operation: 'admit-message' | 'reviewer-admit-message';
  runId: string;
  messageId: string;
  text: string;
}

export async function startLiveHandoffController(options: {
  token: string; podUrl: string; gatewayUrl: string; deviceOrigin: string;
}) {
  const child = spawn('bun', ['-e', childProgram], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      XPOD_INVOCATION_TOKEN: options.token, XPOD_POD_URL: options.podUrl, XPOD_GATEWAY_URL: options.gatewayUrl,
      XPOD_HANDOFF_FIXTURE_DEVICE_ORIGIN: options.deviceOrigin,
    },
  });
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const stop = (error: Error) => {
    closed = true;
    for (const operation of pending.values()) operation.reject(error);
    pending.clear();
  };
  const ended = new Promise<void>(resolve => {
    child.once('close', () => { stop(new Error('Controller process exited')); resolve(); });
  });
  child.on('error', () => stop(new Error('Controller process failed')));
  child.stdin.on('error', () => stop(new Error('Controller input was closed')));
  createInterface({ input: child.stdout }).on('line', line => {
    let response: { id: number; ok: boolean; data?: unknown; code?: unknown; status?: unknown };
    try { response = JSON.parse(line); } catch { stop(new Error('Controller returned an invalid receipt')); return; }
    const operation = pending.get(response.id);
    if (!operation) return;
    pending.delete(response.id);
    if (response.ok) operation.resolve(response.data);
    else {
      const code = typeof response.code === 'string' && /^[a-z0-9_]{1,64}$/iu.test(response.code) ? response.code : 'unknown';
      const status = Number.isInteger(response.status) ? String(response.status) : 'unknown';
      operation.reject(new Error(`Controller command failed (${code}, HTTP ${status})`));
    }
  });
  if (!child.pid) {
    await ended;
    throw new Error('Controller process could not start');
  }
  function run(request: object): Promise<unknown> {
    if (closed) return Promise.reject(new Error('Controller process is closed'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ ...request, id }) + '\n');
    });
  }
  return {
    pid: child.pid,
    invoke: (args: string[]) => run({ kind: 'command', args }),
    holdLease: () => run({ kind: 'hold-lease' }),
    async crash() {
      if (closed || !child.kill('SIGKILL')) throw new Error('Could not interrupt the test controller');
      await ended;
      if (child.signalCode !== 'SIGKILL') throw new Error('Test controller did not exit by SIGKILL');
    },
    readSpec: () => run({ kind: 'read-spec' }),
    ask: (input: WorkerQuestion, waitMs: number) => run({ kind: 'ask', input, waitMs }),
    readReceipt: (input: { runId: string; messageId: string }) => run({ kind: 'receipt', input }),
    async close() {
      if (!closed) child.stdin.end();
      await ended;
    },
  };
}

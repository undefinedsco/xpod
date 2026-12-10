import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Argv, CommandModule } from 'yargs';
import { normalizeVerifiedPodRoot } from '../../api/ai-gateway/pod/PodBaseUrlResolver';
import { parseLocalWorkerMessageRequest } from '../../api/runs/LocalWorkerMessageAdmission';
import { createLocalWorkerMessageHttpTransport } from '../../api/runs/LocalWorkerMessageTransport';
import { createLocalRunHttpTransport, LocalRunDelivery, PENDING_RUN_PROJECTION_PATH } from '../../api/runs/LocalRunDelivery';
import { isDispatchInExecutionPod, LocalRunDispatchStore, type LocalRunDispatch, type PendingLocalRunDispatch } from '../../api/runs/LocalRunDispatchStore';
import { getSqliteRuntime } from '../../storage/SqliteRuntime';
import { authFetch, getStoredAuthStatus, requireAuthContext } from '../lib/auth-context';
import { getSolidHomeDir } from '../lib/credentials-store';
import { handleCliError, writeJsonResult } from '../lib/output';

interface DeliveryArgs {
  endpoint: string;
  device: string;
  pod: string;
  json: boolean;
}

const MAX_ENVELOPE_BYTES = 64 * 1024;

function deliveryOptions(yargs: Argv) {
  return yargs
    .option('endpoint', { type: 'string', demandOption: true, description: 'Trusted execution device origin' })
    .option('device', { type: 'string', demandOption: true, description: 'Installed execution device ID' })
    .option('pod', { type: 'string', demandOption: true, description: 'Exact Pod storage URL selected for this Run' })
    .option('json', { type: 'boolean', default: false, description: 'Output a JSON receipt or delivery status' });
}

function deviceOrigin(value: string): URL {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The device endpoint must be an HTTPS origin or a local loopback origin');
  }
  return url;
}

async function authenticatedDeviceFetch(podIri: string, expectedOwner?: string): Promise<typeof fetch> {
  const context = await requireAuthContext();
  if (expectedOwner && context.webId !== expectedOwner) throw new Error('The signed-in Solid account changed');
  return (input, options) => {
    const headers = new Headers(options?.headers);
    headers.set('X-Xpod-Pod-Url', podIri);
    return authFetch(context, String(input), { ...options, headers, redirect: 'error' });
  };
}

export async function executeWorkerDeviceMessage(
  value: unknown,
  args: Pick<DeliveryArgs, 'endpoint' | 'device' | 'pod'>,
) {
  const request = parseLocalWorkerMessageRequest(value);
  if (request.targetDeviceId !== args.device) throw new Error('Worker message does not match the selected device');
  const podIri = normalizeVerifiedPodRoot(args.pod);
  const transport = createLocalWorkerMessageHttpTransport(deviceOrigin(args.endpoint), await authenticatedDeviceFetch(podIri));
  return transport(request, AbortSignal.timeout(20_000));
}

async function withDelivery<T>(args: DeliveryArgs, operate: (
  delivery: LocalRunDelivery,
  outbox: LocalRunDispatchStore,
  podIri: string,
  publishPending: (projections: PendingLocalRunDispatch[]) => Promise<void>,
) => Promise<T>): Promise<T> {
  const endpoint = deviceOrigin(args.endpoint);
  const podIri = normalizeVerifiedPodRoot(args.pod);
  const { webId } = getStoredAuthStatus();
  if (!webId) throw new Error('Sign in with the existing Solid account before sending a Run');
  if (!args.device || args.device.length > 256 || args.device.trim() !== args.device) {
    throw new Error('Invalid execution device ID');
  }

  const directory = join(getSolidHomeDir(), 'run-outbox');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('The Run outbox must be in a private directory owned by this user');
  }
  const key = createHash('sha256').update(JSON.stringify([webId, podIri, args.device, endpoint.origin])).digest('hex');
  const file = join(directory, `${key}.sqlite`);
  const handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || (fileStat.mode & 0o077) !== 0 ||
        (process.getuid && fileStat.uid !== process.getuid())) {
      throw new Error('The Run outbox must be a private file owned by this user');
    }
  } finally { await handle.close(); }

  const db = getSqliteRuntime().openDatabase(file);
  try {
    const outbox = new LocalRunDispatchStore(db, { webId, podIri, deviceId: 'cli-origin' });
    let authorizedFetch: Promise<typeof fetch> | undefined;
    const connect = () => authorizedFetch ??= authenticatedDeviceFetch(podIri, webId);
    const delivery = new LocalRunDelivery(outbox, async device => device === args.device
      ? createLocalRunHttpTransport(endpoint, await connect()) : undefined);
    const publishPending = async (projections: PendingLocalRunDispatch[]) => {
      if (projections.length === 0) return;
      const signal = AbortSignal.timeout(6_000);
      try {
        const target = new URL(PENDING_RUN_PROJECTION_PATH, podIri);
        deviceOrigin(target.origin);
        const fetch = await connect();
        for (const pending of projections) {
          if (signal.aborted) return;
          try {
            const response = await fetch(target, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(pending), signal,
            });
            await response.body?.cancel();
          } catch {
            // The pending row remains the source for later publication while delivery is pending.
          }
        }
      } catch {
        // Pod availability and delivery over the execution-device connection are independent.
      }
    };
    return await operate(delivery, outbox, podIri, publishPending);
  } finally { db.close(); }
}

async function readEnvelope(label: string): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_ENVELOPE_BYTES) throw new Error(`The ${label} exceeds 64 KiB`);
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error(`Supply one JSON ${label} on stdin`); }
  return value;
}

async function readDispatch(): Promise<LocalRunDispatch> {
  const value = await readEnvelope('Run dispatch');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Run dispatch');
  return value as LocalRunDispatch;
}

export const runDeliveryCommand: CommandModule = {
  command: 'run <command>',
  describe: 'Send a Run directly to its execution device',
  builder: yargs => yargs
    .command<DeliveryArgs>({
      command: 'dispatch',
      describe: 'Save a JSON dispatch from stdin and attempt delivery',
      builder: deliveryOptions,
      handler: async args => {
        try {
          const request = await readDispatch();
          const result = await withDelivery(args, async (delivery, _outbox, podIri, publishPending) => {
            if (args.device !== request.targetDeviceId || !isDispatchInExecutionPod(request, podIri)) {
              throw new Error('Run dispatch must match the trusted device and selected Pod');
            }
            const staged = delivery.stage(request);
            const [delivered] = await Promise.allSettled([
              delivery.dispatch(request, AbortSignal.timeout(20_000)),
              publishPending(staged ? [staged] : []),
            ]);
            return delivered.status === 'fulfilled'
              ? { delivery: 'accepted', ...delivered.value }
              : { delivery: 'pending', requestId: request.requestId, runId: request.runId, targetDeviceId: args.device };
          });
          if (args.json) writeJsonResult(result);
          else console.log(`${result.runId}: ${result.delivery === 'accepted' ? 'accepted by the execution device' : 'saved locally, awaiting delivery'}`);
        } catch (error) { handleCliError(error, args.json); }
      },
    })
    .command<DeliveryArgs>({
      command: 'resume',
      describe: 'Retry delivery of retained Runs to this device',
      builder: deliveryOptions,
      handler: async args => {
        try {
          const pending = await withDelivery(args, async (delivery, outbox, _podIri, publishPending) => {
            const [result] = await Promise.allSettled([
              delivery.resumePending(AbortSignal.timeout(20_000)),
              publishPending(outbox.pendingProjections()),
            ]);
            if (result.status === 'rejected') throw result.reason;
            return result.value;
          })
            .catch(error => {
              if (error instanceof Error && error.name === 'TimeoutError') return [args.device];
              throw error;
            });
          if (args.json) writeJsonResult({ pending });
          else console.log(pending.length === 0 ? 'Pending Runs delivered' : 'Runs remain queued locally');
        } catch (error) { handleCliError(error, args.json); }
      },
    })
    .command<DeliveryArgs>({
      command: 'worker-message',
      describe: 'Deliver an admitted Worker message or read its receipt using a JSON envelope on stdin',
      builder: deliveryOptions,
      handler: async args => {
        try {
          const result = await executeWorkerDeviceMessage(await readEnvelope('Worker message'), args);
          if (args.json) writeJsonResult(result);
          else console.log(result.status === 'replied' ? result.reply : result.status);
        } catch (error) { handleCliError(error, args.json); }
      },
    })
    .demandCommand(1)
    .strict(),
  handler: () => undefined,
};

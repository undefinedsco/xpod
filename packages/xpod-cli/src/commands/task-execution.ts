import type { Argv, CommandModule } from 'yargs';
import { authFetch, CliCommandError, requireAuthContext } from '@undefineds.co/xpod-client';
import { handleCliError, writeJsonResult } from '../lib/output';

/**
 * One authenticated request to the Xpod origin for an exact Pod.
 *
 * Injected in tests; by default it uses the signed-in session and names the
 * Pod explicitly, the same scope the Tasks UI sends.
 */
export type TaskApiRequest = (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>;

interface ExecutionArgs {
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

interface ScheduleArgs extends ExecutionArgs {
  device: string;
  prompt: string;
  workspace?: string;
  'interval-seconds'?: number;
  cron?: string;
}

interface SessionArgs extends ExecutionArgs {
  device: string;
  prompt: string;
  workspace?: string;
}

/** The parts of the device catalogue a CLI user chooses from. Wording stays with the UI. */
export interface ExecutionDeviceView {
  deviceId: string;
  hosting: 'cloud' | 'user';
  available: boolean;
  reason?: string;
  piWorkspace?: string;
  acceptsManagedSchedules: boolean;
}

export async function defaultTaskApiRequest(options: { url?: string; podUrl?: string }): Promise<{ request: TaskApiRequest; podUrl: string }> {
  const context = await requireAuthContext({ url: options.url });
  const podUrl = options.podUrl?.trim() || context.podRoot;
  return {
    podUrl,
    request: (path, init = {}) => authFetch(context, new URL(path, context.baseUrl).toString(), {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        'X-Xpod-Pod-Url': podUrl,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  };
}

async function readJson(response: Response, operation: string): Promise<Record<string, unknown>> {
  const data = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : `${operation} failed with HTTP ${response.status}`;
    throw new CliCommandError(`http_${response.status}`, message, 1);
  }
  return data ?? {};
}

/** Project `/api/tasks/execution` for display; the hosting field, not the id, decides how a device is shown. */
export function projectExecutionDevice(execution: unknown): ExecutionDeviceView | undefined {
  const device = execution as {
    deviceId?: unknown; hosting?: unknown; piWorkspace?: unknown; acceptsManagedSchedules?: unknown;
    unavailable?: { code?: unknown };
  } | null | undefined;
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId) return undefined;
  const reason = typeof device.unavailable?.code === 'string' ? device.unavailable.code : undefined;
  return {
    deviceId: device.deviceId,
    hosting: device.hosting === 'cloud' ? 'cloud' : 'user',
    available: reason === undefined,
    ...(reason ? { reason } : {}),
    ...(typeof device.piWorkspace === 'string' ? { piWorkspace: device.piWorkspace } : {}),
    acceptsManagedSchedules: device.acceptsManagedSchedules === true,
  };
}

export async function listExecutionDevices(request: TaskApiRequest): Promise<ExecutionDeviceView[]> {
  const data = await readJson(await request('/api/tasks/execution'), 'Reading execution devices');
  const device = projectExecutionDevice(data.execution);
  return device ? [device] : [];
}

export function formatExecutionDevice(device: ExecutionDeviceView): string {
  const where = device.hosting === 'cloud' ? 'cloud' : 'user device';
  const state = device.available ? 'available' : `unavailable (${device.reason})`;
  const note = device.hosting === 'cloud' && device.available ? ' — session content is stored in your Pod' : '';
  return `${device.deviceId}\t${where}\t${state}${note}`;
}

/** A scheduled Pi Task on the device the caller named; nothing is chosen for them. */
export async function scheduleTaskOnDevice(request: TaskApiRequest, input: {
  deviceId: string; prompt: string; workspace: string; intervalSeconds?: number; cron?: string;
}): Promise<Record<string, unknown>> {
  if ((input.intervalSeconds === undefined) === (input.cron === undefined)) {
    throw new CliCommandError('invalid_argument', 'Pass exactly one of --interval-seconds or --cron', 2);
  }
  return readJson(await request('/api/tasks', { method: 'POST', body: {
    kind: input.cron === undefined ? 'interval' : 'cron', prompt: input.prompt, workspace: input.workspace,
    runner: 'pi:pi', deviceId: input.deviceId,
    ...(input.cron === undefined ? { intervalSeconds: input.intervalSeconds } : { cron: input.cron }),
  } }), 'Creating the scheduled task');
}

/** Start a Pi session on the named device. The origin admits it; a streamed refusal is an error. */
export async function startPiSessionOnDevice(request: TaskApiRequest, input: {
  deviceId: string; prompt: string; workspace: string;
}): Promise<{ threadId: string }> {
  const response = await request('/v1/chatkit', { method: 'POST', body: {
    type: 'threads.create',
    metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
    params: {
      workspace: input.workspace, execution_device_id: input.deviceId,
      input: { content: [{ type: 'input_text', text: input.prompt }] },
    },
  } });
  if (!response.ok) await readJson(response, 'Starting the session');
  let threadId: string | undefined;
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const event = JSON.parse(line.slice(6)) as { type?: string; thread?: { id?: unknown }; error?: { message?: unknown } };
    if (event.type === 'error') {
      throw new CliCommandError('session_refused', typeof event.error?.message === 'string'
        ? event.error.message : 'The selected execution device refused the session', 1);
    }
    if (event.type === 'thread.created' && typeof event.thread?.id === 'string') threadId = event.thread.id;
  }
  if (!threadId) throw new CliCommandError('session_refused', 'The session was not created', 1);
  return { threadId };
}

function connectionOptions<T>(yargs: Argv): Argv<T> {
  return yargs
    .option('url', { alias: 'u', type: 'string', description: 'Xpod origin override (defaults to the signed-in server)' })
    .option('pod-url', { type: 'string', description: 'Pod to act on (defaults to the signed-in Pod)' })
    .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }) as unknown as Argv<T>;
}

function deviceOptions<T>(yargs: Argv): Argv<T> {
  return connectionOptions<T>(yargs)
    .option('device', { type: 'string', demandOption: true, description: 'Execution device id from `xpod task devices` (required; never defaulted)' })
    .option('prompt', { type: 'string', demandOption: true, description: 'What the agent should do' })
    .option('workspace', { type: 'string', description: 'Workspace inside the Pod (defaults to the device\'s Pi workspace)' }) as unknown as Argv<T>;
}

async function resolveWorkspace(request: TaskApiRequest, deviceId: string, workspace?: string): Promise<string> {
  if (workspace?.trim()) return workspace.trim();
  const device = (await listExecutionDevices(request)).find(candidate => candidate.deviceId === deviceId);
  if (!device?.available || !device.piWorkspace) {
    throw new CliCommandError('device_unavailable', device?.reason
      ? `Execution device ${deviceId} is unavailable (${device.reason})`
      : `Execution device ${deviceId} is not available for this Pod`, 1);
  }
  return device.piWorkspace;
}

export const devicesCommand: CommandModule<object, ExecutionArgs> = {
  command: 'devices',
  describe: 'List execution devices for this Pod, including the cloud execution location',
  builder: yargs => connectionOptions<ExecutionArgs>(yargs),
  handler: async (argv) => {
    try {
      const { request } = await defaultTaskApiRequest({ url: argv.url, podUrl: argv['pod-url'] });
      const devices = await listExecutionDevices(request);
      if (argv.json) {
        writeJsonResult({ devices }, 'task_devices');
        return;
      }
      process.stdout.write(devices.length ? `${devices.map(formatExecutionDevice).join('\n')}\n` : 'No execution device for this Pod\n');
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const scheduleCommand: CommandModule<object, ScheduleArgs> = {
  command: 'schedule',
  describe: 'Create a scheduled Pi task on an explicitly chosen execution device',
  builder: yargs => deviceOptions<ScheduleArgs>(yargs)
    .option('interval-seconds', { type: 'number', description: 'Run every N seconds' })
    .option('cron', { type: 'string', description: 'Run on this cron schedule' }),
  handler: async (argv) => {
    try {
      const { request } = await defaultTaskApiRequest({ url: argv.url, podUrl: argv['pod-url'] });
      const result = await scheduleTaskOnDevice(request, {
        deviceId: argv.device, prompt: argv.prompt,
        workspace: await resolveWorkspace(request, argv.device, argv.workspace),
        intervalSeconds: argv['interval-seconds'], cron: argv.cron,
      });
      if (argv.json) {
        writeJsonResult(result, 'task_schedule');
        return;
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const sessionCommand: CommandModule<object, SessionArgs> = {
  command: 'session',
  describe: 'Start a Pi session on an explicitly chosen execution device',
  builder: yargs => deviceOptions<SessionArgs>(yargs),
  handler: async (argv) => {
    try {
      const { request } = await defaultTaskApiRequest({ url: argv.url, podUrl: argv['pod-url'] });
      const result = await startPiSessionOnDevice(request, {
        deviceId: argv.device, prompt: argv.prompt,
        workspace: await resolveWorkspace(request, argv.device, argv.workspace),
      });
      if (argv.json) {
        writeJsonResult(result, 'task_session');
        return;
      }
      process.stdout.write(`Started session ${result.threadId}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

import { randomUUID } from 'node:crypto';
import {
  authenticatedFetch,
  normalizeGatewayBaseUrl,
  normalizePodBaseUrl,
  requireAuthContext,
  type CliAuthContext,
} from '@undefineds.co/xpod-client';
import { CliCommandError } from './output';
import { readRunModelReceipt, type ModelReceiptResult } from './run-model-receipt';

export type TaskTriggerKind = 'event' | 'cron' | 'interval';
export type TaskAgentRole = 'superagent' | 'worker';

export interface TaskRunInput {
  instruction: string;
  deviceId: string;
  runner: string;
  workspace: string;
  title?: string;
  model?: string;
  agentId?: string;
  agentRole?: TaskAgentRole;
  triggerKind?: TaskTriggerKind;
  eventName?: string;
  cron?: string;
  intervalSeconds?: number;
  source?: string;
  requestId?: string;
  start?: boolean;
}

export interface TaskRunClientOptions {
  url?: string;
  podUrl?: string;
  requireAuthImpl?: (options: { url?: string }) => Promise<CliAuthContext>;
  fetchImpl?: typeof fetch;
  nowImpl?: () => number;
}

export interface TaskRunResult {
  webId: string;
  podRoot: string;
  baseIri: string;
  apiBaseUrl: string;
  started: boolean;
  task: Record<string, unknown>;
  run?: Record<string, unknown>;
  requestId?: string;
}

export interface TaskExecutorsResult {
  webId: string;
  podRoot: string;
  baseIri: string;
  apiBaseUrl: string;
  execution: unknown;
}

const RUNNER_REF_RE = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/iu;

function validateTaskRunInput(input: TaskRunInput): void {
  if (!input.instruction.trim()) {
    throw new CliCommandError('invalid_argument', 'Task instruction is required.', 2);
  }
  if (!input.deviceId.trim()) {
    throw new CliCommandError('invalid_argument', 'Target execution device (--device) is required.', 2);
  }
  const runner = input.runner.trim();
  if (!RUNNER_REF_RE.test(runner)) {
    throw new CliCommandError(
      'invalid_argument',
      `Invalid runner "${input.runner}". Expected <protocol>:<type> (e.g. pi:pi or acp:agy).`,
      2,
    );
  }
  if (!input.workspace.trim()) {
    throw new CliCommandError('invalid_argument', 'Workspace URI (--workspace) is required.', 2);
  }
  const triggerKind = input.triggerKind ?? 'event';
  if (triggerKind !== 'event' && triggerKind !== 'cron' && triggerKind !== 'interval') {
    throw new CliCommandError('invalid_argument', `Invalid trigger kind "${triggerKind}". Expected event, cron, or interval.`, 2);
  }
  if (input.agentRole !== undefined && input.agentRole !== 'superagent' && input.agentRole !== 'worker') {
    throw new CliCommandError('invalid_argument', `Invalid agent role "${input.agentRole}". Expected superagent or worker.`, 2);
  }
  if (input.intervalSeconds !== undefined && (!Number.isFinite(input.intervalSeconds) || input.intervalSeconds <= 0)) {
    throw new CliCommandError('invalid_argument', 'Interval seconds must be a positive number.', 2);
  }
  if (input.source !== undefined && !/^https?:\/\//iu.test(input.source.trim())) {
    throw new CliCommandError('invalid_argument', 'Source must be an http(s) URL.', 2);
  }
}

function resolveApiOrigin(auth: CliAuthContext, urlOverride?: string): string {
  const raw = urlOverride?.trim() || auth.baseUrl;
  return normalizeGatewayBaseUrl(raw);
}

async function callTaskApi<T>(
  auth: CliAuthContext,
  targetUrl: string,
  podUrl: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Xpod-Pod-Url': podUrl,
    ...(init.headers as Record<string, string> | undefined),
  };
  let response: Response;
  if (fetchImpl && fetchImpl !== fetch) {
    headers.Authorization = `Bearer ${auth.accessToken}`;
    response = await fetchImpl(targetUrl, { ...init, headers });
  } else {
    response = await authenticatedFetch(targetUrl, auth.accessToken, { ...init, headers });
  }
  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  if (!response.ok) {
    const errMessage = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
      ? (parsed as { error: string }).error
      : `Task API request failed with HTTP ${response.status}.`;
    throw new CliCommandError(`http_${response.status}`, errMessage, 1, {
      status: response.status,
      url: targetUrl,
    });
  }
  return (parsed ?? {}) as T;
}

/**
 * Lists verified execution devices, runners, and workspaces for the selected Pod
 * using the signed-in human session (`xpod login`).
 */
export async function executeTaskExecutorsCommand(
  options: TaskRunClientOptions = {},
): Promise<TaskExecutorsResult> {
  const requireAuth = options.requireAuthImpl ?? requireAuthContext;
  const auth = await requireAuth({ url: options.url });
  const podRoot = normalizePodBaseUrl(options.podUrl?.trim() || auth.podRoot);
  const apiBaseUrl = resolveApiOrigin(auth, options.url);
  const data = await callTaskApi<{ execution?: unknown }>(
    auth,
    `${apiBaseUrl}/api/tasks/execution`,
    podRoot,
    { method: 'GET' },
    options.fetchImpl,
  );
  return {
    webId: auth.webId,
    podRoot,
    baseIri: auth.baseIri,
    apiBaseUrl,
    execution: data.execution ?? null,
  };
}

/**
 * Creates a device-bound Task via `POST /api/tasks` and (unless `start: false`)
 * immediately dispatches it via `POST /api/tasks/run` using the authenticated
 * human session (`xpod login`).
 *
 * Intentionally separate from `xpod task dispatch` (`PATCH /.data/task/index.ttl`),
 * which remains scoped exclusively to inside-Run `xpod_inv_v1.*` invocation tokens.
 */
export async function executeTaskRunCommand(
  input: TaskRunInput,
  options: TaskRunClientOptions = {},
): Promise<TaskRunResult> {
  validateTaskRunInput(input);
  const requireAuth = options.requireAuthImpl ?? requireAuthContext;
  const auth = await requireAuth({ url: options.url });
  const podRoot = normalizePodBaseUrl(options.podUrl?.trim() || auth.podRoot);
  const apiBaseUrl = resolveApiOrigin(auth, options.url);
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const triggerKind: TaskTriggerKind = input.triggerKind ?? 'event';

  const createBody: Record<string, unknown> = {
    kind: triggerKind,
    prompt: input.instruction.trim(),
    workspace: input.workspace.trim(),
    deviceId: input.deviceId.trim(),
    runner: input.runner.trim(),
  };
  if (input.title?.trim()) createBody.title = input.title.trim();
  if (input.model?.trim()) createBody.model = input.model.trim();
  if (input.agentId?.trim()) createBody.agentId = input.agentId.trim();
  if (input.agentRole) createBody.agentRole = input.agentRole;
  if (input.eventName?.trim()) createBody.eventName = input.eventName.trim();
  if (input.cron?.trim()) createBody.cron = input.cron.trim();
  if (input.intervalSeconds !== undefined) createBody.intervalSeconds = input.intervalSeconds;
  if (input.source?.trim()) createBody.source = input.source.trim();

  const created = await callTaskApi<{ task?: Record<string, unknown> }>(
    auth,
    `${apiBaseUrl}/api/tasks`,
    podRoot,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    },
    options.fetchImpl,
  );
  const task = created.task;
  if (!task || typeof task.id !== 'string' || !task.id.trim()) {
    throw new CliCommandError('task_create_invalid', 'Server did not return a created task identifier.', 1);
  }

  if (input.start === false) {
    return {
      webId: auth.webId,
      podRoot,
      baseIri: auth.baseIri,
      apiBaseUrl,
      started: false,
      task,
    };
  }

  const requestId = input.requestId?.trim() || `cli-${randomUUID()}`;
  const requestedAt = Math.trunc(nowImpl());
  const started = await callTaskApi<{ task?: Record<string, unknown>; run?: Record<string, unknown> }>(
    auth,
    `${apiBaseUrl}/api/tasks/run?id=${encodeURIComponent(task.id)}`,
    podRoot,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, requestedAt }),
    },
    options.fetchImpl,
  );
  return {
    webId: auth.webId,
    podRoot,
    baseIri: auth.baseIri,
    apiBaseUrl,
    started: true,
    task: started.task ?? task,
    ...(started.run ? { run: started.run } : {}),
    requestId,
  };
}

/** Read persisted execution evidence using the same human session and Pod selection as task run. */
export async function executeTaskModelReceiptCommand(
  runId: string, options: TaskRunClientOptions & { expectedModel?: string } = {},
): Promise<ModelReceiptResult> {
  if (!runId.trim() || runId !== runId.trim()) {
    throw new CliCommandError('invalid_argument', 'A Run resource ID is required.', 2);
  }
  const auth = await (options.requireAuthImpl ?? requireAuthContext)({});
  const podRoot = normalizePodBaseUrl(options.podUrl?.trim() || auth.podRoot);
  const data = await callTaskApi<{ run?: unknown }>(auth,
    `${resolveApiOrigin(auth, options.url)}/v1/runs/${encodeURIComponent(runId)}?committed=true`, podRoot,
    { method: 'GET', cache: 'no-store' }, options.fetchImpl);
  return readRunModelReceipt(data.run, { runId, webId: auth.webId, podIri: podRoot }, options.expectedModel);
}

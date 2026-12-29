import * as path from 'node:path';
import type { AgentActorTokenContext } from '../auth/AuthContext';
import { INVOCATION_TOKEN_PREFIX, type RunInvocation } from './RunRelay';
import { openSuperAgentControlAccess } from './SuperAgentControlAccess';

/**
 * SuperAgent control binding for native ACP (`agy acp`, `claude`, `dsh`) SuperAgent runs.
 *
 * It names this Run's relay and the private file holding that relay's token. The
 * short-lived `xpod_inv_v1.*` credential behind it stays in the host process.
 */
export interface SuperAgentControlBinding {
  readonly agentRole: 'superagent';
  readonly podUrl: string;
  /** Loopback relay that serves only this Run. */
  readonly gatewayUrl: string;
  /** Absolute path of the private file with the relay's token. Mounted read-only for this SuperAgent only. */
  readonly credentialFile: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly threadId?: string;
  /** Optional directory containing the trusted `xpod` CLI binary/shim to prepend on PATH. */
  readonly cliBinDir?: string;
  /** Published code and interpreter that `cliBinDir` needs. Mounted read-only for this SuperAgent only. */
  readonly cliReadOnlyPaths?: readonly string[];
}

export interface OpenSuperAgentControl {
  readonly binding: SuperAgentControlBinding;
  /** Ends the relay and removes its credential file. */
  close(): Promise<void>;
}

function normalizeHttpUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isLoopbackUrl(url: string): boolean {
  return [ '127.0.0.1', 'localhost', '[::1]' ].includes(new URL(url).hostname);
}

function isValidInvocationToken(token: unknown): token is string {
  return typeof token === 'string' && token.trim().startsWith(INVOCATION_TOKEN_PREFIX) && token.trim().length > INVOCATION_TOKEN_PREFIX.length;
}

/**
 * Canonical neutral SuperAgent CLI orchestration instructions shared across
 * Pi SuperAgent and native ACP SuperAgent (`acp:agy`, etc.).
 */
export function buildSuperAgentCliInstructions(options?: {
  podUrl?: string;
  includeSwarmControl?: boolean;
}): string {
  const lines = [
    'Xpod SuperAgent CLI Tools (all operations target standard Solid Pod URLs using $XPOD_POD_URL; the command already has this Run\'s credential):',
    ...(options?.podUrl ? [`- Authoritative Pod Root: ${options.podUrl}`] : []),
    '- Discover Pod schema & custom RDF tables: `xpod rdf sparql --schema [--scope <dir/>]`',
    '- Run read-only SPARQL queries: `xpod rdf sparql --scope <dir/> \'<SELECT/ASK query>\'`',
    '- Dispatch a worker task (managed work requires --work-key, reuse on retry, use a new key with --supersedes for rework): `xpod task dispatch --work-key <stable-key> --instruction \'...\' --target-agent <id> [--title \'...\'] [--owned-path <path>] [--depends-on <taskId>] [--supersedes <taskId>] [--swarm-role <builder|verifier|scout>] [--model-tier <deepseek|hydrogen|helium|neon|carbon|fast|balanced|strong>]`',
    '- Cancel a task run: `xpod task cancel <taskId> --reason \'...\' [--superseded-by <taskId>]`',
    '- Only the current controller may publish after an independent opinion on the exact current evidence: `xpod report submit --task <taskId> --verdict <approved|rejected|change_requested> --summary \'...\' --run <runId> --reviewer-run-id <reviewerRunId> --evidence <iri> [--finding \'...\'] [--next-action <action>]`. Repeat --evidence for each evidence ID.',
  ];
  if (options?.includeSwarmControl) {
    lines.push(
      '- In every Run, first claim control: `xpod superagent claim --json`. Without it other control commands answer STALE_SUPERVISOR.',
      '- After takeover, if recoveryPending is true, read `xpod superagent recovery --json`. Inspect children and unfinished actions, then use `xpod superagent resume --expected-generation <n> --snapshot-digest <digest> --json`. Read again on conflict. Never restart a Worker just because its controller changed.',
      '- To place a Worker on this device, dispatch with `--target-agent worker --runner <runner> --execution-device <deviceId> --model <model> --no-wait-for-completion`, then end this Run. The device runs one Task at a time, so waiting for the Worker blocks it. You are woken with a new Task when it finishes.',
      '- For a terminal Worker with evidence, authorize a separate reviewer via `xpod superagent grant-reviewer --run-id <runId> --reviewer-run-id <reviewerRunId>`. The reviewer uses reviewer-inspect and reviewer-opinion. Wait for the recorded opinion, even for a failed Worker. Recheck changed evidence.',
      '- Inspect active workers & controller fence: `xpod superagent status --json` / `xpod superagent workers --json`',
      '- Query or inspect a placed worker result: `xpod superagent worker-result --run-id <runId> --json` / `printf \'...\' | xpod superagent ask --run-id <runId> --message-id <id> --json`',
      '- Verification discipline: never trust Worker self-reports alone; require deterministic `code` gate Evidence or an independent `verifier` Worker before approving.',
    );
  }
  return lines.join('\n');
}

/**
 * Build allowlisted environment variables for a SuperAgent control surface.
 * Fails closed (returns `{}`) if the binding is not a `superagent` or lacks an
 * HTTP(S) `podUrl`, a loopback relay or an absolute credential file.
 *
 * Other processes of the same user can read a process environment, so it only
 * ever names the credential file. The name avoids "token" and "key", because
 * agents drop variables that look like credentials before they start a command.
 */
export function buildSuperAgentControlEnv(
  binding: SuperAgentControlBinding | undefined,
  currentPath?: string,
): Record<string, string> {
  if (!binding || binding.agentRole !== 'superagent') {
    return {};
  }
  const podUrl = normalizeHttpUrl(binding.podUrl);
  const gatewayUrl = normalizeHttpUrl(binding.gatewayUrl);
  if (!podUrl || !gatewayUrl || !isLoopbackUrl(gatewayUrl) || !path.isAbsolute(binding.credentialFile)) {
    return {};
  }

  const env: Record<string, string> = {
    XPOD_AGENT_ROLE: 'superagent',
    XPOD_POD_URL: podUrl,
    XPOD_GATEWAY_URL: gatewayUrl.replace(/\/+$/, ''),
    XPOD_AGENT_CREDENTIAL_FILE: binding.credentialFile,
    XPOD_RUN_ID: binding.runId,
  };
  if (binding.taskId?.trim()) {
    env.XPOD_TASK_ID = binding.taskId.trim();
  }
  if (binding.threadId?.trim()) {
    env.XPOD_THREAD_ID = binding.threadId.trim();
  }
  if (binding.cliBinDir?.trim() && path.isAbsolute(binding.cliBinDir.trim())) {
    const binDir = binding.cliBinDir.trim();
    const parts = (currentPath ?? '').split(path.delimiter).filter(Boolean);
    env.PATH = [binDir, ...parts.filter((entry) => entry !== binDir)].join(path.delimiter);
  }
  return env;
}

/**
 * Prepend the neutral SuperAgent control briefing on initial ACP turns
 * (skipped on continuation turns to avoid cluttering native ACP session history).
 */
export function formatAcpSuperAgentPrompt(
  prompt: string,
  binding: SuperAgentControlBinding | undefined,
  isContinuation: boolean,
): string {
  if (!binding || isContinuation) {
    return prompt;
  }
  const instructions = buildSuperAgentCliInstructions({
    podUrl: binding.podUrl,
    includeSwarmControl: true,
  });
  return `[Xpod SuperAgent Control Context]\n${instructions}\n\n[User Request]\n${prompt}`;
}

export interface AcpSuperAgentControlResolverOptions<TContext extends Record<string, unknown>> {
  loadTask: (taskId: string, context: TContext) => Promise<{ metadata?: Record<string, unknown> } | undefined>;
  issueInvocation: (context: TContext & {
    actor: AgentActorTokenContext;
  }) => Promise<RunInvocation | undefined>;
  /** Wins over the issuer's public address, which this host may not be able to reach itself. */
  gatewayUrl?: string;
  /** Resolved only for a confirmed SuperAgent Run, so a worker never gains the command. */
  resolveCli?(): { binDir: string; readOnlyPaths: readonly string[] } | undefined;
}

/**
 * Open control for native ACP SuperAgent runs (`acp:agy`, etc.). Worker and
 * unlinked runs resolve to `undefined`; a confirmed SuperAgent whose credential
 * cannot be issued fails its Run. The caller closes it when the Run ends.
 */
export function createAcpSuperAgentControlResolver<TContext extends Record<string, unknown>>(
  options: AcpSuperAgentControlResolverOptions<TContext>,
) {
  return async (input: {
    runId: string;
    taskId?: string;
    threadId: string;
    workspace: string;
    scope: { webId: string; podIri: string; deviceId: string };
    context: TContext;
    /** Private device storage for this scope. */
    storageDir: string;
    /** The owner's current grant, or nothing once it is revoked. */
    resolveContext(signal: AbortSignal): Promise<TContext | undefined>;
    signal: AbortSignal;
  }): Promise<OpenSuperAgentControl | undefined> => {
    if (input.signal.aborted || !input.taskId?.trim()) {
      return undefined;
    }
    const taskId = input.taskId.trim();
    let task: { metadata?: Record<string, unknown> } | undefined;
    try {
      task = await options.loadTask(taskId, input.context);
    } catch {
      return undefined;
    }
    if (input.signal.aborted || !task) {
      return undefined;
    }
    const meta = task.metadata ?? {};
    const rawAgentId = typeof meta.agentId === 'string' && meta.agentId.trim().length > 0
      ? meta.agentId.trim()
      : undefined;
    // The committed role decides. An Agent id is only a name, and a worker may carry any name.
    if (meta.agentRole !== 'superagent') {
      return undefined;
    }

    const actor: AgentActorTokenContext = {
      agentRole: 'superagent',
      agentId: rawAgentId ?? 'superagent',
      runId: input.runId,
      taskId,
      threadId: input.threadId,
    };
    const issue = (context: TContext) => options.issueInvocation({ ...context, actor });
    let invocation: RunInvocation | undefined;
    try {
      invocation = await issue(input.context);
    } catch (error) {
      // A confirmed SuperAgent must never continue as an ordinary worker.
      throw new Error('SuperAgent control could not be issued for this Run', { cause: error });
    }
    if (input.signal.aborted) {
      return undefined;
    }
    if (!isValidInvocationToken(invocation?.apiKey)) {
      throw new Error('SuperAgent control could not be issued for this Run');
    }

    const access = await openSuperAgentControlAccess({
      podUrl: input.scope.podIri, storageDir: input.storageDir, signal: input.signal,
      issue: async (signal) => {
        const context = await input.resolveContext(signal);
        const current = context && await issue(context);
        const gatewayUrl = normalizeHttpUrl(options.gatewayUrl) ?? normalizeHttpUrl(current?.baseUrl);
        return current && { apiKey: current.apiKey, baseUrl: gatewayUrl && new URL(gatewayUrl).origin };
      },
    });
    try {
      const cli = options.resolveCli?.();
      return {
        binding: {
          agentRole: 'superagent',
          podUrl: input.scope.podIri,
          gatewayUrl: access.gatewayUrl,
          credentialFile: access.credentialFile,
          runId: input.runId,
          taskId,
          threadId: input.threadId,
          ...(cli ? { cliBinDir: cli.binDir, cliReadOnlyPaths: cli.readOnlyPaths } : {}),
        },
        close: access.close,
      };
    } catch (error) {
      await access.close();
      throw error;
    }
  };
}

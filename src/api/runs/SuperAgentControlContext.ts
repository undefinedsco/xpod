import * as path from 'node:path';

/**
 * Runtime-neutral SuperAgent control binding injected into either Pi or native
 * ACP (`agy acp`, `claude`, `codex`) SuperAgent runs.
 *
 * Only accepts short-lived `xpod_inv_v1.*` invocation tokens scoped to the exact
 * Run/Pod; never forwards raw user Solid credentials or provider API keys.
 */
export interface SuperAgentControlBinding {
  readonly agentRole: 'superagent';
  readonly podUrl: string;
  readonly gatewayUrl?: string;
  readonly invocationToken: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly threadId?: string;
  /** Optional directory containing the trusted `xpod` CLI binary/shim to prepend on PATH. */
  readonly cliBinDir?: string;
}

const INVOCATION_TOKEN_PREFIX = 'xpod_inv_v1.';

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

export function isValidInvocationToken(token: unknown): token is string {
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
    'Xpod SuperAgent CLI Tools (all operations target standard Solid Pod URLs using $XPOD_POD_URL and $XPOD_INVOCATION_TOKEN):',
    ...(options?.podUrl ? [`- Authoritative Pod Root: ${options.podUrl}`] : []),
    '- Discover Pod schema & custom RDF tables: `xpod rdf sparql --schema [--scope <dir/>]`',
    '- Run read-only SPARQL queries: `xpod rdf sparql --scope <dir/> \'<SELECT/ASK query>\'`',
    '- Dispatch a worker task: `xpod task dispatch --instruction \'...\' --target-agent <id> [--title \'...\'] [--owned-path <path>] [--depends-on <taskId>] [--supersedes <taskId>]`',
    '- Cancel a task run: `xpod task cancel <taskId> --reason \'...\' [--superseded-by <taskId>]`',
    '- Submit a structured review report: `xpod report submit --task <taskId> --verdict <approved|rejected|change_requested> --summary \'...\' [--run <runId>] [--evidence <iri>] [--finding \'...\'] [--next-action <action>]`',
  ];
  if (options?.includeSwarmControl) {
    lines.push(
      '- Inspect active workers & controller fence: `xpod superagent status --json` / `xpod superagent workers --json`',
      '- Query or inspect a placed worker result: `xpod superagent worker-result --run-id <runId> --json` / `printf \'...\' | xpod superagent ask --run-id <runId> --message-id <id> --json`',
      '- Verification discipline: never trust Worker self-reports alone; require deterministic `code` gate Evidence or an independent `verifier` Worker before approving.',
    );
  }
  return lines.join('\n');
}

/**
 * Build allowlisted environment variables for a SuperAgent control surface.
 * Fails closed (returns `{}`) if the binding is not a `superagent` or lacks a
 * valid `xpod_inv_v1.*` token and HTTP(S) `podUrl`.
 */
export function buildSuperAgentControlEnv(
  binding: SuperAgentControlBinding | undefined,
  currentPath?: string,
): Record<string, string> {
  if (!binding || binding.agentRole !== 'superagent') {
    return {};
  }
  const podUrl = normalizeHttpUrl(binding.podUrl);
  if (!podUrl || !isValidInvocationToken(binding.invocationToken)) {
    return {};
  }

  const env: Record<string, string> = {
    XPOD_AGENT_ROLE: 'superagent',
    XPOD_POD_URL: podUrl,
    XPOD_INVOCATION_TOKEN: binding.invocationToken.trim(),
    XPOD_RUN_ID: binding.runId,
  };
  const gatewayUrl = normalizeHttpUrl(binding.gatewayUrl);
  if (gatewayUrl) {
    env.XPOD_GATEWAY_URL = gatewayUrl.replace(/\/+$/, '');
  }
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

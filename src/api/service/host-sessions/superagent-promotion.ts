import { createHash } from 'node:crypto';

export const SUPERAGENT_ENVELOPE_MAX_CHARS = 4_000;
export const SUPERAGENT_AGENTS_DOC_REL_PATH = 'agents/__secretary__/AGENTS.md';
export const SUPERAGENT_SYMPHONY_SKILL_REL_PATH = 'agents/__secretary__/skills/symphony/SKILL.md';
export const SUPERAGENT_XPOD_CLI_SKILL_REL_PATH = 'agents/__secretary__/skills/xpod-cli/SKILL.md';
export const SUPERAGENT_CAPTURE_SKILL_REL_PATH = 'agents/__secretary__/skills/capture/SKILL.md';
export const SUPERAGENT_WIKI_SKILL_REL_PATH = 'agents/__secretary__/skills/wiki/SKILL.md';

export interface PodAuthorityAlignmentEnvelopeInput {
  podUrl: string;
  webId: string;
  sessionKey: string;
  harnessId: string;
  nativeSessionId: string;
  deviceId: string;
  title?: string;
  cwd?: string;
  roadmapUrl?: string | null;
  agentsDocUrl?: string | null;
}

export interface PodAuthorityAlignmentEnvelope {
  prompt: string;
  authorityRoot: string;
  roadmapUrl?: string;
  agentsDocUrl: string;
  symphonySkillUrl: string;
  xpodCliSkillUrl: string;
  skillsChecksum: string;
}

export interface SuperAgentSkillsHashInput {
  authorityRoot: string;
  roadmapUrl?: string;
  agentsDocUrl: string;
  symphonySkillUrl: string;
  xpodCliSkillUrl: string;
  prompt: string;
}

export interface SuperAgentDemotionNoticeInput {
  podUrl: string;
  sessionKey: string;
  harnessId: string;
  nativeSessionId: string;
  deviceId: string;
}

function normalizePodRoot(rawPodUrl: string): string {
  const trimmed = rawPodUrl.trim();
  if (!trimmed) {
    throw new Error('podUrl is required to build a SuperAgent authority envelope');
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const ENCODED_SEPARATOR_RE = /%(?:2f|5c)/iu;
const MAX_URL_DECODE_PASSES = 2;

function hasUnsafePathSegments(pathText: string): boolean {
  return pathText.split('/').some((segment) => segment === '.' || segment === '..');
}

function extractRawPath(rawUrl: string): string | undefined {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return undefined;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  if (pathStart === -1) return '/';
  return afterScheme.slice(pathStart);
}

/**
 * Ensures a Pod document URL is strictly same-origin, carries no embedded
 * credentials, query/fragment, control chars, backslashes, or encoded path
 * traversal, and stays inside the owner's Pod root path.
 */
export function validateSameOriginPodUrl(
  rawUrl: string | null | undefined,
  podIri: string,
): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  if (CONTROL_CHAR_RE.test(rawUrl) || rawUrl.includes('\\')) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('?') || trimmed.includes('#')) return undefined;

  const rawPath = extractRawPath(trimmed);
  if (!rawPath || ENCODED_SEPARATOR_RE.test(rawPath)) return undefined;

  let current = rawPath;
  for (let pass = 0; pass <= MAX_URL_DECODE_PASSES; pass += 1) {
    if (CONTROL_CHAR_RE.test(current) || current.includes('\\') || hasUnsafePathSegments(current)) {
      return undefined;
    }
    if (pass > 0 && ENCODED_SEPARATOR_RE.test(current)) {
      return undefined;
    }
    if (pass === MAX_URL_DECODE_PASSES) break;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return undefined;
    }
    if (next === current) break;
    current = next;
  }

  let base: URL;
  let candidate: URL;
  try {
    base = new URL(normalizePodRoot(podIri));
    candidate = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return undefined;
  if (candidate.protocol !== base.protocol) return undefined;
  if (candidate.origin !== base.origin) return undefined;
  if (candidate.username || candidate.password) return undefined;
  if (candidate.search || candidate.hash) return undefined;
  if (!candidate.pathname.startsWith(base.pathname)) return undefined;
  if (!current.startsWith(base.pathname)) return undefined;
  return candidate.toString();
}

/**
 * Redacts credentials/tokens and bounds error text before writing back to Pod.
 */
export function redactShortError(raw: unknown): string {
  const message = raw instanceof Error ? raw.message : String(raw ?? 'alignment_failed');
  return message
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(Bearer|XpodNode)\s+\S+/giu, '$1 [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})/gu, '[REDACTED]')
    .replace(/([?&](?:token|password|secret|access_token|api_key|apikey)=)[^&\s"'<>]+/giu, '$1[REDACTED]')
    .replace(/[\r\n]+/gu, ' ')
    .trim()
    .slice(0, 320);
}

/**
 * Computes a deterministic short SHA-256 digest of the alignment envelope inputs.
 */
export function computeSuperAgentSkillsHash(input: SuperAgentSkillsHashInput): string {
  const checksumSource = [
    input.authorityRoot,
    input.roadmapUrl ?? '',
    input.agentsDocUrl,
    input.symphonySkillUrl,
    input.xpodCliSkillUrl,
    input.prompt,
  ].join('\n');
  return `sha256-${createHash('sha256').update(checksumSource).digest('hex').slice(0, 16)}`;
}

/**
 * Builds the canonical, runtime-adapted Pod Authority Alignment Envelope injected
 * into promoted host CLI SuperAgent sessions. Strictly bounded to <= 4,000 chars.
 * Uses only real `xpod` CLI commands (`auth`, `list`, `get`, `head`, `put`, `rdf sparql`, `task`).
 */
export function buildPodAuthorityAlignmentEnvelope(
  input: PodAuthorityAlignmentEnvelopeInput,
): PodAuthorityAlignmentEnvelope {
  const authorityRoot = normalizePodRoot(input.podUrl);
  const roadmapUrl = validateSameOriginPodUrl(input.roadmapUrl, authorityRoot);
  const hasExplicitAgentsDoc = typeof input.agentsDocUrl === 'string' && input.agentsDocUrl.trim().length > 0;
  const agentsDocUrl = hasExplicitAgentsDoc
    ? validateSameOriginPodUrl(input.agentsDocUrl, authorityRoot)
    : new URL(SUPERAGENT_AGENTS_DOC_REL_PATH, authorityRoot).toString();
  if (!agentsDocUrl) {
    throw new Error('Invalid agentsDocUrl: must be same-origin and inside the owner Pod');
  }
  const symphonySkillUrl = new URL(SUPERAGENT_SYMPHONY_SKILL_REL_PATH, authorityRoot).toString();
  const xpodCliSkillUrl = new URL(SUPERAGENT_XPOD_CLI_SKILL_REL_PATH, authorityRoot).toString();

  const controlPlaneLines = [
    roadmapUrl
      ? `- Roadmap: ${roadmapUrl}`
      : '- Roadmap: not pinned; discover active projects with `xpod list projects/`',
    `- Secretary Agents Guide: ${agentsDocUrl}`,
    `- Progressive Skills: ${symphonySkillUrl} | ${xpodCliSkillUrl}`,
  ];

  const confirmationLine = roadmapUrl
    ? `2. Whether \`xpod auth status --json\` succeeds and the current headline/status of ${roadmapUrl} (read with \`xpod get\`, check ETag with \`xpod head\`).`
    : '2. Whether `xpod auth status --json` succeeds and what projects exist via `xpod list projects/` (if reachable in this turn).';

  const headerLines = [
    '# SuperAgent Promotion — Pod Authority Alignment',
    '',
    'This host session has been promoted to a **SuperAgent** aligned with the user Pod as single source of truth.',
    '',
    '## Authoritative Binding',
    `- Pod Root: ${authorityRoot}`,
    `- WebID: ${input.webId}`,
    `- Session Key: ${input.sessionKey}`,
    `- Runtime: ${input.harnessId} (${input.nativeSessionId}) on device ${input.deviceId}`,
    ...(input.cwd ? [`- Workspace: ${input.cwd}`] : []),
    '',
    '## Authoritative Control Plane (Read via `xpod` CLI)',
    ...controlPlaneLines,
    '',
    '## Pod Tool Surface (Host CLI)',
    '- Verify identity: `xpod auth status --json`',
    '- Discover projects/files: `xpod list projects/`',
    '- Read resource: `xpod get <path>`',
    '- Read ETag before writes: `xpod head <path> --json`',
    '- Conditional write-back: `xpod put <path> --from <file> --if-match <etag>`',
    '- Structured RDF query: `xpod rdf sparql <query>`',
    '- Task operations: `xpod task ...`',
    '- Never assume private in-session tool names exist; operate on Pod via `xpod` CLI.',
    '',
    '## Symphony Operating Discipline',
    '1. Pre-flight alignment scan: read your Pod roadmap + open PRs/RCs/workers before modifying code or dispatching work.',
    '2. Zero private per-session ledgers: all durable status, blockers, and decisions go back into the Pod roadmap with ETag (`--if-match`).',
    '3. Single release lock: never interrupt or hijack an active staging/RC release run.',
    '4. Independent verification: require deterministic checks and an independent reviewer verdict before merging PRs.',
    '5. Cost discipline: never use top-tier flagship models (e.g. astra) for smoke tests or alignment pings; use the cheapest available model.',
    '6. Runtime safety: never disturb sibling remote-control or desktop-app sessions.',
    '',
    '## Memory (every conversation)',
    `- Before asking the user for background, look it up: read ${SUPERAGENT_WIKI_SKILL_REL_PATH}.`,
    `- Keep what the user would have to repeat otherwise: read ${SUPERAGENT_CAPTURE_SKILL_REL_PATH}, then write it as the wiki skill says.`,
    '',
    '## Required Confirmation',
    'Confirm promotion by briefly replying with:',
    '1. Your bound Pod Root and Session Key.',
    confirmationLine,
    '3. Confirmation that future work will align against Pod as the sole authority.',
  ];

  const prompt = headerLines.join('\n');
  if (prompt.length > SUPERAGENT_ENVELOPE_MAX_CHARS) {
    throw new Error(
      `Pod authority alignment envelope exceeds ${SUPERAGENT_ENVELOPE_MAX_CHARS} chars (got ${prompt.length})`,
    );
  }

  const skillsChecksum = computeSuperAgentSkillsHash({
    authorityRoot,
    roadmapUrl,
    agentsDocUrl,
    symphonySkillUrl,
    xpodCliSkillUrl,
    prompt,
  });

  return {
    prompt,
    authorityRoot,
    ...(roadmapUrl ? { roadmapUrl } : {}),
    agentsDocUrl,
    symphonySkillUrl,
    xpodCliSkillUrl,
    skillsChecksum,
  };
}

/**
 * Builds the concise notice sent to a local host session when its Pod binding
 * has been demoted from SuperAgent.
 */
export function buildDemotionNotice(input: SuperAgentDemotionNoticeInput): string {
  const authorityRoot = normalizePodRoot(input.podUrl);
  return [
    '# SuperAgent Demotion Notice',
    '',
    'This host session has been **demoted** from its SuperAgent role in the user Pod.',
    `- Pod Root: ${authorityRoot}`,
    `- Session Key: ${input.sessionKey}`,
    `- Runtime: ${input.harnessId} (${input.nativeSessionId}) on device ${input.deviceId}`,
    '',
    'Stop acting as the Pod control plane, do not dispatch or coordinate other workers, and do not modify shared roadmaps on your own initiative.',
    'Reply in one sentence acknowledging that you are no longer a SuperAgent.',
  ].join('\n');
}

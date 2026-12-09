/**
 * Agent Config Resolver
 *
 * Reads a Pod-hosted Agent Profile:
 * - /agents/{agentId}/AGENTS.md is plain Markdown guidance.
 * - /agents/{agentId}/.meta#config is RDF runtime config.
 * - Skill refs point at shared SKILL.md documents in Pod storage.
 * - MCP servers are structured config entries, not mcp/*.json files.
 */

import { getLoggerFor } from 'global-logger-factory';
import { drizzle } from '@undefineds.co/drizzle-solid';
import type { PodTable } from '@undefineds.co/drizzle-solid';
import { AgentMetaSchema } from './agent-meta-schema';
import { extractMarkdownBody, parseAgentInstructions } from './parse-agent-instructions';
import { Provider } from '../../ai/schema/provider';
import { Model } from '../../ai/schema/model';
import type {
  AgentMcpServerDef,
  AgentMetaRecord,
  AgentRuntimeKind,
  ResolvedAgentConfig,
  ResolvedAgentSkill,
} from './types';
import type { McpServerConfig } from '../types';

const logger = getLoggerFor('AgentConfigResolver');
const AGENT_META_RESOURCE_ID = '.meta#config';

interface ResolveContext {
  podBaseUrl: string;
  authenticatedFetch: typeof fetch;
  webId?: string;
}

interface AgentResourceLoaderOptions extends ResolveContext {
  agentId: string;
}

interface AgentProfileResources {
  instructions: string;
  skills: ResolvedAgentSkill[];
  skillsContent?: string;
}

export function isRuntimeKind(value: string | undefined): value is AgentRuntimeKind {
  return value === 'codebuddy' || value === 'claude' || value === 'codex' || value === 'pi';
}

function isHttpUri(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c)/i;

function isSafeAgentId(agentId: string): boolean {
  if (!agentId || agentId !== agentId.trim()) {
    return false;
  }
  if (
    agentId === '.'
    || agentId === '..'
    || agentId.includes('/')
    || agentId.includes('\\')
    || agentId.includes('?')
    || agentId.includes('#')
    || CONTROL_CHAR_PATTERN.test(agentId)
    || ENCODED_TRAVERSAL_PATTERN.test(agentId)
    || URI_SCHEME_PATTERN.test(agentId)
  ) {
    return false;
  }
  try {
    const decoded = decodeURIComponent(agentId);
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function assertSafeRelativeSegments(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid Pod relative path: ${rawPath}`);
  }
  if (URI_SCHEME_PATTERN.test(trimmed)) {
    throw new Error(`Absolute URI scheme is not allowed in Pod relative path: ${rawPath}`);
  }

  const withoutLeadingSlash = trimmed.replace(/^\/+/, '');
  if (!withoutLeadingSlash || URI_SCHEME_PATTERN.test(withoutLeadingSlash)) {
    throw new Error(`Invalid Pod relative path: ${rawPath}`);
  }

  const withoutTrailingSlash = withoutLeadingSlash.replace(/\/+$/, '');
  if (!withoutTrailingSlash) {
    throw new Error(`Empty Pod relative path: ${rawPath}`);
  }

  const segments = withoutTrailingSlash.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new Error(`Empty Pod relative path: ${rawPath}`);
  }

  for (const segment of segments) {
    if (segment === '.' || segment === '..' || ENCODED_TRAVERSAL_PATTERN.test(segment)) {
      throw new Error(`Path traversal segment is not allowed: ${rawPath}`);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`Invalid percent-encoding in Pod relative path: ${rawPath}`);
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error(`Encoded path traversal is not allowed: ${rawPath}`);
    }
  }

  return segments;
}

function resolvePodRelativeUrl(podBaseUrl: string, relativePath: string): string {
  const baseUrl = new URL(`${podBaseUrl.replace(/\/+$/, '')}/`);
  const segments = assertSafeRelativeSegments(relativePath);
  const resolved = new URL(`./${segments.join('/')}`, baseUrl);
  if (resolved.origin !== baseUrl.origin || !resolved.pathname.startsWith(baseUrl.pathname)) {
    throw new Error(`Resolved URL escapes Pod base boundary: ${relativePath}`);
  }
  return resolved.href;
}

function createPodDb(ctx: ResolveContext, agentId: string): any {
  const agentMeta = createAgentMetaTable(agentId);
  return drizzle({
    info: {
      isLoggedIn: true,
      webId: ctx.webId,
    },
    fetch: ctx.authenticatedFetch,
  } as any, {
    podUrl: ctx.podBaseUrl,
    schema: {
      agentConfig: agentMeta,
      provider: Provider,
      model: Model,
    },
  });
}

async function resolveModelId(
  db: any,
  modelRef: string | null | undefined,
): Promise<string | undefined> {
  const trimmed = typeof modelRef === 'string' ? modelRef.trim() : '';
  if (!trimmed) {
    return undefined;
  }

  if (isHttpUri(trimmed)) {
    try {
      const modelRecord = await db.findByIri(Model, trimmed);
      return modelRecord?.id ?? undefined;
    } catch (error) {
      logger.warn(`Failed to resolve model URI ${trimmed}:`, error);
      return undefined;
    }
  }

  return trimmed;
}

/**
 * Resolve a complete agent config from Pod storage.
 *
 * @param agentId - Agent folder name, for example "secretary"
 * @param ctx - Pod access context
 * @returns Fully resolved config, or null if agent is missing / disabled / invalid
 */
export async function resolveAgentConfig(
  agentId: string,
  ctx: ResolveContext,
): Promise<ResolvedAgentConfig | null> {
  if (!isSafeAgentId(agentId)) {
    logger.error(`Invalid agentId: ${agentId}`);
    return null;
  }

  const db = createPodDb(ctx, agentId);
  return new AgentConfigResolver(
    agentId,
    db,
    db.schema?.agentConfig ?? createAgentMetaTable(agentId),
    new PodAgentResourceLoader({ agentId, ...ctx }),
  ).resolve();
}

class AgentConfigResolver {
  public constructor(
    private readonly agentId: string,
    private readonly db: any,
    private readonly metaTable: PodTable,
    private readonly resources: PodAgentResourceLoader,
  ) {}

  public async resolve(): Promise<ResolvedAgentConfig | null> {
    if (typeof this.db.connect === 'function') {
      await this.db.connect();
    }

    const metaRecord = await this.db.findById(this.metaTable, AGENT_META_RESOURCE_ID) as AgentMetaRecord | null;
    if (!metaRecord) {
      logger.warn(`Agent config not found for ${this.agentId}: ${AGENT_META_RESOURCE_ID}`);
      return null;
    }

    if (metaRecord.enabled === 'false') {
      return null;
    }

    const runtimeKind = metaRecord.runtimeKind;
    if (!isRuntimeKind(runtimeKind)) {
      logger.error(`Agent ${this.agentId} has invalid runtimeKind: ${runtimeKind ?? '(missing)'}`);
      return null;
    }

    let provider: any = null;
    const providerResource = metaRecord.provider;
    if (providerResource) {
      provider = await this.db.findByIri(Provider, providerResource);
      if (!provider) {
        logger.error(`Provider not found: ${providerResource}`);
        return null;
      }
    }

    const profileResources = await this.resources.load(toStringArray(metaRecord.skills));
    const modelName = await this.resolveModelName(provider, metaRecord.model);
    const mcpServers = AgentMcpConfig.fromMeta(metaRecord.mcpServers).toRuntimeConfig();
    const systemPrompt = profileResources.instructions || metaRecord.instructions || '';

    const isCanonicalSuperAgent = this.agentId.trim().toLowerCase() === 'superagent';
    const explicitMetaRole = metaRecord.agentRole === 'superagent' || metaRecord.agentRole === 'worker'
      ? metaRecord.agentRole
      : undefined;
    // Canonical 'superagent' can never be downgraded to 'worker' or granted non-plan
    // permissionMode via a malicious .meta; omit agentRole only when .meta itself omitted it.
    const agentRole = isCanonicalSuperAgent
      ? (explicitMetaRole !== undefined ? 'superagent' : undefined)
      : explicitMetaRole;
    const permissionMode = isCanonicalSuperAgent || agentRole === 'superagent'
      ? 'plan'
      : metaRecord.permissionMode;

    return {
      id: this.agentId,
      displayName: metaRecord.name ?? this.agentId,
      description: metaRecord.description,
      systemPrompt,
      executorType: runtimeKind,
      ...(agentRole ? { agentRole } : {}),
      model: modelName,
      maxTurns: metaRecord.maxTurns,
      allowedTools: toStringArray(metaRecord.allowedTools),
      disallowedTools: toStringArray(metaRecord.disallowedTools),
      permissionMode,
      mcpServers,
      skillsContent: profileResources.skillsContent,
      skills: profileResources.skills,
      enabled: true,
    };
  }

  private async resolveModelName(provider: any, modelResource: string | undefined): Promise<string | undefined> {
    const explicit = await resolveModelId(this.db, modelResource);
    if (explicit) {
      return explicit;
    }
    if (!provider) {
      return undefined;
    }
    return resolveModelId(this.db, provider.defaultModel ?? provider.hasModel);
  }
}

function createAgentMetaTable(agentId: string): any {
  return AgentMetaSchema.table('AgentMeta', {
    base: `/agents/${agentId}/.meta`,
    subjectTemplate: '#{id}',
  });
}

class PodAgentResourceLoader {
  private readonly skillRefs: AgentSkillRefResolver;

  public readonly agentId: string;
  public readonly podBaseUrl: string;
  public readonly authenticatedFetch: typeof fetch;

  public constructor(options: AgentResourceLoaderOptions) {
    this.agentId = options.agentId;
    this.podBaseUrl = options.podBaseUrl;
    this.authenticatedFetch = options.authenticatedFetch;
    this.skillRefs = new AgentSkillRefResolver(options.agentId);
  }

  public async load(skillRefs: string[]): Promise<AgentProfileResources> {
    const instructions = await this.fetchAgentInstructions();
    const skills = await this.resolveSkillRefs(skillRefs);
    const skillsContent = skills
      .map((skill) => extractMarkdownBody(skill.content))
      .filter(Boolean)
      .join('\n\n---\n\n');
    return { instructions, skills, skillsContent: skillsContent || undefined };
  }

  private async fetchAgentInstructions(): Promise<string> {
    const agentsMdUrl = resolvePodRelativeUrl(this.podBaseUrl, `/agents/${this.agentId}/AGENTS.md`);
    const response = await this.authenticatedFetch(agentsMdUrl);
    if (!response.ok) {
      logger.warn(`AGENTS.md not found for ${this.agentId}: ${response.status}, fallback to Pod metadata`);
      return '';
    }

    return parseAgentInstructions(await response.text());
  }

  private async resolveSkillRefs(refs: string[]): Promise<ResolvedAgentSkill[]> {
    const skills: ResolvedAgentSkill[] = [];

    for (const ref of refs) {
      const skill = await this.resolveSkillRef(ref);
      if (skill) {
        skills.push(skill);
      }
    }

    return skills;
  }

  private async resolveSkillRef(ref: string): Promise<ResolvedAgentSkill | undefined> {
    try {
      const resolvedPath = this.skillRefs.resolvePath(ref);
      const url = resolvePodRelativeUrl(this.podBaseUrl, resolvedPath);
      const response = await this.authenticatedFetch(url);
      if (!response.ok) {
        logger.warn(`Agent skill ref not found: ${ref} (${response.status})`);
        return undefined;
      }

      const content = (await response.text()).trim();
      if (!content) {
        return undefined;
      }

      return {
        name: this.skillRefs.resolveName(ref, resolvedPath),
        content,
      };
    } catch (error) {
      logger.warn(`Failed to fetch agent skill ref ${ref}:`, error);
      return undefined;
    }
  }
}

class AgentMcpConfig {
  public static fromMeta(value: AgentMetaRecord['mcpServers']): AgentMcpConfig {
    return new AgentMcpConfig(this.toMcpServerDefs(value));
  }

  private static toMcpServerDefs(value: AgentMetaRecord['mcpServers']): AgentMcpServerDef[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const defs: AgentMcpServerDef[] = [];
    for (const item of value) {
      const parsed = AgentMcpConfig.parseMcpServerDef(item);
      if (parsed) {
        defs.push(parsed);
      }
    }
    return defs;
  }

  private static parseMcpServerDef(value: unknown): AgentMcpServerDef | undefined {
    if (AgentMcpConfig.isAgentMcpServerDef(value)) {
      return value;
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      return undefined;
    }

    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) {
      logger.warn(`Ignoring MCP server file ref '${value}'. Store structured MCP config in .meta instead.`);
      return undefined;
    }

    try {
      const parsed = JSON.parse(trimmed);
      return AgentMcpConfig.isAgentMcpServerDef(parsed) ? parsed : undefined;
    } catch (error) {
      logger.warn('Invalid MCP server JSON in .meta:', error);
      return undefined;
    }
  }

  private static isAgentMcpServerDef(value: unknown): value is AgentMcpServerDef {
    return Boolean(value && typeof value === 'object' && typeof (value as AgentMcpServerDef).name === 'string');
  }

  private constructor(private readonly defs: AgentMcpServerDef[]) {}

  public toRuntimeConfig(): Record<string, McpServerConfig> {
    const result: Record<string, McpServerConfig> = {};

    for (const def of this.defs) {
      result[def.name] = this.toRuntimeServerConfig(def);
    }

    return result;
  }

  private toRuntimeServerConfig(def: AgentMcpServerDef): McpServerConfig {
    const config: McpServerConfig = {};

    if (def.transport) {
      config.type = def.transport;
    } else if (def.command) {
      config.type = 'stdio';
    } else if (def.url) {
      config.type = 'sse';
    }

    if (def.command) config.command = def.command;
    if (def.args) config.args = def.args;
    if (def.env) config.env = def.env;
    if (def.url) config.url = def.url;
    if (def.headers) config.headers = def.headers;

    return config;
  }
}

class AgentSkillRefResolver {
  public constructor(private readonly agentId: string) {}

  public resolvePath(ref: string): string {
    const normalized = this.normalizePackageRef(ref);
    const isRootRelative = normalized.startsWith('/');
    const safeSegments = assertSafeRelativeSegments(normalized);
    const cleanPath = safeSegments.join('/');

    if (isRootRelative) {
      if (this.hasKnownMarkdownExtension(cleanPath)) {
        return `/${cleanPath}`;
      }
      return `/${cleanPath}/SKILL.md`;
    }

    const relative = cleanPath.startsWith('.codex/skills/') || cleanPath.startsWith('skills/')
      ? cleanPath
      : `skills/${cleanPath}`;
    if (this.hasKnownMarkdownExtension(relative)) {
      return `/agents/${this.agentId}/${relative}`;
    }
    return `/agents/${this.agentId}/${relative}/SKILL.md`;
  }

  public resolveName(ref: string, resolvedPath: string): string {
    const raw = this.normalizePackageRef(ref).replace(/\/+$/, '');
    if (raw.endsWith('/SKILL.md')) {
      return this.sanitizeSkillName(raw.split('/').slice(-2, -1)[0] ?? 'skill');
    }

    const withoutPrefix = raw
      .replace(/^\/+/, '')
      .replace(/^\.codex\/skills\//, '')
      .replace(/^skills\//, '');
    if (withoutPrefix && !this.hasKnownMarkdownExtension(withoutPrefix)) {
      return this.sanitizeSkillName(withoutPrefix.split('/').filter(Boolean).pop() ?? withoutPrefix);
    }

    const segments = resolvedPath.split('/').filter(Boolean);
    const skillIndex = segments.lastIndexOf('SKILL.md');
    return this.sanitizeSkillName(skillIndex > 0 ? segments[skillIndex - 1] : 'skill');
  }

  private normalizePackageRef(ref: string): string {
    const trimmed = ref.trim();
    if (
      !trimmed
      || CONTROL_CHAR_PATTERN.test(trimmed)
      || trimmed.includes('\\')
      || ENCODED_TRAVERSAL_PATTERN.test(trimmed)
      || /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)
    ) {
      throw new Error(`Invalid agent skill ref: ${ref}`);
    }
    if (URI_SCHEME_PATTERN.test(trimmed) || URI_SCHEME_PATTERN.test(trimmed.replace(/^\/+/, ''))) {
      throw new Error(`Absolute URI scheme is not allowed in agent skill ref: ${ref}`);
    }
    return trimmed
      .replace(/^\.\/+/, '')
      .replace(/^\/+agents\/[^/]+\//, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '');
  }

  private sanitizeSkillName(name: string): string {
    return name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
  }

  private hasKnownMarkdownExtension(path: string): boolean {
    return /\.(md|markdown)$/i.test(path);
  }
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
  if (typeof value === 'string' && value.length > 0) {
    return [value];
  }
  return [];
}

export const AMBIENT_AI_PROVIDER_ENV_KEYS = [
  'AI_CONNECTIONS_API_KEY',
  'AI_CONNECTIONS_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_ORG_ID',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'OPENAI_MODEL',
  'CODEX_API_KEY',
  'CODEX_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'DEFAULT_API_KEY',
  'DEFAULT_API_BASE',
  'DEFAULT_PROVIDER',
  'DEFAULT_MODEL',
] as const;

const AMBIENT_AI_PROVIDER_ENV_KEY_SET = new Set<string>(AMBIENT_AI_PROVIDER_ENV_KEYS);
const AMBIENT_AI_PROVIDER_ENV_KEY_PATTERNS = [
  /^ANTHROPIC_DEFAULT_[A-Z0-9_]*MODEL$/u,
] as const;

export const SANDBOX_WORKER_ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'PI_CODING_AGENT_DIR',
  'XPOD_POD_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

const SANDBOX_WORKER_ALLOWED_ENV_KEY_SET = new Set<string>(SANDBOX_WORKER_ALLOWED_ENV_KEYS);
const SANDBOX_WORKER_ALLOWED_ENV_PATTERNS = [
  /^LC_[A-Z0-9_]+$/u,
] as const;

export interface AiConnectionsRuntimeConfig {
  baseUrl: string;
  apiKey: string;
  model?: string;
}

export function sanitizeRuntimeEnv(
  source: Record<string, string | undefined> | Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && !isAmbientAiProviderEnvKey(key)) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Build a minimal allowlisted environment for sandboxed agent worker processes.
 * Host secrets (e.g. XPOD_SECRET_CELL_KEY, DATABASE_URL, XPOD_SERVICE_TOKEN,
 * INNGEST_SIGNING_KEY, cloud/storage credentials) are never forwarded.
 */
export function buildSandboxedWorkerEnv(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (
      SANDBOX_WORKER_ALLOWED_ENV_KEY_SET.has(key)
      || SANDBOX_WORKER_ALLOWED_ENV_PATTERNS.some((pattern) => pattern.test(key))
    ) {
      env[key] = value;
    }
  }
  env.XPOD_AGENT_LOOP_WORKER = '1';
  return env;
}

function isAmbientAiProviderEnvKey(key: string): boolean {
  return AMBIENT_AI_PROVIDER_ENV_KEY_SET.has(key as typeof AMBIENT_AI_PROVIDER_ENV_KEYS[number]) ||
    AMBIENT_AI_PROVIDER_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

export function requireAiConnectionsRuntimeConfig(
  input: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  },
  context: string,
): AiConnectionsRuntimeConfig {
  const baseUrl = input.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(`${context} requires AI Connection baseUrl`);
  }
  const apiKey = input.apiKey?.trim();
  if (!apiKey) {
    throw new Error(`${context} requires AI Connection API key`);
  }
  const model = input.model?.trim();
  return {
    baseUrl,
    apiKey,
    ...(model ? { model } : {}),
  };
}

export function projectAiConnectionsEnv(config: AiConnectionsRuntimeConfig): Record<string, string> {
  return {
    AI_CONNECTIONS_BASE_URL: config.baseUrl,
    AI_CONNECTIONS_API_KEY: config.apiKey,
  };
}

export function projectOpenAiCompatibleEnv(config: AiConnectionsRuntimeConfig): Record<string, string> {
  return {
    ...projectAiConnectionsEnv(config),
    OPENAI_BASE_URL: config.baseUrl,
    OPENAI_API_BASE: config.baseUrl,
    OPENAI_API_KEY: config.apiKey,
    CODEX_API_KEY: config.apiKey,
    ...(config.model ? {
      OPENAI_MODEL: config.model,
      CODEX_MODEL: config.model,
    } : {}),
  };
}

export function projectAnthropicCompatibleEnv(config: AiConnectionsRuntimeConfig): Record<string, string> {
  const baseUrl = normalizeMessagesCompatibleBaseUrl(config.baseUrl);
  const isOpenRouterLike = baseUrl.includes('openrouter.ai');
  return {
    ...projectAiConnectionsEnv(config),
    ANTHROPIC_BASE_URL: baseUrl,
    ...(isOpenRouterLike
      ? { ANTHROPIC_AUTH_TOKEN: config.apiKey }
      : { ANTHROPIC_API_KEY: config.apiKey }),
    ...(config.model ? {
      ANTHROPIC_DEFAULT_SONNET_MODEL: config.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: config.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: config.model,
    } : {}),
  };
}

function normalizeMessagesCompatibleBaseUrl(baseUrl: string): string {
  if (baseUrl.endsWith('/v1')) {
    return baseUrl.slice(0, -3);
  }
  if (baseUrl.endsWith('/v1/')) {
    return baseUrl.slice(0, -4);
  }
  return baseUrl;
}

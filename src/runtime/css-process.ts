import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractComponentParameterContext, normalizeComponentParameterKeys } from './component-parameter-keys';
import { rewriteConfigAssetPaths } from './config-asset-paths';
import { oidcTokenEndpoint } from './oidc-issuer';
import type { AuthMode } from '../authorization/AuthMode';
import { applyAuthModeEnv, isAuthModeEnvKey, resolveAuthModeInput } from '../authorization/AuthMode';
import { cssAuthModeConfigImports } from './css-auth-config';
import { normalizeDatabaseUrl, sqliteDatabaseFilePath } from './database-url';
import { internalServiceUrl } from './service-url';

const CSS_CONFIG_BASE = 'https://linkedsoftwaredependencies.org/bundles/npm/@solid/community-server/^8.0.0/config/';
const XPOD_CONFIG_BASE = 'https://linkedsoftwaredependencies.org/bundles/npm/@undefineds.co/xpod/^0.0.0/config/';
const CSS_COMPONENTS_CONTEXT = 'https://linkedsoftwaredependencies.org/bundles/npm/@solid/community-server/^8.0.0/components/context.jsonld';
const XPOD_COMPONENTS_CONTEXT = 'https://linkedsoftwaredependencies.org/bundles/npm/@undefineds.co/xpod/^0.0.0/components/context.jsonld';
const ASYNC_HANDLERS_CONTEXT = 'https://linkedsoftwaredependencies.org/bundles/npm/asynchronous-handlers/^1.0.0/components/context.jsonld';

/**
 * Build the environment for the CSS child process.
 *
 * `oidcIssuer` is an xpod shorthand value, not a CSS CLI argument.
 * The legacy CSS child process path injects it through a generated
 * Components.js config instead of CSS_* env aliases.
 */
export function buildCssChildEnv(
  baseUrl: string,
  cssPort: number,
  oidcIssuer?: string,
  authModeInput?: AuthMode | string,
  baseEnv: Record<string, string | undefined> = process.env,
  gatewayAdminProxyAuthSecret?: string,
  mode?: 'local' | 'cloud',
  apiTarget?: { apiPort?: number; apiSocketPath?: string },
): Record<string, string> {
  const authMode = resolveAuthModeInput(authModeInput, baseEnv);
  const env: Record<string, string> = {
    ...baseEnv,
    CSS_PORT: cssPort.toString(),
    CSS_BASE_URL: baseUrl,
    ...(apiTarget?.apiPort !== undefined ? { API_PORT: apiTarget.apiPort.toString() } : {}),
    ...(apiTarget?.apiSocketPath ? { API_SOCKET_PATH: apiTarget.apiSocketPath } : {}),
    ...((gatewayAdminProxyAuthSecret ?? baseEnv.XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET)
      ? { XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET: gatewayAdminProxyAuthSecret ?? baseEnv.XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET }
      : {}),
  } as Record<string, string>;
  // CSS_* variables are translated to Community Solid Server CLI arguments.
  // The loopback service URL is derived from CSS_PORT by Xpod components and
  // must never leak into CSS as an unsupported --internalUrl argument.
  delete env.CSS_INTERNAL_URL;
  applyAuthModeEnv(env, authMode);

  for (const key of Object.keys(env)) {
    if (key === 'oidcIssuer' || (isExternalOidcPollutionKey(key) && !isAuthModeEnvKey(key))) {
      delete env[key];
    }
  }

  normalizeDatabaseEnv(env);
  normalizeRootFilePathEnv(env, mode);

  return env;
}

function isExternalOidcPollutionKey(key: string): boolean {
  const normalized = key.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return normalized.includes('OIDCISSUER') ||
    normalized.includes('IDPURL') ||
    normalized.includes('IDPJWKSURL') ||
    normalized.includes('IDENTITYPROVIDERURL') ||
    normalized.includes('IDENTITYPROVIDERJWKSURL');
}

function normalizeDatabaseEnv(env: Record<string, string | undefined>): void {
  const identityInput = nonEmptyEnvValue(env.CSS_IDENTITY_DB_URL) ?? nonEmptyEnvValue(env.DATABASE_URL);
  if (identityInput === undefined) {
    delete env.CSS_IDENTITY_DB_URL;
    delete env.DATABASE_URL;
  } else {
    const identityUrl = normalizeDatabaseUrl(identityInput);
    env.CSS_IDENTITY_DB_URL = identityUrl;
    env.DATABASE_URL = identityUrl;
  }

  const usageInput = nonEmptyEnvValue(env.CSS_USAGE_DB_URL);
  if (usageInput === undefined) {
    delete env.CSS_USAGE_DB_URL;
  } else {
    env.CSS_USAGE_DB_URL = normalizeDatabaseUrl(usageInput);
  }
}

function normalizeRootFilePathEnv(env: Record<string, string | undefined>, mode?: 'local' | 'cloud'): void {
  const explicitRoot = nonEmptyEnvValue(env.CSS_ROOT_FILE_PATH);
  if (explicitRoot !== undefined) {
    env.CSS_ROOT_FILE_PATH = path.resolve(explicitRoot.trim());
    return;
  }
  if (mode === 'cloud') {
    delete env.CSS_ROOT_FILE_PATH;
    return;
  }
  const databaseRoot = durableRootFromSqliteUrl(env.CSS_IDENTITY_DB_URL)
    ?? durableRootFromSqliteUrl(env.DATABASE_URL)
    ?? durableRootFromSqliteUrl(env.CSS_SPARQL_ENDPOINT)
    ?? durableRootFromSqliteUrl(env.SPARQL_ENDPOINT);
  if (databaseRoot) {
    env.CSS_ROOT_FILE_PATH = databaseRoot;
  } else {
    delete env.CSS_ROOT_FILE_PATH;
  }
}

function durableRootFromSqliteUrl(value: string | undefined): string | undefined {
  const databasePath = value ? sqliteDatabaseFilePath(value) : undefined;
  return databasePath ? path.dirname(databasePath) : undefined;
}

function nonEmptyEnvValue(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

function toImportSpecifier(fromFilePath: string, toFilePath: string): string {
  if (pathNeedsEscapedFileUrl(fromFilePath) || pathNeedsEscapedFileUrl(toFilePath)) {
    return pathToFileURL(toFilePath).href;
  }

  const fromDirectory = path.dirname(fromFilePath);
  const relativePath = path.relative(fromDirectory, toFilePath).replace(/\\/g, '/');
  if (relativePath.startsWith('./') || relativePath.startsWith('../')) {
    return relativePath;
  }
  return `./${relativePath}`;
}

function pathNeedsEscapedFileUrl(filePath: string): boolean {
  return /\s/.test(filePath);
}

export function createCssChildRuntimeConfig(options: {
  configPath: string
  runtimeRoot: string
  authMode?: AuthMode | string
  externalOidcIssuer?: string
  baseEnv?: Record<string, string | undefined>
}): { configPath: string; cwd?: string } {
  fs.mkdirSync(options.runtimeRoot, { recursive: true });
  const runtimeConfigPath = path.join(options.runtimeRoot, 'css-child-runtime.config.json');
  const configImportPath = rewriteConfigForFileUrlImportsIfNeeded(
    path.resolve(options.configPath),
    path.join(options.runtimeRoot, 'config'),
    Boolean(options.externalOidcIssuer),
  );
  const authMode = resolveAuthModeInput(options.authMode, options.baseEnv);

  fs.writeFileSync(runtimeConfigPath, JSON.stringify({
    '@context': [
      CSS_COMPONENTS_CONTEXT,
      XPOD_COMPONENTS_CONTEXT,
      ASYNC_HANDLERS_CONTEXT,
    ],
    import: [
      toImportSpecifier(runtimeConfigPath, configImportPath),
      ...cssAuthModeConfigImports(authMode),
    ],
    '@graph': [],
  }, null, 2), 'utf-8');

  if (options.externalOidcIssuer) {
    // CSS only reads package settings when the child cwd contains package.json.
    fs.writeFileSync(path.join(options.runtimeRoot, 'package.json'), JSON.stringify({
      private: true,
      name: 'xpod-css-runtime',
    }, null, 2), 'utf-8');
    fs.writeFileSync(path.join(options.runtimeRoot, '.community-solid-server.config.json'), JSON.stringify({
      oidcIssuer: options.externalOidcIssuer,
    }, null, 2), 'utf-8');
  }

  return {
    configPath: runtimeConfigPath,
    cwd: options.externalOidcIssuer ? options.runtimeRoot : undefined,
  };
}

function rewriteConfigForFileUrlImportsIfNeeded(
  configPath: string,
  outputDir: string,
  forceCopy = false,
  rewritten = new Map<string, string>(),
): string {
  const componentContext = readPackageComponentContext(configPath);
  if (!forceCopy && !pathNeedsEscapedFileUrl(configPath) && !componentContext) {
    return configPath;
  }

  const existing = rewritten.get(configPath);
  if (existing) {
    return existing;
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, path.basename(configPath));
  rewritten.set(configPath, outputPath);

  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
  preserveConfigBase(parsed, configPath);
  normalizeComponentParameterKeys(parsed, componentContext);
  rewriteConfigAssetPaths(parsed, configPath, resolveConfigAssetPath);
  parsed.import = rewriteConfigImports(configPath, parsed.import, outputDir, rewritten);
  fs.writeFileSync(outputPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf-8');

  return outputPath;
}

function readPackageComponentContext(configPath: string): ReturnType<typeof extractComponentParameterContext> {
  const contextPath = path.join(resolveConfigAssetBase(configPath), 'dist', 'components', 'context.jsonld');
  try {
    return extractComponentParameterContext(JSON.parse(fs.readFileSync(contextPath, 'utf-8')));
  } catch {
    return undefined;
  }
}

function resolveConfigAssetPath(sourceConfigPath: string, assetPath: string): string {
  return path.resolve(resolveConfigAssetBase(sourceConfigPath), assetPath);
}

function resolveConfigAssetBase(sourceConfigPath: string): string {
  const normalized = sourceConfigPath.replace(/\\/g, '/');
  const configMarker = '/config/';
  const markerIndex = normalized.lastIndexOf(configMarker);
  if (markerIndex >= 0) {
    return normalized.slice(0, markerIndex);
  }
  return path.dirname(sourceConfigPath);
}

function preserveConfigBase(parsed: Record<string, unknown>, configPath: string): void {
  const context = parsed['@context'];
  const contexts = Array.isArray(context)
    ? [...context]
    : context === undefined
      ? []
      : [context];
  const withoutExistingBase = contexts.filter((entry) => (
    !entry || typeof entry !== 'object' || !('@base' in entry)
  ));
  withoutExistingBase.push({ '@base': resolveConfigBase(configPath) });
  parsed['@context'] = withoutExistingBase;
  delete parsed['@base'];
}

function resolveConfigBase(configPath: string): string {
  const normalized = configPath.replace(/\\/g, '/');
  if (normalized.includes('/node_modules/@solid/community-server/config/')) {
    return CSS_CONFIG_BASE;
  }
  if (normalized.includes('/node_modules/@undefineds.co/xpod/config/')) {
    return XPOD_CONFIG_BASE;
  }
  return pathToFileURL(path.dirname(configPath) + path.sep).href;
}

function rewriteConfigImports(
  sourceConfigPath: string,
  imports: unknown,
  outputDir: string,
  rewritten: Map<string, string>,
): unknown {
  if (typeof imports === 'string') {
    return rewriteConfigImport(sourceConfigPath, imports, outputDir, rewritten);
  }

  if (Array.isArray(imports)) {
    return imports.map((value) => typeof value === 'string'
      ? rewriteConfigImport(sourceConfigPath, value, outputDir, rewritten)
      : value);
  }

  return imports;
}

function rewriteConfigImport(
  sourceConfigPath: string,
  importValue: string,
  outputDir: string,
  rewritten: Map<string, string>,
): string {
  if (!importValue.startsWith('./') && !importValue.startsWith('../')) {
    return importValue;
  }

  const targetPath = path.resolve(path.dirname(sourceConfigPath), importValue);
  const rewrittenTargetPath = rewriteConfigForFileUrlImportsIfNeeded(targetPath, outputDir, true, rewritten);
  return pathToFileURL(rewrittenTargetPath).href;
}

export function buildCssArgs(options: {
  cssBinary: string
  configPath: string
  cssModuleRoot: string
  cssPort: number
  baseUrl: string
  externalOidcIssuer?: string
  seedConfig?: string
}): string[] {
  if (options.seedConfig) {
    let stats: fs.Stats;
    try {
      stats = fs.statSync(options.seedConfig);
    } catch (error: unknown) {
      const code = error && typeof error === 'object' && 'code' in error
        ? (error as { code?: string }).code
        : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Seed config file not found: ${options.seedConfig}`);
      }
      throw new Error(`Unable to read seed config file: ${options.seedConfig}`);
    }
    if (!stats.isFile()) {
      throw new Error(`Seed config path is not a file: ${options.seedConfig}`);
    }
  }

  return [
    options.cssBinary,
    '-c', options.configPath,
    '-m', options.cssModuleRoot,
    '-p', options.cssPort.toString(),
    '-b', options.baseUrl,
    ...(options.seedConfig ? ['--seedConfig', options.seedConfig] : []),
  ];
}

export function buildApiChildEnv(options: {
  apiPort: number
  mainPort: number
  cssPort: number
  ingressPort?: number
  baseUrl: string
  rdfIndexPath?: string
  authMode?: AuthMode | string
  externalOidcIssuer?: string
  gatewayAdminProxyAuthSecret?: string
  /** Address the Gateway bound; the API sidecar reaches the Gateway through it. */
  gatewayHost?: string
  baseEnv?: Record<string, string | undefined>
}): Record<string, string> {
  const authMode = resolveAuthModeInput(options.authMode, options.baseEnv);
  const baseUrl = new URL(options.baseUrl).toString();
  const env = {
    ...(options.baseEnv ?? process.env),
    ...(options.externalOidcIssuer ? { oidcIssuer: options.externalOidcIssuer } : {}),
    API_PORT: options.apiPort.toString(),
    XPOD_MAIN_PORT: options.mainPort.toString(),
    ...(options.ingressPort !== undefined ? { XPOD_GATEWAY_INGRESS_PORT: options.ingressPort.toString() } : {}),
    CSS_PORT: options.cssPort.toString(),
    // Internal derived value (not user config): where the API reaches the Gateway.
    ...(options.gatewayHost ? { XPOD_INTERNAL_GATEWAY_HOST: options.gatewayHost } : {}),
    CSS_BASE_URL: baseUrl,
    ...(options.gatewayAdminProxyAuthSecret ? { XPOD_GATEWAY_ADMIN_PROXY_AUTH_SECRET: options.gatewayAdminProxyAuthSecret } : {}),
    ...(options.rdfIndexPath ? { CSS_RDF_INDEX_PATH: options.rdfIndexPath } : {}),
    // Exchange credentials at the issuer that created them. In Local+Cloud
    // mode that is the external IdP; standalone mode keeps the local CSS IdP.
    CSS_TOKEN_ENDPOINT: options.externalOidcIssuer
      ? oidcTokenEndpoint(options.externalOidcIssuer)
      : `${internalServiceUrl(options.cssPort)}/.oidc/token`,
  } as Record<string, string>;

  applyAuthModeEnv(env, authMode);
  normalizeDatabaseEnv(env);
  return env;
}

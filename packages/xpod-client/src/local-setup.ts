import * as path from 'node:path';

export const DEFAULT_LOCAL_SETUP_PROVIDER_ID = 'local';
export const DEFAULT_LOCAL_SETUP_FILE_NAME = '.xpod-cloud-registration.json';

export function resolveLocalSetupProviderId(value: string | undefined): string {
  return value?.trim() || DEFAULT_LOCAL_SETUP_PROVIDER_ID;
}

export function resolveLocalSetupPath(
  value: string | undefined,
  rootDir = process.env.CSS_ROOT_FILE_PATH || './data',
): string {
  return path.resolve(value?.trim() || path.join(rootDir, DEFAULT_LOCAL_SETUP_FILE_NAME));
}

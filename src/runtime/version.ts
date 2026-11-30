import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from './package-root';

/**
 * The product version this build reports as its client identity.
 *
 * One reader for the whole server: the Pi runtime's `user-agent` and the Gateway's
 * declared-offering identity must agree, or "truthful client identity" would mean
 * two different things depending on which layer sent the request.
 */
export const XPOD_VERSION: string = (
  JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version?: string }
).version ?? '0.0.0';

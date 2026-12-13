import { realpathSync } from 'node:fs';
import path from 'node:path';
import { sqliteDatabaseFilePath } from './database-url';

/** Derive a private runtime path from installation state, outside the Solid file tree. */
export function installationStorageRoot(
  databaseUrl: string, servedRoot: string, purpose: 'pi-runs' | 'ai-connections',
): string | undefined {
  const database = sqliteDatabaseFilePath(databaseUrl);
  if (!database) return undefined;
  try {
    const storage = path.join(realpathSync(path.dirname(database)), `${path.basename(database)}.${purpose}`);
    const relative = path.relative(realpathSync(servedRoot), storage);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return storage;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return undefined;
}

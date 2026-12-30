import path from 'node:path';
import { PrivateDeviceFileLimit } from './WorkCopyErrors';
import { readPrivateDeviceFile, writePrivateDeviceFile } from './PrivateDeviceFile';

/**
 * Device-owner registry of repositories that tasks may get managed work copies of.
 *
 * It is an independent private file rather than a field of native-acp-review.json:
 * the review is scoped per Pod account and executor and is closed-shaped, while a
 * repository registration belongs to the device and is independent of any harness.
 * The shape (schemaVersion, deviceId, one list) mirrors the review so the list can
 * later move into it as a top-level `repositories` field without reinterpretation.
 */
export const WORK_COPY_REPOSITORIES_FILENAME = 'work-copy-repositories.json';

export const DEFAULT_RETENTION_DAYS = 7;

export interface RegisteredRepository {
  /** The repository resource IRI a task refers to. */
  resource: string;
  /** Local source directory; read only, never exposed to tasks. */
  sourceDirectory: string;
  /** Run in the injected executor inside the copy. An argv array, never a shell line. */
  prepareCommand?: string[];
  maxCopies: number;
  maxDiskBytes: number;
  retentionDays: number;
}

export interface WorkCopyRepositoryDocument {
  schemaVersion: 1;
  deviceId: string;
  repositories: Array<Omit<RegisteredRepository, 'retentionDays'> & { retentionDays?: number }>;
}

export class WorkCopyRepositoryRegistry {
  private constructor(private readonly repositories: Map<string, RegisteredRepository>) {}

  static parse(raw: Buffer | string, deviceId: string): WorkCopyRepositoryRegistry {
    const document = record(JSON.parse(raw.toString()));
    closed(document, [ 'schemaVersion', 'deviceId', 'repositories' ]);
    if (document.schemaVersion !== 1 || document.deviceId !== deviceId) throw new Error('Invalid work copy repository registry');
    const repositories = new Map<string, RegisteredRepository>();
    for (const entry of list(document.repositories)) {
      const row = record(entry);
      closed(row, [ 'resource', 'sourceDirectory', 'prepareCommand', 'maxCopies', 'maxDiskBytes', 'retentionDays' ]);
      const resource = resourceIri(row.resource);
      if (repositories.has(resource)) throw new Error('Duplicate work copy repository registration');
      repositories.set(resource, {
        resource,
        sourceDirectory: absolute(row.sourceDirectory),
        ...(row.prepareCommand !== undefined && { prepareCommand: argv(row.prepareCommand) }),
        maxCopies: integer(row.maxCopies, 1, 100),
        maxDiskBytes: integer(row.maxDiskBytes, 1, Number.MAX_SAFE_INTEGER),
        retentionDays: row.retentionDays === undefined ? DEFAULT_RETENTION_DAYS : integer(row.retentionDays, 1, 365),
      });
    }
    return new WorkCopyRepositoryRegistry(repositories);
  }

  static async load(storageRoot: string, deviceId: string): Promise<WorkCopyRepositoryRegistry> {
    const raw = await readPrivateDeviceFile(storageRoot, WORK_COPY_REPOSITORIES_FILENAME, PrivateDeviceFileLimit);
    return raw ? WorkCopyRepositoryRegistry.parse(raw, deviceId) : new WorkCopyRepositoryRegistry(new Map());
  }

  static async write(storageRoot: string, document: WorkCopyRepositoryDocument): Promise<void> {
    const raw = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    if (raw.length > PrivateDeviceFileLimit) throw new Error('Work copy repository registry is too large');
    WorkCopyRepositoryRegistry.parse(raw, document.deviceId);
    await writePrivateDeviceFile(path.join(storageRoot, WORK_COPY_REPOSITORIES_FILENAME), raw);
  }

  get(resource: string): RegisteredRepository | undefined {
    return this.repositories.get(resource);
  }
}

function resourceIri(value: unknown): string {
  const raw = text(value);
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid work copy repository resource'); }
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.hash || url.href !== raw) {
    throw new Error('Invalid work copy repository resource');
  }
  return raw;
}

function argv(value: unknown): string[] {
  const items = list(value);
  if (items.length === 0 || items.length > 64) throw new Error('Invalid work copy prepare command');
  return items.map(text);
}

function absolute(value: unknown): string {
  const result = text(value);
  if (!path.isAbsolute(result) || path.normalize(result) !== result) throw new Error('Expected an absolute work copy source path');
  return result;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('Invalid work copy repository limit');
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Invalid work copy registry text');
  }
  return value;
}

function closed(row: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(row).some(key => !fields.includes(key))) throw new Error('Invalid work copy registry: unknown field');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid work copy registry object');
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid work copy registry list');
  return value;
}

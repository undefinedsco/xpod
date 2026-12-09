import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, vi } from 'vitest';

export function usePodSparqlTestTemp(): void {
  let root: string;
  const previous = process.env.TMPDIR;
  beforeAll(async () => {
    const base = path.resolve('.test-data/pod-sparql');
    await mkdir(base, { recursive: true });
    root = await mkdtemp(path.join(base, 'suite-'));
    vi.stubEnv('TMPDIR', root);
  });
  afterAll(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    if (root) await rm(root, { recursive: true, force: true });
  });
}

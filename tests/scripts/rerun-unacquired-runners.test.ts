import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const workflows = path.resolve(import.meta.dir, '../../.github/workflows');
const names = new Set(readdirSync(workflows).filter(file => file.endsWith('.yml'))
  .map(file => parse(readFileSync(path.join(workflows, file), 'utf8'))?.name));

describe('rerun of jobs GitHub could not schedule', () => {
  const watched: string[] = parse(readFileSync(path.join(workflows, 'rerun-unacquired-runners.yml'), 'utf8')).on.workflow_run.workflows;

  it('watches only workflows that exist', () => {
    for (const name of watched) expect(names.has(name)).toBe(true);
  });

  it('watches the module release, whose macOS arm64 installs lose runners under capacity limits', () => {
    expect(watched).toContain('Module release');
  });
});

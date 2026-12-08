import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { nativePostgres } from '../../scripts/accept-service-image-modes';

const root = path.resolve(import.meta.dir, '../..');
const image = 'ccr.example/undefineds/xpod-rdf-postgres@sha256:' + 'a'.repeat(64);

describe('three-mode Cloud on native PostgreSQL', () => {
  it('runs the canonical postgres service on the native image with its extensions installed at init', () => {
    const canonical = parse(readFileSync(path.join(root, 'docker-compose.acceptance.yml'), 'utf8'));
    nativePostgres(canonical, image);
    const postgres = canonical.services.postgres;
    expect(postgres.image).toBe(image);
    expect(postgres.configs).toEqual([{ source: 'xpod-native-extensions', target: '/docker-entrypoint-initdb.d/10-xpod-native.sql', mode: 0o444 }]);
    expect(canonical.configs['xpod-native-extensions'].content).toContain('CREATE EXTENSION IF NOT EXISTS xpod_rdf;');
    // Over TCP, so the first-start init server (Unix socket only) never reads as healthy.
    expect(postgres.healthcheck.test).toEqual(['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U xpod -d xpod']);
    expect(postgres.environment.POSTGRES_DB).toBe('xpod');
  });

  it('pulls the native image with the RC credential before the matrix runs on it', () => {
    const job = parse(readFileSync(path.join(root, '.github/workflows/candidate.yml'), 'utf8')).jobs.runtime_mode_matrix;
    const names = job.steps.map((step: { name?: string; run?: string }) => step.name ?? step.run);
    const pull = job.steps.find((step: { uses?: string }) => step.uses === './.github/actions/native-pg-pull');
    expect(pull.with.image).toBe('${{ env.NATIVE_PG_IMAGE }}');
    const verify = job.steps.find((step: { name?: string }) => step.name === 'Verify all modes against the same immutable image');
    expect(verify.env.XPOD_MATRIX_PG_IMAGE).toBe('${{ env.NATIVE_PG_IMAGE }}');
    expect(names.indexOf(pull.name) < names.indexOf(verify.name)).toBe(true);
    const action = readFileSync(path.join(root, '.github/actions/native-pg-pull/action.yml'), 'utf8');
    expect(action).toContain('scripts/select-pg-registry-authority.ts');
    expect(action).toContain("trap 'rm -rf \"$dir\"' EXIT");
  });
});

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('scripts/install-xpod.sh', () => {
  const script = path.resolve('scripts/install-xpod.sh');

  it('supports --dry-run and validates XPOD_EXPECTED_SHA256 format without writing to disk', () => {
    const sha = 'b'.repeat(64);
    const result = spawnSync('sh', [script, '--dry-run'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        XPOD_INSTALL_DIR: '/tmp/xpod-dry-run-bin',
        XPOD_EXPECTED_SHA256: sha,
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('dry-run: os=');
    expect(result.stdout).toContain('dry-run: install_path=/tmp/xpod-dry-run-bin/xpod');
    expect(result.stdout).toContain(`dry-run: expected_sha256=${sha}`);

    const badSha = spawnSync('sh', [script, '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, XPOD_EXPECTED_SHA256: 'BAD' },
    });
    expect(badSha.status).not.toBe(0);
    expect(badSha.stderr).toContain('XPOD_EXPECTED_SHA256');
  });
});

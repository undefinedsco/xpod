import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  claudeAcpDescriptor,
  claudeAcpExecutableEnvironment,
  probeClaudeAcpCapability,
  type ReviewedClaudeAcpBundle,
} from '../../../src/api/runs/ClaudeAcpCapability';
import type {
  AgentExecutableDescriptor,
  AgentProcessLaunchResult,
  AgentProcessPolicy,
} from '../../../src/api/runs/AgentProcessSupervisor';

// Synthetic files only: this proves the reviewed-inventory contract, not a real
// Claude or ACP installation.
const fixtures = path.join(process.cwd(), '.test-data/claude-acp-capability');
fs.mkdirSync(fixtures, { recursive: true });
const TEST_DATA_ROOT = fs.mkdtempSync(path.join(fixtures, 'probe-'));

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function executable(filePath: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return filePath;
}

/** Writes an adapter and a separately installed CLI in disjoint directories. */
function installedFixture(name: string): {
  readonly adapter: string;
  readonly cli: string;
  readonly bundle: ReviewedClaudeAcpBundle;
} {
  const root = path.join(TEST_DATA_ROOT, name);
  const adapter = executable(path.join(root, 'adapter', 'claude-agent-acp'));
  const cli = executable(path.join(root, 'user-cli', 'claude'));
  return {
    adapter,
    cli,
    bundle: {
      adapter: { executable: adapter, sha256: sha256(adapter) },
      cli: { executable: cli, sha256: sha256(cli) },
      version: '2.1.331 (Claude Code)',
      cliSource: 'installed',
    },
  };
}

function legacyBundle(name: string): { readonly adapter: string; readonly bundle: ReviewedClaudeAcpBundle } {
  const root = path.join(TEST_DATA_ROOT, name);
  const adapter = executable(path.join(root, 'claude-agent-acp'));
  const cli = executable(path.join(root, 'claude'));
  return {
    adapter,
    bundle: {
      adapter: { executable: adapter, sha256: sha256(adapter) },
      cli: { executable: cli, sha256: sha256(cli) },
      version: '2.1.331 (Claude Code)',
    },
  };
}

function policyFor(descriptor: AgentExecutableDescriptor): Omit<AgentProcessPolicy, 'descriptor'> {
  const root = path.join(TEST_DATA_ROOT, 'policy');
  const workdir = path.join(root, 'workspace');
  const sessionDir = path.join(root, 'session');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  return {
    workdir, sessionDir, bindings: { workspaceRoot: workdir, sessionRoot: sessionDir },
    env: { PATH: '/usr/bin:/bin', HOME: sessionDir },
    envAllowlist: [ 'HOME' ],
  };
}

function blockingSupervisor() {
  const policies: AgentProcessPolicy[] = [];
  return {
    policies,
    async launch(policy: AgentProcessPolicy): Promise<AgentProcessLaunchResult> {
      policies.push(policy);
      return {
        status: 'blocked', code: 'sandbox-unavailable', technology: 'none',
        message: 'synthetic fixture never launches',
      };
    },
  };
}

afterAll(() => {
  fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

describe('reviewed Claude ACP entry point', () => {
  it('keeps the legacy sibling layout and contributes no environment', () => {
    const { adapter, bundle } = legacyBundle('legacy');
    const descriptor = claudeAcpDescriptor(bundle);
    expect(descriptor).toMatchObject({
      executable: fs.realpathSync.native(adapter), id: 'claude-acp', args: [],
      version: { args: [ '--version' ], expected: bundle.version },
      companions: [{ executable: fs.realpathSync.native(bundle.cli.executable), sha256: bundle.cli.sha256 }],
    });
    expect(claudeAcpExecutableEnvironment(bundle, descriptor)).toEqual({});
  });

  it('keeps rejecting a legacy CLI that is not the sibling file', () => {
    const { bundle } = legacyBundle('legacy-sibling');
    expect(() => claudeAcpDescriptor({
      ...bundle, cli: { ...bundle.cli, executable: path.join(TEST_DATA_ROOT, 'elsewhere', 'claude') },
    })).toThrow(/bundled Claude executable/iu);
  });

  it('accepts a separately reviewed installed CLI and returns its canonical companion', () => {
    const { adapter, cli, bundle } = installedFixture('installed');
    const descriptor = claudeAcpDescriptor(bundle);
    expect(descriptor.executable).toBe(fs.realpathSync.native(adapter));
    expect(descriptor.companions).toHaveLength(1);
    expect(descriptor.companions?.[0]).toEqual({
      executable: fs.realpathSync.native(cli), sha256: bundle.cli.sha256,
    });
    // Both SHA pins and the pinned version line are retained.
    expect(descriptor.sha256).toBe(bundle.adapter.sha256);
    expect(descriptor.version.expected).toBe(bundle.version);
    expect(claudeAcpExecutableEnvironment(bundle, descriptor)).toEqual({
      CLAUDE_CODE_EXECUTABLE: fs.realpathSync.native(cli),
    });
  });

  it('derives the environment from the already resolved descriptor, not a mutable bundle path', () => {
    const { cli, bundle } = installedFixture('installed-bound');
    const descriptor = claudeAcpDescriptor(bundle);
    const replaced = path.join(TEST_DATA_ROOT, 'installed-bound', 'user-cli', 'replaced');
    expect(claudeAcpExecutableEnvironment(
      { ...bundle, cli: { executable: replaced, sha256: 'a'.repeat(64) } }, descriptor,
    )).toEqual({ CLAUDE_CODE_EXECUTABLE: descriptor.companions?.[0]?.executable });
    expect(claudeAcpExecutableEnvironment(
      { ...bundle, cli: { executable: cli, sha256: 'f'.repeat(64) } }, descriptor,
    )).toEqual({ CLAUDE_CODE_EXECUTABLE: fs.realpathSync.native(cli) });
  });

  it('requires an absolute, distinct installed CLI and exactly one pinned companion', () => {
    const { adapter, bundle } = installedFixture('installed-validation');
    expect(() => claudeAcpDescriptor({ ...bundle, cli: { ...bundle.cli, executable: 'claude' } }))
      .toThrow(/absolute/iu);
    expect(() => claudeAcpDescriptor({ ...bundle, cli: { executable: adapter, sha256: sha256(adapter) } }))
      .toThrow(/distinct/iu);
    expect(() => claudeAcpDescriptor({ ...bundle, cliSource: 'system' as 'installed' }))
      .toThrow(/cliSource/iu);
    const descriptor = claudeAcpDescriptor(bundle);
    expect(() => claudeAcpExecutableEnvironment(bundle, { ...descriptor, companions: [] }))
      .toThrow(/canonical pinned Claude companion/iu);
    expect(() => claudeAcpExecutableEnvironment(bundle, {
      ...descriptor,
      companions: [ ...(descriptor.companions ?? []), ...(descriptor.companions ?? []) ],
    })).toThrow(/canonical pinned Claude companion/iu);
  });

  it('passes only the pin-derived Claude environment and allowlists its key', async () => {
    const { bundle } = installedFixture('probe-installed');
    const descriptor = claudeAcpDescriptor(bundle);
    const supervisor = blockingSupervisor();
    const capability = await probeClaudeAcpCapability({
      bundle, supervisor, policy: policyFor(descriptor),
    });
    expect(capability.status).toBe('unavailable');
    expect(supervisor.policies).toHaveLength(1);
    expect(supervisor.policies[0]?.env.CLAUDE_CODE_EXECUTABLE).toBe(descriptor.companions?.[0]?.executable);
    expect(supervisor.policies[0]?.envAllowlist).toContain('CLAUDE_CODE_EXECUTABLE');

    // An explicit value is admitted only when it is already the same pin-derived path.
    const reaffirmed = blockingSupervisor();
    const explicit = policyFor(descriptor);
    await probeClaudeAcpCapability({
      bundle, supervisor: reaffirmed,
      policy: {
        ...explicit,
        env: { ...explicit.env, CLAUDE_CODE_EXECUTABLE: descriptor.companions?.[0]?.executable ?? '' },
      },
    });
    expect(reaffirmed.policies).toHaveLength(1);
    expect(reaffirmed.policies[0]?.env.CLAUDE_CODE_EXECUTABLE).toBe(descriptor.companions?.[0]?.executable);
  });

  it('rejects a conflicting explicit Claude value before any launch', async () => {
    const { bundle } = installedFixture('probe-conflict');
    const descriptor = claudeAcpDescriptor(bundle);
    const supervisor = blockingSupervisor();
    const policy = policyFor(descriptor);
    const conflicting = await probeClaudeAcpCapability({
      bundle, supervisor,
      policy: { ...policy, env: { ...policy.env, CLAUDE_CODE_EXECUTABLE: '/unreviewed/claude' } },
    });
    expect(conflicting).toMatchObject({ status: 'unavailable', reasonCode: 'review-missing', executable: null });
    expect(supervisor.policies).toHaveLength(0);
  });

  it('probes the exact descriptor the installation has already bound', async () => {
    const { cli, bundle } = installedFixture('probe-bound');
    const launcherPath = path.join(path.dirname(cli), 'launcher');
    fs.symlinkSync(cli, launcherPath);
    const reviewed = { ...bundle, cli: { ...bundle.cli, executable: launcherPath } };
    const descriptor = claudeAcpDescriptor(reviewed);
    fs.unlinkSync(launcherPath);

    const supervisor = blockingSupervisor();
    await probeClaudeAcpCapability({
      bundle: reviewed, reviewedDescriptor: descriptor, supervisor, policy: policyFor(descriptor),
    });
    expect(supervisor.policies).toHaveLength(1);
    expect(supervisor.policies[0]?.descriptor).toBe(descriptor);
    expect(supervisor.policies[0]?.env.CLAUDE_CODE_EXECUTABLE).toBe(fs.realpathSync.native(cli));
  });

  it('still refuses every explicit Claude override for a legacy bundle', async () => {
    const { bundle } = legacyBundle('probe-legacy');
    const descriptor = claudeAcpDescriptor(bundle);
    const supervisor = blockingSupervisor();
    const policy = policyFor(descriptor);
    const refused = await probeClaudeAcpCapability({
      bundle, supervisor,
      policy: { ...policy, env: { ...policy.env, CLAUDE_CODE_EXECUTABLE: bundle.cli.executable } },
    });
    expect(refused).toMatchObject({ status: 'unavailable', reasonCode: 'review-missing', executable: null });
    expect(supervisor.policies).toHaveLength(0);
  });
});

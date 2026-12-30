import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  dshAcpDescriptor, dshDependencyRoot, probeDshAcpCapability,
  type ReviewedDshAcpBundle,
} from '../../../src/api/runs/DshAcpCapability';
import { reviewedDshAcpExecutor } from '../../../src/api/runs/createReviewedAcpInstallation';
import {
  AgentProcessSupervisor,
  type AgentExecutableDescriptor,
  type AgentProcessPolicy,
} from '../../../src/api/runs/AgentProcessSupervisor';
import { launchFixture } from '../../helpers/fixtureAcpLaunch';

// Synthetic files only: this proves the reviewed-inventory contract, not a real
// DeepSeek Harness installation.
const fixtures = path.join(process.cwd(), '.test-data/dsh-acp-capability');
fs.mkdirSync(fixtures, { recursive: true });
const TEST_DATA_ROOT = fs.mkdtempSync(path.join(fixtures, 'probe-'));

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function executable(filePath: string, bytes = '#!/bin/sh\nexit 0\n'): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes, { mode: 0o755 });
  return filePath;
}

function dshFixture(name: string): {
  readonly root: string;
  readonly node: string;
  readonly entry: string;
  readonly bundle: ReviewedDshAcpBundle;
} {
  const root = path.join(TEST_DATA_ROOT, name);
  const node = executable(path.join(root, 'bin', 'node'));
  const entry = executable(path.join(root, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  return {
    root, node, entry,
    bundle: {
      node: { executable: node, sha256: sha256(node) },
      entry: { executable: entry, sha256: sha256(entry) },
      version: '0.2.1-rc.2',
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

afterAll(() => {
  fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

describe('reviewed DeepSeek Harness ACP entry point', () => {
  it('describes node plus the pinned dsh entry and launches the ACP profile', () => {
    const { node, entry, root, bundle } = dshFixture('descriptor');
    const descriptor = dshAcpDescriptor(bundle);
    expect(descriptor).toEqual({
      id: 'dsh-acp',
      executable: fs.realpathSync.native(node),
      sha256: bundle.node.sha256,
      args: [ fs.realpathSync.native(entry), '--profile', 'acp' ],
      version: { args: [ fs.realpathSync.native(entry), '--version' ], expected: '0.2.1-rc.2' },
      companions: [{ executable: fs.realpathSync.native(entry), sha256: bundle.entry.sha256 }],
    });
    expect(dshDependencyRoot(descriptor)).toBe(path.join(root, 'app', 'node_modules'));
  });

  it('exposes the reviewed dsh executor environment and dependency mount', () => {
    const { root, bundle } = dshFixture('executor');
    const executor = reviewedDshAcpExecutor(bundle);
    const descriptor = executor.resolveDescriptor();
    expect(executor.id).toBe('dsh');
    expect(executor.readOnlyPaths).toContain(path.join(root, 'app', 'node_modules'));
    expect(executor.nativeEnvironment?.(path.join(root, 'home'), descriptor, path.join(root, 'login'))).toEqual({
      DSH_HOME: path.join(root, 'home', '.dsh'),
      PATH: expect.stringMatching(/:\/usr\/bin:\/bin:/u),
    });
    expect(executor.loginArgs).toBeUndefined();
    expect(executor.rejectSessionMcp).toBe(true);
  });

  it('rejects malformed digests, versions and relative paths', () => {
    const { node, entry, bundle } = dshFixture('invalid');
    expect(() => dshAcpDescriptor({ ...bundle, node: { ...bundle.node, executable: 'node' } }))
      .toThrow(/absolute/iu);
    expect(() => dshAcpDescriptor({ ...bundle, entry: { ...bundle.entry, executable: 'bin.js' } }))
      .toThrow(/absolute/iu);
    expect(() => dshAcpDescriptor({ ...bundle, node: { ...bundle.node, sha256: 'A'.repeat(64) } }))
      .toThrow(/digest/iu);
    expect(() => dshAcpDescriptor({ ...bundle, entry: { ...bundle.entry, sha256: 'bad' } }))
      .toThrow(/digest/iu);
    expect(() => dshAcpDescriptor({ ...bundle, version: '' })).toThrow(/version/iu);
    expect(() => dshAcpDescriptor({ ...bundle, version: '0.2.1\nrc.2' })).toThrow(/version/iu);
    expect(() => dshAcpDescriptor({
      ...bundle,
      entry: { ...bundle.entry, executable: entry.replace('/lib/bin.js', '/lib/other.js') },
    })).toThrow(/bin\.js/u);
    // A symlink collapsing node and entry into one file must be rejected.
    const nodeAlias = path.join(path.dirname(node), 'node-alias');
    fs.symlinkSync(fs.realpathSync.native(entry), nodeAlias);
    try {
      expect(() => dshAcpDescriptor({
        ...bundle,
        node: { executable: nodeAlias, sha256: sha256(nodeAlias) },
      })).toThrow(/distinct/iu);
    } finally {
      fs.unlinkSync(nodeAlias);
    }
    expect(fs.existsSync(node)).toBe(true);
  });

  it('blocks launch before execution when the pinned digest does not match', async () => {
    const { bundle } = dshFixture('mismatch');
    const descriptor = dshAcpDescriptor({
      ...bundle,
      entry: { ...bundle.entry, sha256: '0'.repeat(64) },
    });
    const supervisor = new AgentProcessSupervisor({
      capability: { supported: true, platform: 'darwin', technology: 'seatbelt', launcher: '/usr/bin/false' },
    });
    const result = await supervisor.launch({ ...policyFor(descriptor), descriptor });
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.code).toBe('identity-mismatch');
  });
});

describe('DeepSeek Harness ACP capability probe', () => {
  it('negotiates ACP without claiming authentication or verification', async () => {
    const { entry } = dshFixture('probe');
    const node = process.execPath;
    const fixture = path.resolve('tests/fixtures/acp-echo-agent.js');
    fs.writeFileSync(entry, `process.argv.push('--loadable-session');\nrequire(${JSON.stringify(fixture)});\n`);
    const reviewed: ReviewedDshAcpBundle = {
      node: { executable: node, sha256: sha256(node) },
      entry: { executable: entry, sha256: sha256(entry) },
      version: '0.2.1-rc.2',
    };
    const descriptor = dshAcpDescriptor(reviewed);
    const policy = policyFor(descriptor);
    const capability = await probeDshAcpCapability({
      bundle: reviewed,
      supervisor: { launch: launchFixture },
      policy: { ...policy, readOnlyPaths: [ dshDependencyRoot(descriptor) ] },
    });
    expect(capability).toMatchObject({
      id: 'dsh',
      status: 'available',
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
      executable: { id: 'dsh-acp', path: fs.realpathSync.native(node), version: '0.2.1-rc.2' },
      capabilities: expect.arrayContaining([ 'acp.initialize', 'acp.prompt', 'acp.cancel' ]),
    });
  });

  it('reports unavailable without a reviewed bundle', async () => {
    const capability = await probeDshAcpCapability({
      supervisor: { launch: launchFixture },
      policy: {} as Omit<AgentProcessPolicy, 'descriptor'>,
    });
    expect(capability).toMatchObject({
      id: 'dsh', status: 'unavailable', executable: null, reasonCode: 'review-missing',
      lifecycle: { authenticated: 'unknown', verified: false },
    });
  });
});

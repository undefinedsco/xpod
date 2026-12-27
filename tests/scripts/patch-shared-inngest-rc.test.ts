import { execFile as execFileCallback } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFile = promisify(execFileCallback);
const repoRoot = path.resolve(__dirname, '../..');
const scriptPath = path.join(repoRoot, 'scripts/patch-shared-inngest-rc.cjs');
const cleanupScriptPath = path.join(repoRoot, 'scripts/cleanup-shared-inngest-rc.sh');
const roots: string[] = [];

async function runPatchScript(
  input: Record<string, any>,
  extraArgs: string[] = [ '--secret-name', 'runtime-rc' ],
): Promise<Record<string, any>> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-inngest-rc-'));
  roots.push(root);
  const inputPath = path.join(root, 'input.json');
  const outputPath = path.join(root, 'output.json');
  await writeFile(inputPath, JSON.stringify(input));
  await execFile('node', [ scriptPath, '--input', inputPath, '--output', outputPath, ...extraArgs ], { cwd: repoRoot });
  return JSON.parse(await readFile(outputPath, 'utf8'));
}

async function runCleanupScript(options: {
  rcDeployment?: Record<string, any> | null;
  inngestDeployment?: Record<string, any> | null;
  pgPodName?: string;
}): Promise<{ stdout: string; kubectlCalls: string[]; appliedDocs: Record<string, any>[]; execSql: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-inngest-rc-cleanup-'));
  roots.push(root);
  const binDir = path.join(root, 'bin');
  const callsLog = path.join(root, 'kubectl.calls');
  const appliedLog = path.join(root, 'kubectl.applied');
  const sqlLog = path.join(root, 'kubectl.sql');
  await execFile('mkdir', [ '-p', binDir ]);
  await writeFile(callsLog, '');
  await writeFile(appliedLog, '');
  await writeFile(sqlLog, '');

  const stubKubectl = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
const rcDoc = ${JSON.stringify(options.rcDeployment ?? null)};
const inngestDoc = ${JSON.stringify(options.inngestDeployment ?? null)};
const pgPod = ${JSON.stringify(options.pgPodName ?? '')};

if (args.includes('get') && args.includes('deployment') && args.includes('xpod-rc')) {
  if (rcDoc) process.stdout.write(JSON.stringify(rcDoc) + '\\n');
  process.exit(0);
}
if (args.includes('get') && args.includes('deployment') && args.includes('xpod-inngest')) {
  if (inngestDoc) process.stdout.write(JSON.stringify(inngestDoc) + '\\n');
  process.exit(0);
}
if (args.includes('apply')) {
  const fileIndex = args.indexOf('-f');
  const doc = JSON.stringify(JSON.parse(fs.readFileSync(args[fileIndex + 1], 'utf8')));
  fs.appendFileSync(${JSON.stringify(appliedLog)}, doc + '\\n');
  process.exit(0);
}
if (args.includes('get') && args.includes('pods') && args.includes('app=xpod-rdf-postgres')) {
  if (pgPod) process.stdout.write(pgPod);
  process.exit(0);
}
if (args.includes('exec')) {
  const sql = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(${JSON.stringify(sqlLog)}, sql);
  process.exit(0);
}
process.exit(1);
`;
  const kubectlPath = path.join(binDir, 'kubectl');
  await writeFile(kubectlPath, stubKubectl);
  await chmod(kubectlPath, 0o755);

  const { stdout } = await execFile('bash', [ cleanupScriptPath ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      SEALOS_NAMESPACE: 'ns-test',
      RUNNER_TEMP: root,
    },
  });

  const kubectlCalls = (await readFile(callsLog, 'utf8')).split('\n').filter(Boolean);
  const appliedRaw = (await readFile(appliedLog, 'utf8')).trim();
  const appliedDocs = appliedRaw ? appliedRaw.split('\n').map((line) => JSON.parse(line)) : [];
  const execSql = await readFile(sqlLog, 'utf8');
  return { stdout, kubectlCalls, appliedDocs, execSql };
}

describe('shared Inngest RC patch', () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('adds one RC event key and SDK URL without replacing production configuration', async () => {
    const source = {
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'assigned' },
      spec: { template: { spec: { containers: [{
        name: 'inngest',
        args: [ 'start', '--event-key', '$(XPOD_INNGEST_EVENT_KEY)', '--sdk-url', 'http://xpod/api/inngest' ],
        env: [{ name: 'KEEP_ME', value: 'yes' }],
      }] } } },
    };

    const once = await runPatchScript(source);
    const twice = await runPatchScript(once);
    const container = twice.spec.template.spec.containers[0];
    expect(container.env).toEqual(expect.arrayContaining([
      { name: 'KEEP_ME', value: 'yes' },
      { name: 'XPOD_RC_INNGEST_EVENT_KEY', valueFrom: { secretKeyRef: { name: 'runtime-rc', key: 'XPOD_INNGEST_EVENT_KEY' } } },
    ]));
    expect(container.env.filter((entry: any) => entry.name === 'XPOD_RC_INNGEST_EVENT_KEY')).toHaveLength(1);
    expect(container.args).toEqual(expect.arrayContaining([
      '--event-key', '$(XPOD_INNGEST_EVENT_KEY)',
      '--sdk-url', 'http://xpod/api/inngest',
      '$(XPOD_RC_INNGEST_EVENT_KEY)', 'http://xpod-rc/api/inngest',
    ]));
    expect(container.args.filter((arg: string) => arg === '$(XPOD_RC_INNGEST_EVENT_KEY)')).toHaveLength(1);
    expect(container.args.filter((arg: string) => arg === 'http://xpod-rc/api/inngest')).toHaveLength(1);
  });

  it('removes RC event key and SDK URL idempotently without removing production configuration', async () => {
    const source = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: 'xpod-inngest',
        namespace: 'assigned',
        resourceVersion: '42',
      },
      status: { readyReplicas: 1 },
      spec: {
        template: {
          spec: {
            containers: [{
              name: 'inngest',
              args: [ 'start', '--event-key', '$(XPOD_INNGEST_EVENT_KEY)', '--sdk-url', 'http://xpod/api/inngest' ],
              env: [{ name: 'KEEP_ME', value: 'yes' }],
            }],
          },
        },
      },
    };

    const patched = await runPatchScript(source);
    // Simulate duplicated RC entries to verify full cleanup.
    patched.spec.template.spec.containers[0].env.push({
      name: 'XPOD_RC_INNGEST_EVENT_KEY',
      valueFrom: { secretKeyRef: { name: 'runtime-rc-old', key: 'XPOD_INNGEST_EVENT_KEY' } },
    });
    patched.spec.template.spec.containers[0].args.push(
      '--event-key', '$(XPOD_RC_INNGEST_EVENT_KEY)',
      '--sdk-url', 'http://xpod-rc/api/inngest',
    );

    const removedOnce = await runPatchScript(patched, [ '--remove' ]);
    const removedTwice = await runPatchScript(removedOnce, [ '--remove' ]);

    expect(removedTwice).toEqual(removedOnce);
    expect(removedTwice.status).toBeUndefined();
    expect(removedTwice.metadata).toEqual({ name: 'xpod-inngest', namespace: 'assigned' });
    const container = removedTwice.spec.template.spec.containers[0];
    expect(container.env).toEqual([{ name: 'KEEP_ME', value: 'yes' }]);
    expect(container.args).toEqual([
      'start',
      '--event-key', '$(XPOD_INNGEST_EVENT_KEY)',
      '--sdk-url', 'http://xpod/api/inngest',
    ]);
  });

  it('drops empty env cleanly and handles missing env/args on --remove', async () => {
    const onlyRcEnv = {
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'assigned' },
      spec: { template: { spec: { containers: [{
        name: 'inngest',
        env: [{ name: 'XPOD_RC_INNGEST_EVENT_KEY', valueFrom: { secretKeyRef: { name: 'runtime-rc', key: 'XPOD_INNGEST_EVENT_KEY' } } }],
      }] } } },
    };

    const cleaned = await runPatchScript(onlyRcEnv, [ '--remove' ]);
    const container = cleaned.spec.template.spec.containers[0];
    expect(container.env).toBeUndefined();
    expect(container.args).toBeUndefined();
  });

  it('validates --secret-name against --remove mode', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-inngest-rc-args-'));
    roots.push(root);
    const inputPath = path.join(root, 'input.json');
    const outputPath = path.join(root, 'output.json');
    await writeFile(inputPath, JSON.stringify({
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'assigned' },
      spec: { template: { spec: { containers: [{ name: 'inngest', args: [] }] } } },
    }));

    await expect(execFile('node', [ scriptPath, '--input', inputPath, '--output', outputPath ], { cwd: repoRoot }))
      .rejects.toThrow('--secret-name is required');
    await expect(execFile('node', [
      scriptPath, '--remove', '--input', inputPath, '--output', outputPath, '--secret-name', 'runtime-rc',
    ], { cwd: repoRoot })).rejects.toThrow('--secret-name cannot be used with --remove');
  });

  it('cleanup script skips when xpod-rc is still running', async () => {
    const result = await runCleanupScript({
      rcDeployment: { spec: { replicas: 1 } },
      inngestDeployment: {
        apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'ns-test' },
        spec: { template: { spec: { containers: [{ name: 'inngest', args: [ 'start' ] }] } } },
      },
      pgPodName: 'xpod-rdf-postgres-0',
    });

    expect(result.stdout).toContain('keeping shared Inngest RC registration');
    expect(result.appliedDocs).toHaveLength(0);
    expect(result.execSql).toBe('');
  });

  it('cleanup script removes RC patch only when changed and archives RC rows non-destructively', async () => {
    const patchedInngest = {
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'ns-test' },
      spec: { template: { spec: { containers: [{
        name: 'inngest',
        args: [
          'start',
          '--event-key', '$(XPOD_INNGEST_EVENT_KEY)',
          '--sdk-url', 'http://xpod/api/inngest',
          '--event-key', '$(XPOD_RC_INNGEST_EVENT_KEY)',
          '--sdk-url', 'http://xpod-rc/api/inngest',
        ],
        env: [
          { name: 'KEEP_ME', value: 'yes' },
          { name: 'XPOD_RC_INNGEST_EVENT_KEY', valueFrom: { secretKeyRef: { name: 'runtime-rc', key: 'XPOD_INNGEST_EVENT_KEY' } } },
        ],
      }] } } },
    };

    const result = await runCleanupScript({
      rcDeployment: { spec: { replicas: 0 } },
      inngestDeployment: patchedInngest,
      pgPodName: 'xpod-rdf-postgres-0',
    });

    expect(result.kubectlCalls.some((line) => line.includes('"apply"'))).toBe(true);
    expect(result.execSql).toContain('UPDATE public.functions');
    expect(result.execSql).toContain('UPDATE public.apps');
    expect(result.execSql).toContain('SET archived_at = now()');
    expect(result.execSql).toContain("name = 'xpod-managed-agents-rc'");
    expect(result.execSql).toContain("url = 'http://xpod-rc/api/inngest'");
    expect(result.execSql).not.toMatch(/\bDELETE\b/i);

    // Re-running with an already-clean deployment skips kubectl apply.
    const cleanResult = await runCleanupScript({
      rcDeployment: { spec: { replicas: 0 } },
      inngestDeployment: {
        apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'xpod-inngest', namespace: 'ns-test' },
        spec: { template: { spec: { containers: [{
          name: 'inngest',
          args: [ 'start', '--event-key', '$(XPOD_INNGEST_EVENT_KEY)', '--sdk-url', 'http://xpod/api/inngest' ],
          env: [{ name: 'KEEP_ME', value: 'yes' }],
        }] } } },
      },
      pgPodName: '',
    });
    expect(cleanResult.stdout).toContain('skipping apply');
    expect(cleanResult.stdout).toContain('No running xpod-rdf-postgres pod');
    expect(cleanResult.kubectlCalls.some((line) => line.includes('"apply"'))).toBe(false);
    expect(cleanResult.execSql).toBe('');
  });
});

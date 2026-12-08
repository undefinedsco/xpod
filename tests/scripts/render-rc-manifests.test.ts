import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAllDocuments } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';

const execFile = promisify(execFileCallback);
const repoRoot = path.resolve(__dirname, '../..');
const scriptPath = path.join(repoRoot, 'scripts/render-rc-manifests.cjs');
const overlayPath = path.join(repoRoot, 'deploy/sealos/rc');
const tempRoots: string[] = [];
const immutableImage = `ghcr.io/undefinedsco/xpod@sha256:${'a'.repeat(64)}`;

async function render(namespace: string, secretName: string, seedSecretName = 'custom-seed'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rc-render-'));
  tempRoots.push(root);
  const outputPath = path.join(root, 'rendered.yaml');
  await execFile('node', [
    scriptPath,
    '--overlay', overlayPath,
    '--output', outputPath,
    '--namespace', namespace,
    '--secret-name', secretName,
    '--seed-secret-name', seedSecretName,
    '--image', immutableImage,
  ], { cwd: repoRoot });
  return readFile(outputPath, 'utf8');
}


describe('RC manifest renderer', () => {
  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('renders the RC overlay into a custom namespace and secret without xpod-rc residue', async () => {
    const manifest = await render('custom-rc', 'custom-secret', 'custom-seed');
    const objects = parseAllDocuments(manifest)
      .map((document) => document.toJSON() as any)
      .filter(Boolean);

    expect(objects.some((object) => object.kind === 'Namespace' && object.metadata?.name === 'xpod-rc')).toBe(false);
    expect(objects.every((object) => object.kind === 'Namespace' || object.metadata?.namespace === 'custom-rc')).toBe(true);
    expect(manifest).not.toContain('namespace: xpod-rc');
    expect(manifest).not.toContain('name: xpod-rc-secret');
    expect(manifest).toContain('namespace: custom-rc');
    expect(manifest).toContain('name: custom-secret');
    expect(manifest).toContain('secretName: custom-seed');
    expect(manifest).toContain('secretRef:');
    expect(manifest).not.toContain('ghcr.io/undefinedsco/xpod:replace-me');
    const deployment = objects.find((object) => object.kind === 'Deployment' && object.metadata?.name === 'xpod-rc');
    const container = deployment?.spec?.template?.spec?.containers?.find((entry: any) => entry.name === 'xpod');
    expect(container?.image).toBe(immutableImage);
    expect(container?.env).toContainEqual({
      name: 'CSS_SEED_CONFIG',
      value: '/app/config/seeds/rc.json',
    });
    expect(container?.volumeMounts).toContainEqual({
      name: 'xpod-rc-seed',
      mountPath: '/app/config/seeds',
      readOnly: true,
    });
    expect(deployment?.spec?.template?.spec?.volumes).toContainEqual({
      name: 'xpod-rc-seed',
      secret: { secretName: 'custom-seed' },
    });
    const ingresses = objects.filter((object) => object.kind === 'Ingress');
    expect(ingresses.map((ingress) => ingress.metadata?.name).sort()).toEqual([
      'xpod-rc-api', 'xpod-rc-id', 'xpod-rc-pods',
    ]);
    expect(ingresses.every((ingress) => ingress.metadata?.namespace === 'custom-rc')).toBe(true);
    expect(ingresses.map((ingress) => ingress.spec?.rules?.[0]?.host).sort()).toEqual([
      'api-rc.undefineds.cn', 'id-rc.undefineds.cn', 'pods-rc.undefineds.cn',
    ]);
  });


  it('rejects an application overlay when any required replacement is omitted', async () => {
    const outputPath = path.join(os.tmpdir(), 'unused.yaml');
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', outputPath,
      '--namespace', 'assigned-ns',
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('xpod-rc-secret'),
    });
  });

  it('rejects unsafe Kubernetes names before rendering', async () => {
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', path.join(os.tmpdir(), 'unused.yaml'),
      '--namespace', 'Bad_Name',
      '--secret-name', 'custom-secret',
      '--seed-secret-name', 'custom-seed',
      '--image', immutableImage,
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('valid Kubernetes name'),
    });
  });

  it('accepts the documented xpod-rc-secret runtime name in an assigned namespace', async () => {
    const manifest = await render('assigned-ns', 'xpod-rc-secret');
    expect(manifest).toContain('namespace: assigned-ns');
    expect(manifest).toContain('name: xpod-rc-secret');
  });

  it('rejects mutable images and unsafe seed secret names before rendering', async () => {
    const outputPath = path.join(os.tmpdir(), 'unused.yaml');
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', outputPath,
      '--namespace', 'assigned-ns',
      '--secret-name', 'custom-secret',
      '--seed-secret-name', 'Bad_Seed',
      '--image', immutableImage,
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('valid Kubernetes name'),
    });
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', outputPath,
      '--namespace', 'assigned-ns',
      '--secret-name', 'custom-secret',
      '--seed-secret-name', 'custom-seed',
      '--image', 'ghcr.io/undefinedsco/xpod:latest',
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('immutable sha256 digest'),
    });
  });

  it('renders an RC-only PG half separate from the app half', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rc-render-pg-'));
    tempRoots.push(root);
    const appOutput = path.join(root, 'app.yaml');
    const pgOutput = path.join(root, 'pg.yaml');
    const pgImage = `ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:${'b'.repeat(64)}`;
    await execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', appOutput,
      '--namespace', 'assigned-ns',
      '--secret-name', 'custom-secret',
      '--seed-secret-name', 'custom-seed',
      '--image', immutableImage,
      '--pg-image', pgImage,
      '--pg-output', pgOutput,
      '--pg-job-name', 'xpod-rc-postgres-bootstrap-123-1',
      '--pg-owner', 'xpod-rc-postgres-bootstrap-123-1',
    ], { cwd: repoRoot });

    // The app file must still contain exactly the application objects; the RC
    // PostgreSQL StatefulSet/Job may never leak into the single final apply.
    const appObjects = parseAllDocuments(await readFile(appOutput, 'utf8'))
      .map((document) => document.toJSON() as any).filter(Boolean);
    expect(appObjects.some((object) => object.kind === 'StatefulSet')).toBe(false);
    expect(appObjects.some((object) => object.kind === 'Job')).toBe(false);

    const pgObjects = parseAllDocuments(await readFile(pgOutput, 'utf8'))
      .map((document) => document.toJSON() as any).filter(Boolean);
    const statefulSet = pgObjects.find((object) => object.kind === 'StatefulSet');
    expect(statefulSet.metadata.name).toBe('xpod-rc-rdf-postgres');
    expect(statefulSet.spec.template.spec.containers[0].image).toBe(pgImage);
    expect(statefulSet.spec.template.spec.containers[0].readinessProbe.exec.command).toEqual([
      'sh', '-c', 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ]);
    const job = pgObjects.find((object) => object.kind === 'Job');
    expect(job.metadata.name).toBe('xpod-rc-postgres-bootstrap-123-1');
    expect(pgObjects.filter((object) => object.metadata.labels?.['app.kubernetes.io/component'] === 'postgres-bootstrap'))
      .toEqual([job]);
    expect(job.metadata.annotations['xpod.undefineds.co/bootstrap-owner'])
      .toBe('xpod-rc-postgres-bootstrap-123-1');
    expect(await readFile(pgOutput, 'utf8')).not.toContain('xpod-rdf-postgres@sha256:635a5eee');
  });

  it('rejects an incomplete PG half and the static bootstrap Job name', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rc-render-pg-reject-'));
    tempRoots.push(root);
    const pgImage = `ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:${'c'.repeat(64)}`;
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--output', path.join(root, 'app.yaml'),
      '--namespace', 'assigned-ns',
      '--secret-name', 'custom-secret',
      '--seed-secret-name', 'custom-seed',
      '--image', immutableImage,
      '--pg-image', pgImage,
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('must be provided together'),
    });
    await expect(execFile('node', [
      scriptPath,
      '--overlay', overlayPath,
      '--namespace', 'assigned-ns',
      '--pg-only',
      '--pg-output', path.join(root, 'pg.yaml'),
      '--pg-job-name', 'xpod-rc-postgres-bootstrap',
      '--pg-image', pgImage,
    ], { cwd: repoRoot })).rejects.toMatchObject({
      stderr: expect.stringContaining('run-scoped, not the static template name'),
    });
  });
});

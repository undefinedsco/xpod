const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { parse } = require('yaml');
const { buildPrepullPlan, selectActiveNodeName } = require('../../scripts/lib/production-prepull-job.cjs');

const root = path.resolve(__dirname, '../..');
const helper = path.join(root, 'scripts/lib/production-prepull-job.cjs');
const TARGET = `ghcr.io/undefinedsco/xpod@sha256:${'a'.repeat(64)}`;
const JOB_NAME = 'xpod-cn-prepull-53334600270-1';
const NAMESPACE = 'ns-iknkxtc8';

function loadOverlay(env) {
  return parse(fs.readFileSync(path.join(root, `deploy/sealos/cloud/overlays/${env}/deployment.yaml`), 'utf8'));
}

function pod({ name = 'xpod-cn-abc', nodeName = 'node-gz-1', phase = 'Running', deleting = false, createdAt = '2027-01-02T17:00:00Z' } = {}) {
  return {
    metadata: {
      name,
      creationTimestamp: createdAt,
      ...(deleting ? { deletionTimestamp: '2027-01-02T17:50:00Z' } : {}),
    },
    spec: {
      ...(nodeName ? { nodeName } : {}),
    },
    status: { phase },
  };
}

test('builds a minimal ephemeral pre-pull Job pinned to the active node of a Recreate deployment', () => {
  const deployment = loadOverlay('cn');
  const plan = buildPrepullPlan({
    deployment,
    pods: { items: [ pod({ nodeName: 'node-gz-7' }) ] },
    targetImageReference: TARGET,
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  });

  assert.equal(plan.action, 'prepull');
  assert.equal(plan.nodeName, 'node-gz-7');

  const { job } = plan;
  assert.equal(job.apiVersion, 'batch/v1');
  assert.equal(job.kind, 'Job');
  assert.equal(job.metadata.name, JOB_NAME);
  assert.equal(job.metadata.namespace, NAMESPACE);
  assert.equal(job.metadata.labels.app, 'xpod-prepull');
  assert.notEqual(job.metadata.labels.app, 'xpod-cn');
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.spec.activeDeadlineSeconds, 300);
  assert.equal(job.spec.ttlSecondsAfterFinished, 300);

  const podSpec = job.spec.template.spec;
  assert.equal(job.spec.template.metadata.labels.app, 'xpod-prepull');
  assert.equal(podSpec.automountServiceAccountToken, false);
  assert.equal(podSpec.restartPolicy, 'Never');
  assert.deepEqual(podSpec.nodeSelector, { 'kubernetes.io/hostname': 'node-gz-7' });
  assert.deepEqual(podSpec.imagePullSecrets, [
    { name: 'xpod-registry' },
    { name: 'rdf-parity-ghcr' },
  ]);
  assert.deepEqual(podSpec.securityContext, {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
    seccompProfile: { type: 'RuntimeDefault' },
  });
  assert.equal(podSpec.volumes, undefined);

  assert.equal(podSpec.containers.length, 1);
  const [ container ] = podSpec.containers;
  assert.equal(container.image, TARGET);
  assert.equal(container.imagePullPolicy, 'IfNotPresent');
  assert.deepEqual(container.command, [ 'true' ]);
  assert.equal(container.env, undefined);
  assert.equal(container.envFrom, undefined);
  assert.equal(container.volumeMounts, undefined);
  assert.deepEqual(container.securityContext, {
    allowPrivilegeEscalation: false,
    capabilities: { drop: [ 'ALL' ] },
  });
});

test('skips pre-pull for RollingUpdate deployments such as .co', () => {
  const deployment = loadOverlay('co');
  const plan = buildPrepullPlan({
    deployment,
    pods: { items: [ pod({ nodeName: 'node-sg-1' }) ] },
    targetImageReference: TARGET,
    jobName: 'xpod-co-prepull-1-1',
    namespace: NAMESPACE,
  });

  assert.equal(plan.action, 'skip');
  assert.match(plan.reason, /RollingUpdate/);
});

test('skips pre-pull when no scheduled non-terminating pod exists', () => {
  const deployment = loadOverlay('cn');
  const plan = buildPrepullPlan({
    deployment,
    pods: {
      items: [
        pod({ name: 'old', nodeName: 'node-1', deleting: true }),
        pod({ name: 'pending', nodeName: '', phase: 'Pending' }),
      ],
    },
    targetImageReference: TARGET,
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  });

  assert.equal(plan.action, 'skip');
  assert.match(plan.reason, /no scheduled/);
});

test('prefers the newest Running non-terminating pod and preserves tolerations', () => {
  assert.equal(selectActiveNodeName({
    items: [
      pod({ name: 'pending', nodeName: 'node-pending', phase: 'Pending', createdAt: '2027-01-02T17:10:00Z' }),
      pod({ name: 'old-running', nodeName: 'node-old', phase: 'Running', createdAt: '2027-01-02T16:00:00Z' }),
      pod({ name: 'new-running', nodeName: 'node-new', phase: 'Running', createdAt: '2027-01-02T17:00:00Z' }),
      pod({ name: 'deleting', nodeName: 'node-del', phase: 'Running', deleting: true, createdAt: '2027-01-02T18:00:00Z' }),
    ],
  }), 'node-new');

  const deployment = loadOverlay('cn');
  const tolerations = [ { key: 'dedicated', operator: 'Equal', value: 'xpod', effect: 'NoSchedule' } ];
  deployment.spec.template.spec.tolerations = tolerations;
  const plan = buildPrepullPlan({
    deployment,
    pods: { items: [ pod({ nodeName: 'node-tainted' }) ] },
    targetImageReference: TARGET,
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  });

  assert.deepEqual(plan.job.spec.template.spec.tolerations, tolerations);
});

test('rejects tag-based images, invalid Kubernetes names, and malformed pull secrets', () => {
  const deployment = loadOverlay('cn');
  const pods = { items: [ pod() ] };

  assert.throws(() => buildPrepullPlan({
    deployment,
    pods,
    targetImageReference: 'ghcr.io/undefinedsco/xpod:latest',
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  }), /expected repository@sha256/);

  assert.throws(() => buildPrepullPlan({
    deployment,
    pods,
    targetImageReference: TARGET,
    jobName: 'INVALID_NAME',
    namespace: NAMESPACE,
  }), /malformed job name/);

  const badSecretDeployment = structuredClone(deployment);
  badSecretDeployment.spec.template.spec.imagePullSecrets = [ { name: 'BAD SECRET' } ];
  assert.throws(() => buildPrepullPlan({
    deployment: badSecretDeployment,
    pods,
    targetImageReference: TARGET,
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  }), /imagePullSecret name/);
});

test('omits target-deployment label when deployment metadata.name exceeds 63 characters', () => {
  const deployment = structuredClone(loadOverlay('cn'));
  deployment.metadata.name = 'a'.repeat(64);
  const plan = buildPrepullPlan({
    deployment,
    pods: { items: [ pod({ nodeName: 'node-long' }) ] },
    targetImageReference: TARGET,
    jobName: JOB_NAME,
    namespace: NAMESPACE,
  });

  assert.equal(plan.action, 'prepull');
  assert.equal(plan.job.metadata.labels['xpod.undefineds.co/target-deployment'], undefined);
  assert.equal(plan.job.spec.template.metadata.labels['xpod.undefineds.co/target-deployment'], undefined);
});

test('CLI reads JSON files and emits the pre-pull plan without leaking secrets', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-prepull-test-'));
  try {
    const deploymentPath = path.join(tempDir, 'deployment.json');
    const podsPath = path.join(tempDir, 'pods.json');
    fs.writeFileSync(deploymentPath, JSON.stringify(loadOverlay('cn')));
    fs.writeFileSync(podsPath, JSON.stringify({ items: [ pod({ nodeName: 'node-cli' }) ] }));

    const output = execFileSync(process.execPath, [
      helper,
      '--deployment-json', deploymentPath,
      '--pods-json', podsPath,
      '--target-image', TARGET,
      '--job-name', JOB_NAME,
      '--namespace', NAMESPACE,
    ], { encoding: 'utf8' });

    const plan = JSON.parse(output);
    assert.equal(plan.action, 'prepull');
    assert.equal(plan.nodeName, 'node-cli');
    assert.equal(plan.job.metadata.name, JOB_NAME);

    const failure = spawnSync(process.execPath, [
      helper,
      '--deployment-json', deploymentPath,
      '--pods-json', podsPath,
      '--target-image', 'ghcr.io/undefinedsco/xpod:0.4.64',
      '--job-name', JOB_NAME,
      '--namespace', NAMESPACE,
    ], { encoding: 'utf8' });
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /::error::production-prepull-job:/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

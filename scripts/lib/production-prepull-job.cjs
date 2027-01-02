'use strict';

// Builds a minimal, ephemeral Kubernetes Job manifest that pre-pulls an
// immutable target image digest onto the node currently running a Recreate
// Deployment, so the subsequent rollout does not spend downtime pulling.
// No business volumes, ConfigMaps, env vars, or Secret values are copied;
// only imagePullSecrets references (by name) and optional tolerations are
// reused from the live Deployment template.

const fs = require('node:fs');
const { targetDigest } = require('./production-deployment-pod.cjs');

const K8S_NAME_REGEX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const PREPULL_APP_LABEL = 'xpod-prepull';

function assertK8sName(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 63 || !K8S_NAME_REGEX.test(value)) {
    throw new Error(`malformed ${label}: expected a valid DNS-1123 label (<= 63 chars)`);
  }
  return value;
}

function selectActiveNodeName(pods) {
  if (!pods || typeof pods !== 'object' || !Array.isArray(pods.items)) {
    throw new Error('malformed pod list: items must be an array');
  }
  const candidates = pods.items
    .filter((pod) => pod && typeof pod === 'object')
    .filter((pod) => !pod.metadata?.deletionTimestamp)
    .filter((pod) => typeof pod.spec?.nodeName === 'string' && pod.spec.nodeName.trim().length > 0);

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((left, right) => {
    const leftRunning = left.status?.phase === 'Running' ? 1 : 0;
    const rightRunning = right.status?.phase === 'Running' ? 1 : 0;
    if (leftRunning !== rightRunning) {
      return rightRunning - leftRunning;
    }
    const leftTime = String(left.metadata?.creationTimestamp ?? '');
    const rightTime = String(right.metadata?.creationTimestamp ?? '');
    if (leftTime !== rightTime) {
      return leftTime < rightTime ? 1 : -1;
    }
    return 0;
  });

  return candidates[0].spec.nodeName.trim();
}

function extractImagePullSecrets(podSpec) {
  const raw = podSpec?.imagePullSecrets;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name.trim().length === 0) {
      throw new Error('malformed deployment: imagePullSecrets entries must have a non-empty name');
    }
    return { name: assertK8sName(entry.name.trim(), 'imagePullSecret name') };
  });
}

function buildSecurityContext(podSpec) {
  const source = podSpec?.securityContext;
  const runAsUser = Number.isInteger(source?.runAsUser) && source.runAsUser > 0 ? source.runAsUser : 1000;
  const runAsGroup = Number.isInteger(source?.runAsGroup) && source.runAsGroup > 0 ? source.runAsGroup : 1000;
  return {
    runAsNonRoot: true,
    runAsUser,
    runAsGroup,
    seccompProfile: { type: 'RuntimeDefault' },
  };
}

function buildPrepullPlan({ deployment, pods, targetImageReference, jobName, namespace }) {
  if (!deployment || typeof deployment !== 'object') {
    throw new Error('malformed deployment: expected an object');
  }
  const validatedJobName = assertK8sName(jobName, 'job name');
  const validatedNamespace = assertK8sName(namespace, 'namespace');
  targetDigest(targetImageReference);

  const strategyType = deployment.spec?.strategy?.type ?? 'RollingUpdate';
  if (strategyType !== 'Recreate') {
    return {
      action: 'skip',
      reason: `deployment strategy is ${strategyType}, not Recreate`,
    };
  }

  const nodeName = selectActiveNodeName(pods);
  if (!nodeName) {
    return {
      action: 'skip',
      reason: 'no scheduled non-terminating pod found for node pinning',
    };
  }

  const deploymentName = typeof deployment.metadata?.name === 'string'
    && deployment.metadata.name.length > 0
    && deployment.metadata.name.length <= 63
    && K8S_NAME_REGEX.test(deployment.metadata.name)
    ? deployment.metadata.name
    : undefined;
  const podSpec = deployment.spec?.template?.spec;
  if (!podSpec || typeof podSpec !== 'object') {
    throw new Error('malformed deployment: spec.template.spec must be an object');
  }

  const imagePullSecrets = extractImagePullSecrets(podSpec);
  const labels = {
    app: PREPULL_APP_LABEL,
    'app.kubernetes.io/part-of': 'xpod',
    ...(deploymentName ? { 'xpod.undefineds.co/target-deployment': deploymentName } : {}),
  };

  const jobPodSpec = {
    automountServiceAccountToken: false,
    restartPolicy: 'Never',
    nodeSelector: {
      'kubernetes.io/hostname': nodeName,
    },
    securityContext: buildSecurityContext(podSpec),
    ...(imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
    ...(Array.isArray(podSpec.tolerations) && podSpec.tolerations.length > 0
      ? { tolerations: podSpec.tolerations }
      : {}),
    containers: [
      {
        name: 'prepull',
        image: targetImageReference.trim(),
        imagePullPolicy: 'IfNotPresent',
        command: [ 'true' ],
        securityContext: {
          allowPrivilegeEscalation: false,
          capabilities: { drop: [ 'ALL' ] },
        },
        resources: {
          requests: {
            cpu: '10m',
            memory: '32Mi',
          },
          limits: {
            cpu: '100m',
            memory: '64Mi',
          },
        },
      },
    ],
  };

  return {
    action: 'prepull',
    nodeName,
    job: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: validatedJobName,
        namespace: validatedNamespace,
        labels,
      },
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: 300,
        ttlSecondsAfterFinished: 300,
        template: {
          metadata: { labels },
          spec: jobPodSpec,
        },
      },
    },
  };
}

function parseArgs(argv) {
  const options = {};
  const flags = {
    '--deployment-json': 'deploymentJson',
    '--pods-json': 'podsJson',
    '--target-image': 'targetImage',
    '--job-name': 'jobName',
    '--namespace': 'namespace',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const key = flags[arg];
    if (!key) {
      throw new Error(`unknown argument: ${arg}`);
    }
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`missing value for ${arg}`);
    }
    options[key] = value;
    index += 1;
  }
  return options;
}

function readJsonFile(filePath, label) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`malformed ${label}: not valid JSON (${error.message})`);
  }
}

function main(argv) {
  const options = parseArgs(argv);
  for (const [ flag, key ] of [
    [ '--deployment-json', 'deploymentJson' ],
    [ '--pods-json', 'podsJson' ],
    [ '--target-image', 'targetImage' ],
    [ '--job-name', 'jobName' ],
    [ '--namespace', 'namespace' ],
  ]) {
    if (!options[key]) {
      throw new Error(`${flag} is required`);
    }
  }
  const deployment = readJsonFile(options.deploymentJson, 'deployment');
  const pods = readJsonFile(options.podsJson, 'pod list');
  const plan = buildPrepullPlan({
    deployment,
    pods,
    targetImageReference: options.targetImage,
    jobName: options.jobName,
    namespace: options.namespace,
  });
  process.stdout.write(`${JSON.stringify(plan)}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`::error::production-prepull-job: ${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { buildPrepullPlan, selectActiveNodeName };

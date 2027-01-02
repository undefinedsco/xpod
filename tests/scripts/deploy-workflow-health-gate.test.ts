import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, parseDocument } from 'yaml';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../..');
const workflowPath = path.join(repoRoot, '.github/workflows/deploy.yml');

type Workflow = Record<string, any>;

async function loadWorkflowText(): Promise<string> {
  return readFile(workflowPath, 'utf8');
}

async function loadWorkflow(): Promise<Workflow> {
  return parseDocument(await loadWorkflowText()).toJSON() as Workflow;
}

function stepRuns(job: any): string[] {
  return (job.steps ?? [])
    .map((step: any) => step.run)
    .filter((run: unknown): run is string => typeof run === 'string');
}

function jobRunText(workflow: Workflow, jobName: string): string {
  return stepRuns(workflow.jobs[jobName]).join('\n');
}

function allRunText(workflow: Workflow): string {
  return Object.values(workflow.jobs ?? {})
    .flatMap((job: any) => stepRuns(job))
    .join('\n');
}

describe('production deployment workflow', () => {
  it('is reusable by digest and keeps manual recovery explicit without asynchronous release triggers', async () => {
    const workflow = await loadWorkflow();

    expect(workflow.on.workflow_run).toBeUndefined();
    expect(workflow.on.workflow_call.inputs).toMatchObject({
      version: {
        required: true,
        type: 'string',
      },
      'image-digest': {
        required: true,
        type: 'string',
      },
      environment: {
        required: true,
        type: 'string',
      },
    });
    expect(workflow.on.workflow_dispatch.inputs).toMatchObject({
      version: expect.objectContaining({ required: true }),
      'image-digest': expect.objectContaining({ required: true }),
      environment: expect.objectContaining({
        required: true,
        type: 'choice',
        options: [ 'all', 'co', 'cn' ],
      }),
    });
    expect(JSON.stringify(workflow.on.workflow_dispatch.inputs)).not.toContain('image-tag');
    expect(workflow.permissions).toEqual({
      contents: 'read',
      packages: 'read',
    });
  });

  it('uses separate .co and .cn production environments with reusable-call-friendly selectors', async () => {
    const workflow = await loadWorkflow();

    expect(Object.keys(workflow.jobs).sort()).toEqual([ 'deploy-cn', 'deploy-co', 'preflight' ]);
    expect(workflow.jobs.preflight.if).toBeUndefined();
    expect(workflow.jobs.preflight['runs-on']).toBe('ubuntu-latest');
    expect(workflow.jobs.preflight.environment).toBeUndefined();
    expect(workflow.jobs['deploy-co'].environment).toBe('co');
    expect(workflow.jobs['deploy-cn'].environment).toBe('cn');
    expect(workflow.jobs['deploy-co'].needs).toBe('preflight');
    expect(workflow.jobs['deploy-cn'].needs).toBe('preflight');
    expect(workflow.jobs['deploy-co'].concurrency).toEqual({
      group: 'deploy-co',
      'cancel-in-progress': false,
    });
    expect(workflow.jobs['deploy-cn'].concurrency).toEqual({
      group: 'deploy-cn',
      'cancel-in-progress': false,
    });
    expect(workflow.jobs['deploy-co'].if).toContain("inputs.environment == 'co'");
    expect(workflow.jobs['deploy-co'].if).toContain("github.event_name == 'workflow_dispatch'");
    expect(workflow.jobs['deploy-cn'].if).toContain("inputs.environment == 'cn'");
    expect(workflow.jobs['deploy-cn'].if).toContain("github.event_name == 'workflow_dispatch'");
  });

  it('validates all untrusted inputs and Kubernetes names through env-injected shell variables', async () => {
    const workflow = await loadWorkflow();
    const preflightRunText = jobRunText(workflow, 'preflight');
    const runText = allRunText(workflow);

    expect(preflightRunText).toContain("VERSION_REGEX='^[0-9]+\\.[0-9]+\\.[0-9]+$'");
    expect(preflightRunText).not.toContain('-[0-9A-Za-z.-]+');
    expect(preflightRunText).not.toContain('\\+[0-9A-Za-z.-]+');
    expect(preflightRunText).toContain('DIGEST_REGEX=');
    expect(preflightRunText).toContain('^sha256:[0-9a-f]{64}$');
    expect(preflightRunText).toContain('ENVIRONMENT_REGEX=');
    expect(preflightRunText).toContain('^(co|cn)$');
    expect(preflightRunText).toContain('environment=all is only allowed for manual workflow_dispatch recovery');
    expect(runText).toContain('K8S_NAME_REGEX=');
    expect(runText).toContain('SEALOS_NAMESPACE must be a valid Kubernetes name');
    expect(runText).not.toContain('${{ inputs.version }}');
    expect(runText).not.toContain('${{ inputs.image-digest }}');
    expect(runText).not.toContain('${{ inputs.environment }}');
    expect(runText).not.toContain('${{ github.ref');
  });

  it('promotes only the immutable image without overwriting the installed deployment profile', async () => {
    const workflow = await loadWorkflow();
    const workflowText = await loadWorkflowText();
    const runText = allRunText(workflow);

    expect(runText).toContain('docker manifest inspect "$TARGET_IMAGE"');
    expect(workflowText).toContain('TARGET_IMAGE: ghcr.io/undefinedsco/xpod@${{ inputs.image-digest }}');
    expect(runText).toContain('node scripts/lib/production-deployment-container.cjs --target-image "$TARGET_IMAGE"');
    expect(runText).not.toContain('containers[?(@.name=="xpod")]');
    expect(runText).toContain('previous_image=');
    expect(runText).toContain('PREVIOUS_IMAGE');
    expect(runText).toContain('kubectl -n "$SEALOS_NAMESPACE" set image deployment/${XPOD_DEPLOYMENT} "$service_container=$TARGET_IMAGE"');
    expect(runText).toContain('kubectl rollout status deployment/xpod-inngest');
    expect(runText).toContain('kubectl rollout status deployment/${XPOD_DEPLOYMENT}');
    expect(runText).not.toMatch(/set image deployment\/\$\{XPOD_DEPLOYMENT\}\s+["']?xpod=/);
    expect(runText).not.toContain('xpod:replace-me');
    expect(runText).not.toMatch(/kubectl\s+(?:-n\s+"\$SEALOS_NAMESPACE"\s+)?(?:apply|patch)\b/);
    const createCommands = runText.match(/kubectl[^\n]*\bcreate\b[^\n]*/g) ?? [];
    expect(createCommands).toEqual([ 'kubectl -n "$SEALOS_NAMESPACE" create -f "$job_file" > /dev/null; then' ]);
    const deleteCommands = runText.match(/kubectl[^\n]*\bdelete\b[^\n]*/g) ?? [];
    expect(deleteCommands).toEqual([
      'kubectl -n "$SEALOS_NAMESPACE" delete job "$prepull_job" --ignore-not-found --cascade=background --wait=false || true',
    ]);
    expect(runText).not.toContain('deploy/sealos/cloud/');
    expect(workflowText).not.toContain('APP_ENV_FILE');
    expect(workflowText).not.toContain('XPOD_RUNTIME_SECRET_NAME');
  });

  it('pre-pulls the .cn image digest before capturing or stopping the deployment and always cleans up', async () => {
    const workflow = await loadWorkflow();
    const cnSteps = workflow.jobs['deploy-cn'].steps as Array<Record<string, any>>;
    const prepullIndex = cnSteps.findIndex((step) => step.name === 'Pre-pull target image');
    const cleanupIndex = cnSteps.findIndex((step) => step.name === 'Clean up pre-pull job');
    const captureIndex = cnSteps.findIndex((step) => step.name === 'Capture previous deployment image');
    const deployIndex = cnSteps.findIndex((step) => step.name === 'Deploy digest image');

    expect(prepullIndex).toBeGreaterThan(-1);
    expect(cleanupIndex).toBe(prepullIndex + 1);
    expect(cleanupIndex).toBeLessThan(captureIndex);
    expect(captureIndex).toBeLessThan(deployIndex);

    const prepullRun = cnSteps[prepullIndex].run as string;
    expect(cnSteps[prepullIndex].env.PREPULL_JOB_NAME).toBe('xpod-cn-prepull-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(prepullRun).toContain('scripts/lib/production-prepull-job.cjs');
    expect(prepullRun.match(/umask 077/g)).toHaveLength(2);
    expect(prepullRun).toContain('::warning::Could not create pre-pull job/$PREPULL_JOB_NAME');
    expect(prepullRun).toContain('::warning::Transient failure reading pre-pull job/$PREPULL_JOB_NAME');
    expect(prepullRun).toContain('::warning::Timed out waiting for pre-pull job/$PREPULL_JOB_NAME');
    expect(prepullRun).toContain('::error::Pre-pull job/$PREPULL_JOB_NAME failed due to image/config error');
    expect(prepullRun).toContain('::error::Pre-pull job/$PREPULL_JOB_NAME encountered $pull_error');
    expect(cnSteps[cleanupIndex].if).toBe('always()');
    expect(cnSteps[cleanupIndex].run).toContain('delete job "$prepull_job" --ignore-not-found');
    expect(workflow.jobs['deploy-co'].steps.some((step: any) => step.name === 'Pre-pull target image')).toBe(false);
  });

  it('gates success on public, Kubernetes, digest, and direct pod health checks for both domains', async () => {
    const workflow = await loadWorkflow();
    const runText = allRunText(workflow);

    expect(Object.values(workflow.jobs).flatMap((job: any) => job.steps ?? [])
      .filter((step: any) => step.name === 'Verify production gates')).toHaveLength(2);
    expect(workflow.jobs['deploy-co'].env.PUBLIC_BASE_URL).toBe('https://id.undefineds.co');
    expect(workflow.jobs['deploy-cn'].env.PUBLIC_BASE_URL).toBe('https://id.undefineds.cn');
    expect(runText).toContain('service_url="$PUBLIC_BASE_URL/service/status"');
    expect(runText.match(/all\(\.status == "running"\)/g)).toHaveLength(2);
    expect(runText.match(/\(map\(\.name\) \| sort\) == \["api", "css"\]/g)).toHaveLength(2);
    expect(runText).toContain('oidc_url="$PUBLIC_BASE_URL/.well-known/openid-configuration"');
    expect(runText).toContain('dashboard_url="$PUBLIC_BASE_URL/dashboard/"');
    expect(runText).toContain('settings_url="$PUBLIC_BASE_URL/settings/"');
    expect(runText).toContain('protected_settings_url="$PUBLIC_BASE_URL/api/pod/settings/status"');
    expect(runText).toContain('dashboard.html');
    expect(runText).toContain('settings.html');
    expect(runText).toContain('<!doctype html\\|<html');
    expect(runText).toContain('settings did not return HTML');
    expect(runText).toContain('expected_status "$protected_settings_url" 401');
    expect(runText).not.toContain('expected_status "$settings_url" 401');
    expect(runText).not.toContain('/settings/api/providers');
    expect(runText).toContain('.spec.template.spec.containers[] | select(.name == $name) | .image');
    expect(runText).toContain('imageID');
    expect(runText).toContain('service/status');
    expect(runText).toContain('kubectl -n "$SEALOS_NAMESPACE" exec "$ready_pod" -c "$service_container"');
  });

  it('rolls back to the captured previous image only on failure and dumps non-secret diagnostics', async () => {
    const workflow = await loadWorkflow();
    const runText = allRunText(workflow);

    for (const job of [ workflow.jobs['deploy-co'], workflow.jobs['deploy-cn'] ]) {
      const rollback = job.steps.find((step: any) => step.name === 'Rollback on failure');
      const diagnostics = job.steps.find((step: any) => step.name === 'Dump diagnostics on failure');
      expect(rollback.if).toBe('failure()');
      expect(diagnostics.if).toBe('failure()');
      expect(rollback.run).toContain('PREVIOUS_IMAGE="$(cat "$RUNNER_TEMP/xpod-previous-image")"');
      expect(rollback.run).toContain('No previous image was captured; skipping rollback');
      expect(rollback.run).toContain('kubectl -n "$SEALOS_NAMESPACE" set image deployment/${XPOD_DEPLOYMENT} "$service_container=$PREVIOUS_IMAGE"');
      expect(rollback.run).toContain('kubectl rollout status deployment/${XPOD_DEPLOYMENT}');
      expect(diagnostics.run).toContain('--previous');
      expect(diagnostics.run).toContain('get deployment "$XPOD_DEPLOYMENT"');
      expect(diagnostics.run).toContain('describe deployment "$XPOD_DEPLOYMENT"');
      expect(diagnostics.run).toContain('logs -l app=$XPOD_DEPLOYMENT');
      expect(diagnostics.run).not.toContain('get secret');
      expect(diagnostics.run).not.toContain('describe secret');
    }
    expect(runText).not.toMatch(/cat\s+["']?\$APP_ENV_FILE/);
  });

  it('derives the single service container from the deployed manifest instead of a fixed name', async () => {
    const workflowText = await loadWorkflowText();
    const runText = allRunText(await loadWorkflow());

    expect(workflowText).toContain('scripts/lib/production-deployment-container.cjs');
    expect(runText).toContain('--target-image "$TARGET_IMAGE"');
    expect(runText).not.toContain('containers[?(@.name=="xpod")]');
    expect(runText).not.toContain('-c xpod ');

    const target = `ghcr.io/undefinedsco/xpod@sha256:${'a'.repeat(64)}`;
    const helper = path.join(repoRoot, 'scripts/lib/production-deployment-container.cjs');
    const cases: Array<[ string, string ]> = [
      [ 'co', 'xpod-co' ],
      [ 'cn', 'xpod' ],
    ];
    for (const [ env, container ] of cases) {
      const manifest = parse(await readFile(
        path.join(repoRoot, `deploy/sealos/cloud/overlays/${env}/deployment.yaml`),
        'utf8',
      ));
      expect(manifest.spec.template.spec.containers[0].name).toBe(container);
      const output = execFileSync(process.execPath, [ helper, '--target-image', target ], {
        input: JSON.stringify(manifest),
        encoding: 'utf8',
      });
      const selection = JSON.parse(output);
      expect(selection.serviceContainer).toBe(container);
      expect(selection.previousImage).toBe(manifest.spec.template.spec.containers[0].image);
    }
  });
});

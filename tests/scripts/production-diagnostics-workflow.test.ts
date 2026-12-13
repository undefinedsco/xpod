import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('production diagnostics workflow', () => {
  it('captures pod state and previous container logs without mutating the cluster', async () => {
    const workflow = await readFile(new URL('../../.github/workflows/diagnose-production.yml', import.meta.url), 'utf8');

    expect(workflow).toContain('kubectl -n "$SEALOS_NAMESPACE" get deploy,rs,pods -o wide');
    expect(workflow).toContain('--previous');
    expect(workflow).not.toContain('kubectl apply');
    // The diagnosis job itself never mutates; only the opt-in restart job may.
    const diagnose = workflow.slice(workflow.indexOf('  diagnose:'), workflow.indexOf('  restart:\n    name:'));
    expect(diagnose).not.toMatch(/rollout|set image|delete|scale/u);
  });

  it('restarts only on explicit request, after diagnosis, without changing image or config', async () => {
    const workflow = await readFile(new URL('../../.github/workflows/diagnose-production.yml', import.meta.url), 'utf8');
    expect(workflow).toContain("default: false");
    const restart = workflow.slice(workflow.indexOf('  restart:\n    name:'));
    expect(restart).toContain('if: ${{ inputs.restart }}');
    expect(restart).toContain('needs: diagnose');
    expect(restart).toContain('rollout restart "deployment/$XPOD_DEPLOYMENT"');
    expect(restart).toContain('rollout status');
    expect(restart).not.toMatch(/set image|kubectl apply|delete|scale|patch/u);
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildCodeGateEvidenceRecord,
  isPathWithinOwnedPaths,
  runDeterministicCodeGate,
} from '../../../src/api/runs/DeterministicCodeGate';
import {
  defaultSwarmTierRegistry,
  resolveSwarmWorkerToolPolicy,
  SwarmTierRegistry,
} from '../../../src/api/runs/SwarmTierPolicy';

describe('SwarmTierPolicy', () => {
  it('resolves deepseek and hydrogen tiers declaratively from available Pod/Gateway models', () => {
    const available = ['openai/gpt-5', 'opencode-go/deepseek-v4.1-flash', 'google/gemini-2.5-flash'];
    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'deepseek',
      availableModels: available,
    })).toEqual({
      model: 'opencode-go/deepseek-v4.1-flash',
      matchedBy: 'tier',
      tier: 'deepseek',
    });

    expect(defaultSwarmTierRegistry.resolveModel({
      tier: 'hydrogen',
      availableModels: available,
    })).toEqual({
      model: 'google/gemini-2.5-flash',
      matchedBy: 'tier',
      tier: 'hydrogen',
    });

    // Supports explicit model override and custom registered tiers.
    const custom = new SwarmTierRegistry();
    custom.register({ id: 'local-coder', description: 'Local Ollama', modelMatchers: ['qwen2.5-coder'] });
    expect(custom.resolveModel({
      tier: 'local-coder',
      availableModels: ['ollama/qwen2.5-coder:32b', 'opencode-go/deepseek-v4.1-flash'],
    })).toEqual({
      model: 'ollama/qwen2.5-coder:32b',
      matchedBy: 'tier',
      tier: 'local-coder',
    });
  });

  it('enforces read-only tool boundaries for verifier and scout roles', () => {
    const builder = resolveSwarmWorkerToolPolicy({ swarmRole: 'builder' });
    expect(builder.readOnly).toBe(false);
    expect(builder.disallowedTools).toEqual([]);
    expect(builder.defaultTier).toBe('deepseek');

    const verifier = resolveSwarmWorkerToolPolicy({ swarmRole: 'verifier', disallowedTools: ['bash'] });
    expect(verifier.readOnly).toBe(true);
    expect(verifier.disallowedTools).toContain('write');
    expect(verifier.disallowedTools).toContain('edit');
    expect(verifier.disallowedTools).toContain('bash');
    expect(verifier.defaultTier).toBe('hydrogen');

    const scout = resolveSwarmWorkerToolPolicy({ swarmRole: 'scout' });
    expect(scout.readOnly).toBe(true);
    expect(scout.disallowedTools).toContain('patch');
  });
});

describe('DeterministicCodeGate', () => {
  it('validates ownedPaths boundaries and rejects traversal or out-of-scope edits', () => {
    expect(isPathWithinOwnedPaths('src/api/runs/foo.ts', ['src/api/runs'])).toBe(true);
    expect(isPathWithinOwnedPaths('src/api/runs-extra/foo.ts', ['src/api/runs'])).toBe(false);
    expect(isPathWithinOwnedPaths('../secrets.env', ['src/api/runs'])).toBe(false);
  });

  it('fails closed when a worker edits outside ownedPaths or produces an empty diff', async () => {
    const outOfScope = await runDeterministicCodeGate({
      workspaceDir: '/tmp/fake-workspace',
      ownedPaths: ['src/api/runs'],
      requireNonEmptyDiff: true,
      listChangedFiles: async () => ['src/api/runs/NewFile.ts', 'package.json'],
    });
    expect(outOfScope.passed).toBe(false);
    expect(outOfScope.checks.find((c) => c.id === 'owned-paths-boundary')).toMatchObject({
      passed: false,
      violations: ['package.json'],
    });

    const emptyDiff = await runDeterministicCodeGate({
      workspaceDir: '/tmp/fake-workspace',
      ownedPaths: ['src/api/runs'],
      requireNonEmptyDiff: true,
      listChangedFiles: async () => [],
    });
    expect(emptyDiff.passed).toBe(false);
    expect(emptyDiff.checks.find((c) => c.id === 'non-empty-diff')?.passed).toBe(false);
  });

  it('executes deterministic commands and maps results into machine-verifiable Evidence', async () => {
    const report = await runDeterministicCodeGate({
      workspaceDir: '/tmp/fake-workspace',
      ownedPaths: ['src/api/runs'],
      requireNonEmptyDiff: true,
      listChangedFiles: async () => ['src/api/runs/SwarmTierPolicy.ts'],
      commands: [
        { id: 'typecheck', command: 'bun', args: ['run', 'build:ts'] },
        { id: 'unit-tests', command: 'bunx', args: ['vitest', 'run', 'tests/api/runs/SwarmAndCodeGate.test.ts'] },
      ],
      runCommand: async (spec) => {
        if (spec.id === 'typecheck') return { exitCode: 0, stdout: 'tsc ok', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'AssertionError: expected true to be false' };
      },
    });

    expect(report.passed).toBe(false);
    expect(report.checks).toHaveLength(4);
    expect(report.checks[2]).toMatchObject({ id: 'typecheck', passed: true, exitCode: 0 });
    expect(report.checks[3]).toMatchObject({ id: 'unit-tests', passed: false, exitCode: 1 });

    const evidence = buildCodeGateEvidenceRecord(report, {
      id: 'evidence/2026/12/10/evidence.ttl#ev_gate_1',
      runId: 'task/t1/runs.ttl#run_1',
      taskId: 'index.ttl#t1',
      createdAt: new Date(1_700_000_000_000),
    });
    expect(evidence.source).toBe('deterministic_code_gate');
    expect(evidence.outcome).toBe('failed');
    expect(evidence.summary).toContain('unit-tests');
    expect(evidence.summary).toContain('AssertionError');
  });
});

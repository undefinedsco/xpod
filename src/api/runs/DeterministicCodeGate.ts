import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { EvidenceKind } from '../chatkit/schema';
import type { EvidenceRecordData } from '../chatkit/store';

const execFileAsync = promisify(execFile);

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_EXCERPT_CHARS = 2_000;

export interface CodeGateCheckResult {
  readonly id: string;
  readonly kind: 'owned-paths-boundary' | 'non-empty-diff' | 'command' | 'custom';
  readonly passed: boolean;
  readonly durationMs: number;
  readonly exitCode?: number;
  readonly summary: string;
  readonly violations?: readonly string[];
  readonly outputExcerpt?: string;
}

export interface CodeGateCommandSpec {
  readonly id: string;
  /** Executable path or binary name (never passed through a shell). */
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}

export interface CodeGateContext {
  readonly workspaceDir: string;
  readonly ownedPaths?: readonly string[];
  readonly changedFiles?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface CodeGatePlugin {
  readonly id: string;
  run(context: CodeGateContext): Promise<CodeGateCheckResult>;
}

export interface RunCodeGateInput {
  readonly workspaceDir: string;
  readonly ownedPaths?: readonly string[];
  readonly requireNonEmptyDiff?: boolean;
  readonly commands?: readonly CodeGateCommandSpec[];
  readonly extraChecks?: readonly CodeGatePlugin[];
  /** Optional override for git changed files discovery (useful in unit tests). */
  readonly listChangedFiles?: (workspaceDir: string) => Promise<readonly string[]>;
  /** Optional override for command execution (useful in unit tests). */
  readonly runCommand?: (
    spec: CodeGateCommandSpec,
    workspaceDir: string,
    signal?: AbortSignal,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readonly signal?: AbortSignal;
}

export interface CodeGateReport {
  readonly passed: boolean;
  readonly durationMs: number;
  readonly changedFiles: readonly string[];
  readonly checks: readonly CodeGateCheckResult[];
  readonly summary: string;
}

function normalizeRelativePosixPath(raw: string): string {
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/').trim()).replace(/^\/+/, '').replace(/\/+$/, '');
  return normalized === '.' ? '' : normalized;
}

export function isPathWithinOwnedPaths(filePath: string, ownedPaths: readonly string[]): boolean {
  const target = normalizeRelativePosixPath(filePath);
  if (!target || target === '..' || target.startsWith('../')) {
    return false;
  }
  for (const rawOwned of ownedPaths) {
    const owned = normalizeRelativePosixPath(rawOwned);
    if (!owned) return true;
    if (target === owned || target.startsWith(`${owned}/`)) {
      return true;
    }
  }
  return false;
}

function truncateExcerpt(raw: string, limit = MAX_OUTPUT_EXCERPT_CHARS): string {
  const cleaned = raw.trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit)}\n... [truncated ${cleaned.length - limit} chars]`;
}

export async function listGitChangedFiles(workspaceDir: string): Promise<string[]> {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-uall'], {
    cwd: workspaceDir,
    maxBuffer: 4 * 1024 * 1024,
  });
  const files = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    // Handle renames: "old/path -> new/path"
    const parts = rawPath.split(' -> ');
    for (const part of parts) {
      const cleaned = part.replace(/^"|"$/g, '').trim();
      if (cleaned) files.add(normalizeRelativePosixPath(cleaned));
    }
  }
  return [...files].sort();
}

async function defaultRunCommand(
  spec: CodeGateCommandSpec,
  workspaceDir: string,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(spec.command, [...spec.args], {
      cwd: workspaceDir,
      timeout: spec.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    return { exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof err.code === 'number' ? err.code : 1;
    return {
      exitCode,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? ''),
    };
  }
}

/**
 * Deterministic host-side verification gate (`code` layer).
 *
 * Runs AFTER a Worker exits and NEVER relies on Worker LLM self-reports.
 * Verifies owned-path boundaries, non-empty diff expectations, and deterministic
 * build/typecheck/test commands, producing machine-verifiable Evidence.
 */
export async function runDeterministicCodeGate(input: RunCodeGateInput): Promise<CodeGateReport> {
  const startedAt = Date.now();
  const checks: CodeGateCheckResult[] = [];
  const listFiles = input.listChangedFiles ?? listGitChangedFiles;
  const runCmd = input.runCommand ?? defaultRunCommand;

  const needsGitFiles = Boolean((input.ownedPaths && input.ownedPaths.length > 0) || input.requireNonEmptyDiff);
  let changedFiles: string[] = [];
  if (needsGitFiles) {
    changedFiles = [...(await listFiles(input.workspaceDir))].map(normalizeRelativePosixPath).filter(Boolean);
  }

  // 1. Owned-paths boundary check (fail closed if any changed file escapes declared ownedPaths).
  if (input.ownedPaths && input.ownedPaths.length > 0) {
    const checkStart = Date.now();
    const violations = changedFiles.filter((file) => !isPathWithinOwnedPaths(file, input.ownedPaths!));
    checks.push({
      id: 'owned-paths-boundary',
      kind: 'owned-paths-boundary',
      passed: violations.length === 0,
      durationMs: Date.now() - checkStart,
      summary: violations.length === 0
        ? `All ${changedFiles.length} changed file(s) stayed within ownedPaths.`
        : `${violations.length} file(s) modified outside ownedPaths: ${violations.slice(0, 5).join(', ')}`,
      ...(violations.length > 0 ? { violations } : {}),
    });
  }

  // 2. Non-empty diff check (catches hallucinated zero-diff completions from builders).
  if (input.requireNonEmptyDiff) {
    const checkStart = Date.now();
    const passed = changedFiles.length > 0;
    checks.push({
      id: 'non-empty-diff',
      kind: 'non-empty-diff',
      passed,
      durationMs: Date.now() - checkStart,
      summary: passed
        ? `Workspace contains ${changedFiles.length} changed file(s).`
        : 'Expected workspace changes from builder, but git diff is empty.',
    });
  }

  // 3. Deterministic command checks (typecheck / unit tests / lint).
  for (const spec of input.commands ?? []) {
    const checkStart = Date.now();
    const result = await runCmd(spec, input.workspaceDir, input.signal);
    const passed = result.exitCode === 0;
    const combined = [result.stderr, result.stdout].filter(Boolean).join('\n');
    checks.push({
      id: spec.id,
      kind: 'command',
      passed,
      durationMs: Date.now() - checkStart,
      exitCode: result.exitCode,
      summary: passed
        ? `Command "${spec.id}" exited with code 0.`
        : `Command "${spec.id}" failed with exit code ${result.exitCode}.`,
      ...(combined.trim() ? { outputExcerpt: truncateExcerpt(combined) } : {}),
    });
  }

  // 4. Custom pluggable deterministic checks.
  for (const plugin of input.extraChecks ?? []) {
    const result = await plugin.run({
      workspaceDir: input.workspaceDir,
      ownedPaths: input.ownedPaths,
      changedFiles,
      signal: input.signal,
    });
    checks.push(result);
  }

  const passed = checks.every((check) => check.passed);
  const failedIds = checks.filter((check) => !check.passed).map((check) => check.id);
  const summary = passed
    ? `Deterministic code gate passed (${checks.length} check(s)).`
    : `Deterministic code gate failed (${failedIds.join(', ')}).`;

  return {
    passed,
    durationMs: Date.now() - startedAt,
    changedFiles,
    checks,
    summary,
  };
}

/**
 * Convert a DeterministicCodeGate report into a Pod Evidence record payload
 * ready for `store.saveEvidence(...)`.
 */
export function buildCodeGateEvidenceRecord(
  report: CodeGateReport,
  refs: { id: string; runId: string; taskId?: string; about?: string; createdAt?: Date },
): EvidenceRecordData {
  const details = report.checks.map((c) => ({
    id: c.id,
    kind: c.kind,
    passed: c.passed,
    exitCode: c.exitCode,
    durationMs: c.durationMs,
    summary: c.summary,
    ...(c.violations ? { violations: c.violations } : {}),
    ...(c.outputExcerpt ? { outputExcerpt: c.outputExcerpt } : {}),
  }));
  return {
    id: refs.id,
    about: refs.about ?? refs.runId,
    run: refs.runId,
    ...(refs.taskId ? { task: refs.taskId } : {}),
    evidenceKind: EvidenceKind.TEST,
    summary: `${report.summary}\n${JSON.stringify({ passed: report.passed, changedFiles: report.changedFiles, checks: details })}`,
    source: 'deterministic_code_gate',
    outcome: report.passed ? 'passed' : 'failed',
    metadata: {
      passed: report.passed,
      changedFiles: [...report.changedFiles],
      checks: details,
    },
    createdAt: refs.createdAt ?? new Date(),
  };
}

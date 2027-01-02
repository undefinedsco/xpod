import { resolvePerHarnessScanLimit, resolveScanLimit } from './fs-utils.js';
import { sanitizeSessionSummary } from './redaction.js';
import { AntigravitySessionScanner } from './scanners/antigravity.js';
import { ClaudeCodeSessionScanner } from './scanners/claude-code.js';
import { CodexSessionScanner } from './scanners/codex.js';
import { OpenCodeSessionScanner } from './scanners/opencode.js';
import { PiSessionScanner } from './scanners/pi.js';
import type {
  HostHarnessFindSessionOptions,
  HostHarnessScanOptions,
  HostHarnessScanReport,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from './types.js';

function normalizeHarnessId(id: string): string {
  return id.trim().toLowerCase();
}

function parseUpdatedAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareUpdatedAtDesc(
  a: Pick<HostHarnessSessionSummary, 'updatedAt'>,
  b: Pick<HostHarnessSessionSummary, 'updatedAt'>,
): number {
  return parseUpdatedAtMs(b.updatedAt) - parseUpdatedAtMs(a.updatedAt);
}

export class HostHarnessScannerRegistry {
  private readonly scanners = new Map<string, HostHarnessSessionScanner>();

  register(scanner: HostHarnessSessionScanner): this {
    this.scanners.set(normalizeHarnessId(scanner.id), scanner);
    return this;
  }

  get(id: string): HostHarnessSessionScanner | undefined {
    return this.scanners.get(normalizeHarnessId(id));
  }

  list(): HostHarnessSessionScanner[] {
    return [...this.scanners.values()];
  }

  async scanWithReport(options: HostHarnessScanOptions = {}): Promise<HostHarnessScanReport> {
    const requestedRaw = options.harnessIds?.map((id) => normalizeHarnessId(id)).filter(Boolean);
    const requested = requestedRaw && requestedRaw.length > 0 ? [...new Set(requestedRaw)] : undefined;
    const activeScanners = requested
      ? requested
          .map((id) => this.scanners.get(id))
          .filter((scanner): scanner is HostHarnessSessionScanner => scanner !== undefined)
      : this.list();

    if (activeScanners.length === 0) {
      return {
        sessions: [],
        completeHarnesses: [],
        truncatedHarnesses: [],
        failedHarnesses: [],
      };
    }

    const limit = resolveScanLimit(options);
    const hasExplicitPerHarnessLimit = typeof options.perHarnessLimit === 'number'
      && Number.isFinite(options.perHarnessLimit)
      && options.perHarnessLimit > 0;
    const perHarnessCap = hasExplicitPerHarnessLimit
      ? resolvePerHarnessScanLimit(options)
      : (activeScanners.length > 1 ? Math.min(limit, resolvePerHarnessScanLimit(options)) : limit);

    const outcomes = await Promise.all(
      activeScanners.map(async (scanner) => {
        const harnessId = normalizeHarnessId(scanner.id);
        try {
          const items = await scanner.scan(options);
          return { harnessId, items, failed: false as const };
        } catch {
          return { harnessId, items: [] as HostHarnessSessionSummary[], failed: true as const };
        }
      }),
    );

    const failedHarnesses: string[] = [];
    const truncatedSet = new Set<string>();
    const candidateCompleteCounts = new Map<string, number>();
    const nonEmptyBatches: Array<{ harnessId: string; items: HostHarnessSessionSummary[] }> = [];

    for (const outcome of outcomes) {
      if (outcome.failed) {
        failedHarnesses.push(outcome.harnessId);
        continue;
      }
      if (outcome.items.length >= perHarnessCap) {
        truncatedSet.add(outcome.harnessId);
      } else {
        candidateCompleteCounts.set(outcome.harnessId, outcome.items.length);
      }
      if (outcome.items.length > 0) {
        nonEmptyBatches.push({
          harnessId: outcome.harnessId,
          items: [...outcome.items].sort(compareUpdatedAtDesc).slice(0, perHarnessCap),
        });
      }
    }

    nonEmptyBatches.sort((a, b) => compareUpdatedAtDesc(a.items[0]!, b.items[0]!));

    const maxChars = options.maxMessageChars;
    const selected: HostHarnessSessionSummary[] = [];
    const selectedCountByHarness = new Map<string, number>();
    const pushSelected = (harnessId: string, session: HostHarnessSessionSummary): void => {
      selected.push(session);
      selectedCountByHarness.set(harnessId, (selectedCountByHarness.get(harnessId) ?? 0) + 1);
    };

    if (nonEmptyBatches.length === 1) {
      const only = nonEmptyBatches[0]!;
      for (const session of only.items.slice(0, limit)) {
        pushSelected(only.harnessId, session);
      }
    } else if (nonEmptyBatches.length > 1) {
      const cursors = nonEmptyBatches.map(() => 0);
      while (selected.length < limit) {
        let pickedAny = false;
        for (let i = 0; i < nonEmptyBatches.length && selected.length < limit; i += 1) {
          const cursor = cursors[i]!;
          const batch = nonEmptyBatches[i]!;
          if (cursor < batch.items.length) {
            pushSelected(batch.harnessId, batch.items[cursor]!);
            cursors[i] = cursor + 1;
            pickedAny = true;
          }
        }
        if (!pickedAny) break;
      }
      selected.sort(compareUpdatedAtDesc);
    }

    const completeHarnesses: string[] = [];
    for (const [harnessId, rawCount] of candidateCompleteCounts.entries()) {
      const keptCount = selectedCountByHarness.get(harnessId) ?? 0;
      if (keptCount < rawCount) {
        truncatedSet.add(harnessId);
      } else {
        completeHarnesses.push(harnessId);
      }
    }

    return {
      sessions: selected.map((session) => sanitizeSessionSummary(session, maxChars)),
      completeHarnesses,
      truncatedHarnesses: [...truncatedSet],
      failedHarnesses,
    };
  }

  async findSession(options: HostHarnessFindSessionOptions): Promise<HostHarnessSessionSummary | null> {
    const { harnessId, nativeSessionId, ...scanOptions } = options;
    const normalizedHarnessId = normalizeHarnessId(harnessId);
    const targetId = nativeSessionId.trim();
    if (!normalizedHarnessId || !targetId) {
      return null;
    }
    const scanner = this.get(normalizedHarnessId);
    if (!scanner) {
      return null;
    }

    const baseOptions: HostHarnessScanOptions = {
      ...scanOptions,
      harnessIds: [normalizedHarnessId],
      nativeSessionId: targetId,
    };
    const matchesTarget = (session: HostHarnessSessionSummary): boolean => (
      normalizeHarnessId(session.harnessId) === normalizedHarnessId
      && session.nativeSessionId === targetId
    );

    const firstPass = await scanner.scan({ ...baseOptions, limit: 1 });
    const exactMatch = firstPass.find(matchesTarget);
    if (exactMatch) {
      return sanitizeSessionSummary(exactMatch, options.maxMessageChars);
    }

    // Defense-in-depth for custom/third-party scanners that ignore nativeSessionId
    // and only honor limit: 1, returning an unrelated newer session.
    if (firstPass.length > 0) {
      const fallbackPass = await scanner.scan({ ...baseOptions, limit: 200 });
      const fallbackMatch = fallbackPass.find(matchesTarget);
      return fallbackMatch ? sanitizeSessionSummary(fallbackMatch, options.maxMessageChars) : null;
    }

    return null;
  }

  async scan(options: HostHarnessScanOptions = {}): Promise<HostHarnessSessionSummary[]> {
    const report = await this.scanWithReport(options);
    return report.sessions;
  }
}

export function createDefaultHostHarnessRegistry(): HostHarnessScannerRegistry {
  return new HostHarnessScannerRegistry()
    .register(new ClaudeCodeSessionScanner())
    .register(new CodexSessionScanner())
    .register(new AntigravitySessionScanner())
    .register(new OpenCodeSessionScanner())
    .register(new PiSessionScanner());
}

export const createDefaultScannerRegistry = createDefaultHostHarnessRegistry;

import { resolvePerHarnessScanLimit, resolveScanLimit } from './fs-utils.js';
import { sanitizeSessionSummary } from './redaction.js';
import { AntigravitySessionScanner } from './scanners/antigravity.js';
import { ClaudeCodeSessionScanner } from './scanners/claude-code.js';
import { CodexSessionScanner } from './scanners/codex.js';
import { OpenCodeSessionScanner } from './scanners/opencode.js';
import { PiSessionScanner } from './scanners/pi.js';
import type {
  HostHarnessScanOptions,
  HostHarnessSessionScanner,
  HostHarnessSessionSummary,
} from './types.js';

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
    this.scanners.set(scanner.id, scanner);
    return this;
  }

  get(id: string): HostHarnessSessionScanner | undefined {
    return this.scanners.get(id);
  }

  list(): HostHarnessSessionScanner[] {
    return [...this.scanners.values()];
  }

  async scan(options: HostHarnessScanOptions = {}): Promise<HostHarnessSessionSummary[]> {
    const requested = options.harnessIds?.map((id) => id.trim()).filter(Boolean);
    const activeScanners = requested && requested.length > 0
      ? requested
          .map((id) => this.scanners.get(id))
          .filter((scanner): scanner is HostHarnessSessionScanner => scanner !== undefined)
      : this.list();

    if (activeScanners.length === 0) return [];

    const batches = await Promise.all(
      activeScanners.map(async (scanner) => {
        try {
          return await scanner.scan(options);
        } catch {
          return [];
        }
      }),
    );

    const limit = resolveScanLimit(options);
    const hasExplicitPerHarnessLimit = typeof options.perHarnessLimit === 'number'
      && Number.isFinite(options.perHarnessLimit)
      && options.perHarnessLimit > 0;
    const perHarnessCap = hasExplicitPerHarnessLimit
      ? resolvePerHarnessScanLimit(options)
      : (activeScanners.length > 1 ? Math.min(limit, resolvePerHarnessScanLimit(options)) : limit);
    const maxChars = options.maxMessageChars;
    const nonEmptyBatches = batches
      .filter((batch) => batch.length > 0)
      .map((batch) => [...batch].sort(compareUpdatedAtDesc).slice(0, perHarnessCap))
      .sort((a, b) => compareUpdatedAtDesc(a[0]!, b[0]!));

    const selected: HostHarnessSessionSummary[] = [];
    if (nonEmptyBatches.length === 1) {
      selected.push(...nonEmptyBatches[0]!.slice(0, limit));
    } else if (nonEmptyBatches.length > 1) {
      const cursors = nonEmptyBatches.map(() => 0);
      while (selected.length < limit) {
        let pickedAny = false;
        for (let i = 0; i < nonEmptyBatches.length && selected.length < limit; i += 1) {
          const cursor = cursors[i]!;
          const batch = nonEmptyBatches[i]!;
          if (cursor < batch.length) {
            selected.push(batch[cursor]!);
            cursors[i] = cursor + 1;
            pickedAny = true;
          }
        }
        if (!pickedAny) break;
      }
      selected.sort(compareUpdatedAtDesc);
    }

    return selected.map((session) => sanitizeSessionSummary(session, maxChars));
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

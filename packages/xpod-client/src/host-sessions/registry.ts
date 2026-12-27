import { resolveScanLimit } from './fs-utils.js';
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
    const maxChars = options.maxMessageChars;
    return batches
      .flat()
      .map((session) => sanitizeSessionSummary(session, maxChars))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit);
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

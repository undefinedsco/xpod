import path from 'node:path';
import {
  acquireModuleLibrary, acquireModuleLibraryFirstUse, MODULE_VERSION_PATTERN,
  type LibraryLease, type LibraryStore,
} from '../../runtime/capability-library';
import type { AgentExecutablePin } from './AgentProcessSupervisor';

/**
 * The optional verified Claude ACP library capability. Its artifact is a
 * library-only module: nothing here installs it at startup, selects it as a
 * service, or invokes the vendor CLI's login.
 */
export const CLAUDE_ACP_MODULE_ID = 'claude-acp';

/** The one reviewed adapter program name this module may point at. */
export const CLAUDE_ACP_ADAPTER_PROGRAM = 'claude-agent-acp';

const SHA256 = /^[0-9a-f]{64}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * The private, reviewed pin for one exact Claude ACP adapter artifact.
 *
 * `adapterSha256` is an immutable host-side fact from that review. It is never
 * derived from the library's exports or from the module manifest digest: the
 * library may only tell us where its adapter program is, not which bytes were
 * approved. The host supplies this reference; this leaf adapter does not read
 * host files or review storage itself.
 */
export interface ApprovedClaudeAcpReference {
  /** Exact `@undefineds.co/xpod-claude-acp-*` package version to read. */
  readonly packageVersion: string;
  /** Exact adapter version the module must report. */
  readonly adapterVersion: string;
  /** Lowercase hex SHA-256 of the reviewed adapter bytes. */
  readonly adapterSha256: string;
}

function reviewedText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
      value !== value.trim() || CONTROL.test(value)) {
    throw new Error(`Claude ACP ${label} is not exact reviewed text`);
  }
  return value;
}

/**
 * Validate and freeze the host's private reviewed reference before it can select
 * any module. This is deliberately a factory rather than a hardcoded constant:
 * the approved package version and adapter digest belong to the private review,
 * not to this source tree, and must never be invented here.
 */
export function approvedClaudeAcpReference(input: ApprovedClaudeAcpReference): ApprovedClaudeAcpReference {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Claude ACP approved reference must be an object');
  }
  const packageVersion = reviewedText(input.packageVersion, 'package version');
  if (!MODULE_VERSION_PATTERN.test(packageVersion)) {
    throw new Error('Claude ACP approved package version must be exact, not latest or a range');
  }
  const adapterVersion = reviewedText(input.adapterVersion, 'adapter version');
  const adapterSha256 = reviewedText(input.adapterSha256, 'adapter digest');
  if (!SHA256.test(adapterSha256)) {
    throw new Error('Claude ACP approved adapter digest must be a lowercase hex SHA-256');
  }
  return Object.freeze({ packageVersion, adapterVersion, adapterSha256 });
}

/** The exact exports the installed library must present for the reviewed adapter. */
interface ClaudeAcpModuleExports {
  readonly packageVersion: string;
  readonly adapterVersion: string;
  readonly adapterExecutable: string;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Claude ACP module did not export an adapter reference object');
  }
  return value as Record<string, unknown>;
}

function approvedExecutable(value: unknown): string {
  const executable = reviewedText(value, 'adapter executable');
  // String-only validation: the caller (Gateway supervisor) owns the real file
  // identity check. This leaf never stats, canonicalizes or opens host files.
  if (!path.isAbsolute(executable) || path.normalize(executable) !== executable ||
      path.basename(executable) !== CLAUDE_ACP_ADAPTER_PROGRAM) {
    throw new Error(`Claude ACP adapter executable must be an absolute ${CLAUDE_ACP_ADAPTER_PROGRAM} path`);
  }
  return executable;
}

/**
 * Read the installed adapter through the optional verified module library.
 *
 * `load` is the strict passive path: it only calls `acquireModuleLibrary`, so it
 * can reuse an already verified installation but can never download one.
 * `loadFirstUse` is the separate, explicitly opted-in first-use path and can
 * provision exactly the reviewed package version. Neither path starts a
 * process, logs in to Claude, or joins product startup.
 *
 * Each successful call returns the existing `LibraryLease` with a validated
 * `AgentExecutablePin` as its library. The caller owns that lease (and therefore
 * the module lifetime lock) until it closes it.
 */
export class InstalledClaudeAcpAdapter {
  /** The validated, frozen reference this adapter admits only. */
  public readonly reference: ApprovedClaudeAcpReference;

  constructor(reference: ApprovedClaudeAcpReference, private readonly store?: LibraryStore) {
    this.reference = approvedClaudeAcpReference(reference);
  }

  /** Strict passive read. Never provisions and never touches the network. */
  async load(): Promise<LibraryLease<AgentExecutablePin>> {
    return this.bind(await acquireModuleLibrary(CLAUDE_ACP_MODULE_ID, raw => raw, this.store));
  }

  /**
   * OPT-IN first authorized use of the optional Claude ACP module.
   *
   * The version is explicit and must be the exact reviewed package version;
   * `latest`, ranges and any other exact version are rejected before the
   * canonical first-use installer is called. The installer keeps its existing
   * SRI, identity, inventory and lifecycle-lock verification.
   */
  async loadFirstUse(options: {
    readonly packageVersion: string;
    /** Injected metadata/archive transport for the canonical installer. */
    readonly fetch?: typeof fetch;
    /** Caller-owned provisioning store; defaults to the store given here. */
    readonly store?: LibraryStore;
  }): Promise<LibraryLease<AgentExecutablePin>> {
    if (!options || typeof options !== 'object') {
      throw new Error('Claude ACP first use requires an exact package version');
    }
    const packageVersion = reviewedText(options.packageVersion, 'first-use package version');
    if (!MODULE_VERSION_PATTERN.test(packageVersion)) {
      throw new Error('Claude ACP first use requires an exact package version, not latest or a range');
    }
    if (packageVersion !== this.reference.packageVersion) {
      throw new Error('Claude ACP first use must use the approved package version');
    }
    const store = options.store ?? this.store;
    return this.bind(await acquireModuleLibraryFirstUse(CLAUDE_ACP_MODULE_ID, raw => raw, {
      version: packageVersion,
      ...(store === undefined ? {} : { store }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    }));
  }

  /**
   * Validate the verified exports and hold the lease only if every reviewed
   * field matches. A rejected export closes this caller's existing lease before
   * rethrowing, so a bad module never stays admitted through this handle.
   */
  private async bind(lease: LibraryLease<unknown>): Promise<LibraryLease<AgentExecutablePin>> {
    try {
      const exports = record(lease.library) as Partial<Record<keyof ClaudeAcpModuleExports, unknown>>;
      const packageVersion = reviewedText(exports.packageVersion, 'exported package version');
      if (packageVersion !== this.reference.packageVersion) {
        throw new Error('Claude ACP module package version is not the approved version');
      }
      const adapterVersion = reviewedText(exports.adapterVersion, 'exported adapter version');
      if (adapterVersion !== this.reference.adapterVersion) {
        throw new Error('Claude ACP module adapter version is not the approved version');
      }
      const executable = approvedExecutable(exports.adapterExecutable);
      // The digest deliberately comes from the private reviewed reference. A
      // library-provided digest, manifest digest or freshly hashed host file is
      // not an acceptable substitute for this approval.
      const pin: AgentExecutablePin = Object.freeze({ executable, sha256: this.reference.adapterSha256 });
      return { library: pin, close: () => lease.close() };
    } catch (error) {
      try {
        await lease.close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Claude ACP adapter admission and cleanup failed');
      }
      throw error;
    }
  }
}

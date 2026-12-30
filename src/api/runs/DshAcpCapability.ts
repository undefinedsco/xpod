/**
 * Reviewed DeepSeek Harness (dsh) ACP descriptor and capability probe.
 *
 * The reviewed release is a Node.js executable plus the pinned
 * `@deepseek-ai/dsh` entry file. Composition is always:
 *
 *   <node> <entry> --profile acp
 *   <node> <entry> --version
 *
 * The supervisor performs the digest comparison and OS sandboxing before every
 * launch; this module only describes and validates the program-owned inventory.
 * Installation and ACP negotiation never claim an account is authenticated or
 * that a real turn was verified.
 */
import fs from 'node:fs';
import path from 'node:path';
import { negotiateAcpCapabilities } from './AcpCapabilityNegotiation';
import type { AgentExecutableDescriptor, AgentExecutablePin, AgentProcessPolicy, AgentProcessSupervisor } from './AgentProcessSupervisor';
import {
  REQUIRED_ACP_CAPABILITIES, taskExecutorReasonForLaunchBlock,
  type ExternalAgentRuntimeCapability, type TaskExecutorReasonCode,
} from './AgentRuntimeTypes';

/** Stable, program-owned executable id used by the supervisor descriptor. */
const DSH_ACP_EXECUTABLE_ID = 'dsh-acp';

/** The reviewed entry must live at this package-relative location. */
const DSH_ENTRY_SUFFIX = '/node_modules/@deepseek-ai/dsh/lib/bin.js';

const DSH_PACKAGE_SUFFIX = '/@deepseek-ai/dsh/lib/bin.js';

/** The immutable inventory of a deployment-reviewed DeepSeek Harness release. */
export interface ReviewedDshAcpBundle {
  readonly node: AgentExecutablePin;
  readonly entry: AgentExecutablePin;
  readonly version: string;
}

function hasValidPins(bundle: ReviewedDshAcpBundle): boolean {
  return /^[0-9a-f]{64}$/u.test(bundle.node.sha256) &&
    /^[0-9a-f]{64}$/u.test(bundle.entry.sha256) &&
    Boolean(bundle.version.trim()) &&
    !/[\u0000-\u001f\u007f]/u.test(bundle.version);
}

function hasValidVersion(version: string): boolean {
  return typeof version === 'string' && version.trim() === version && version !== '' &&
    !/[\u0000-\u001f\u007f]/u.test(version);
}

/**
 * Build the only DeepSeek Harness descriptor this deployment may launch.
 *
 * Rejects relative paths, malformed digests, an empty or multi-line version,
 * an entry outside `node_modules/@deepseek-ai/dsh/lib/bin.js`, and a node/entry
 * pair that resolves to the same file. Digest comparison stays in the
 * supervisor and is deliberately not repeated here.
 */
export function dshAcpDescriptor(bundle: ReviewedDshAcpBundle): AgentExecutableDescriptor {
  const { node, entry, version } = bundle;
  if (!path.isAbsolute(node.executable) || !path.isAbsolute(entry.executable)) {
    throw new Error('Reviewed DeepSeek Harness ACP requires absolute node and entry paths');
  }
  if (!hasValidPins(bundle)) {
    throw new Error('Reviewed DeepSeek Harness ACP requires both executable digests and a version line');
  }
  if (!hasValidVersion(version)) {
    throw new Error('Reviewed DeepSeek Harness ACP requires a non-empty single-line version');
  }
  if (!entry.executable.endsWith(DSH_ENTRY_SUFFIX)) {
    throw new Error('Reviewed DeepSeek Harness ACP entry must be node_modules/@deepseek-ai/dsh/lib/bin.js');
  }
  const nodePath = fs.realpathSync.native(node.executable);
  const entryPath = fs.realpathSync.native(entry.executable);
  if (nodePath === entryPath) {
    throw new Error('Reviewed DeepSeek Harness ACP node and entry must resolve to distinct paths');
  }
  if (!entryPath.endsWith(DSH_ENTRY_SUFFIX)) {
    throw new Error('Reviewed DeepSeek Harness ACP entry must resolve inside node_modules/@deepseek-ai/dsh/lib/bin.js');
  }
  return {
    id: DSH_ACP_EXECUTABLE_ID,
    executable: nodePath,
    sha256: node.sha256,
    args: [ entryPath, '--profile', 'acp' ],
    version: { args: [ entryPath, '--version' ], expected: version },
    companions: [{ ...entry, executable: entryPath }],
  };
}

/**
 * The `node_modules` directory that contains the reviewed dsh entry, for a
 * read-only mount.
 *
 * The dependency files under this directory are mounted read-only, but they
 * are NOT covered by any digest in the approved review. Only the node binary
 * and the entry file are pinned and verified by the supervisor.
 */
export function dshDependencyRoot(descriptor: AgentExecutableDescriptor): string {
  const companions = descriptor.companions ?? [];
  if (companions.length !== 1) {
    throw new Error('Reviewed DeepSeek Harness ACP requires one pinned entry companion');
  }
  const entry = companions[0]?.executable;
  if (typeof entry !== 'string' || !entry.endsWith(DSH_ENTRY_SUFFIX)) {
    throw new Error('Reviewed DeepSeek Harness ACP entry must be node_modules/@deepseek-ai/dsh/lib/bin.js');
  }
  const packageIndex = entry.lastIndexOf(DSH_PACKAGE_SUFFIX);
  if (packageIndex < 0) {
    throw new Error('Reviewed DeepSeek Harness ACP entry must be node_modules/@deepseek-ai/dsh/lib/bin.js');
  }
  return entry.slice(0, packageIndex);
}

interface DshAcpProbeOptions {
  bundle?: ReviewedDshAcpBundle;
  /** Executable identity already resolved by the installation for this probe. */
  reviewedDescriptor?: AgentExecutableDescriptor;
  supervisor: Pick<AgentProcessSupervisor, 'launch'>;
  policy: Omit<AgentProcessPolicy, 'descriptor'>;
  timeoutMs?: number;
}

function unavailable(
  reason: string,
  reasonCode: TaskExecutorReasonCode,
): ExternalAgentRuntimeCapability {
  return {
    id: 'dsh', protocol: 'acp', argv: [], executable: null, status: 'unavailable',
    lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
    reasonCode, reason,
  };
}

/**
 * Probe the reviewed DeepSeek Harness ACP server with the same supervisor and
 * ACP negotiation path as every other external executor.
 *
 * Authentication belongs to the local Xpod configuration, so it is always
 * reported as `unknown`; `verified` is always false because installation and
 * negotiation cannot prove a real vendor turn.
 */
export async function probeDshAcpCapability(options: DshAcpProbeOptions): Promise<ExternalAgentRuntimeCapability> {
  const capability: ExternalAgentRuntimeCapability = {
    id: 'dsh', protocol: 'acp', argv: [], executable: null, status: 'unavailable',
    lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
  };
  if (!options.bundle) {
    return {
      ...unavailable('No reviewed DeepSeek Harness ACP release is configured', 'review-missing'),
    };
  }

  let descriptor: AgentExecutableDescriptor;
  try {
    descriptor = options.reviewedDescriptor ?? dshAcpDescriptor(options.bundle);
  } catch {
    return {
      ...unavailable('Reviewed DeepSeek Harness ACP executable inventory is unavailable or invalid', 'review-missing'),
    };
  }

  const launched = await options.supervisor.launch({ ...options.policy, descriptor });
  const recognized = {
    ...capability,
    argv: [ ...descriptor.args ],
    executable: { id: descriptor.id, path: descriptor.executable, version: descriptor.version.expected },
    lifecycle: { ...capability.lifecycle, installed: true },
  };
  if (launched.status === 'blocked') {
    const updateRequired = launched.code === 'version-mismatch' || launched.code === 'identity-mismatch';
    return {
      ...recognized,
      status: updateRequired ? 'update-required' : 'unavailable',
      reasonCode: taskExecutorReasonForLaunchBlock(launched.code),
      reason: `DeepSeek Harness ACP launch blocked (${launched.code})`,
    };
  }

  const negotiated = await negotiateAcpCapabilities(launched, options.timeoutMs ?? 15_000);
  if (!negotiated.ok) {
    return negotiated.failure === 'protocol-version'
      ? {
        ...recognized,
        status: 'update-required',
        reasonCode: 'upgrade-required',
        reason: negotiated.reason,
      }
      : {
        ...recognized,
        status: 'unavailable',
        reasonCode: 'probe-inconclusive',
        reason: negotiated.reason,
      };
  }
  return {
    ...recognized,
    ...negotiated.value,
    status: 'available',
    lifecycle: {
      ...recognized.lifecycle,
      probed: true,
      authenticated: 'unknown',
      verified: false,
    },
  };
}

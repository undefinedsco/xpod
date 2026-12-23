/**
 * Reviewed Codex ACP descriptor and capability probe.
 *
 * The reviewed release is a Node.js executable, the self-contained
 * `@agentclientprotocol/codex-acp` entry file and the official Codex CLI:
 *
 *   <node> <entry>             ACP server
 *   <node> <entry> --version
 *   <node> <entry> cli …       the official Codex CLI, used for its own sign-in
 *
 * The supervisor compares all three digests before every launch; this module
 * only describes and validates the program-owned inventory. Installation and
 * ACP negotiation never claim an account is authenticated or that a real turn
 * was verified.
 */
import fs from 'node:fs';
import path from 'node:path';
import { negotiateAcpCapabilities } from './AcpCapabilityNegotiation';
import type { AgentExecutableDescriptor, AgentExecutablePin, AgentProcessPolicy, AgentProcessSupervisor } from './AgentProcessSupervisor';
import {
  REQUIRED_ACP_CAPABILITIES, taskExecutorReasonForLaunchBlock, type ExternalAgentRuntimeCapability,
} from './AgentRuntimeTypes';

/** Stable, program-owned executable id used by the supervisor descriptor. */
const CODEX_ACP_EXECUTABLE_ID = 'codex-acp';

/** The reviewed entry must live at this package-relative location. */
const CODEX_ACP_ENTRY_SUFFIX = '/@agentclientprotocol/codex-acp/dist/index.js';

/** The immutable inventory of an owner-reviewed Codex release. */
export interface ReviewedCodexAcpBundle {
  readonly node: AgentExecutablePin;
  readonly entry: AgentExecutablePin;
  readonly cli: AgentExecutablePin;
  readonly version: string;
  /** The model this Codex starts with; its own default when absent. */
  readonly model?: string;
  /** The owner's check that must pass before every start of this Codex. */
  readonly startCheck?: AgentExecutablePin;
  /** The proxy this Codex connects through; the host's proxy settings when absent. */
  readonly proxy?: string;
}

/** Build the only Codex descriptor this deployment may launch. Digest comparison stays in the supervisor. */
export function codexAcpDescriptor(bundle: ReviewedCodexAcpBundle): AgentExecutableDescriptor {
  const { node, entry, cli, version, startCheck } = bundle;
  const pins = [ node, entry, cli, ...(startCheck ? [ startCheck ] : []) ];
  if (pins.some(pin => !path.isAbsolute(pin.executable))) throw new Error('Reviewed Codex ACP requires absolute paths');
  if (pins.some(pin => !/^[0-9a-f]{64}$/u.test(pin.sha256))) throw new Error('Reviewed Codex ACP requires every executable digest');
  if (!version || version.trim() !== version || /[\u0000-\u001f\u007f]/u.test(version)) {
    throw new Error('Reviewed Codex ACP requires a non-empty single-line version');
  }
  const [ nodePath, entryPath, cliPath ] = [ node, entry, cli ].map(pin => fs.realpathSync.native(pin.executable));
  if (new Set([ nodePath, entryPath, cliPath ]).size !== 3) {
    throw new Error('Reviewed Codex ACP node, entry and CLI must resolve to distinct paths');
  }
  if (!entryPath.endsWith(CODEX_ACP_ENTRY_SUFFIX)) {
    throw new Error('Reviewed Codex ACP entry must resolve to @agentclientprotocol/codex-acp/dist/index.js');
  }
  return {
    id: CODEX_ACP_EXECUTABLE_ID,
    executable: nodePath,
    sha256: node.sha256,
    args: [ entryPath ],
    version: { args: [ entryPath, '--version' ], expected: version },
    companions: [ { ...entry, executable: entryPath }, { ...cli, executable: cliPath } ],
    ...(startCheck && { startCheck }),
  };
}

/** The pinned files of one descriptor, so every launch uses exactly the paths already bound in it. */
export function codexAcpFiles(descriptor: AgentExecutableDescriptor): { entry: string; cli: string; packageManifest: string } {
  const [ entry, cli ] = descriptor.companions ?? [];
  if (!entry || !cli) throw new Error('Reviewed Codex ACP requires a pinned entry and CLI');
  return {
    entry: entry.executable, cli: cli.executable,
    // The adapter reads its own version from here.
    packageManifest: path.join(path.dirname(path.dirname(entry.executable)), 'package.json'),
  };
}

/** Probe the reviewed Codex ACP server with the same supervisor and negotiation as every other external executor. */
export async function probeCodexAcpCapability(options: {
  supervisor: Pick<AgentProcessSupervisor, 'launch'>;
  policy: AgentProcessPolicy;
  timeoutMs?: number;
}): Promise<ExternalAgentRuntimeCapability> {
  const { descriptor } = options.policy;
  const recognized: ExternalAgentRuntimeCapability = {
    id: 'codex', protocol: 'acp', argv: [ ...descriptor.args ], status: 'unavailable',
    executable: { id: descriptor.id, path: descriptor.executable, version: descriptor.version.expected },
    lifecycle: { installed: true, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
  };
  const launched = await options.supervisor.launch(options.policy);
  if (launched.status === 'blocked') {
    const updateRequired = launched.code === 'version-mismatch' || launched.code === 'identity-mismatch';
    return {
      ...recognized,
      status: updateRequired ? 'update-required' : 'unavailable',
      reasonCode: taskExecutorReasonForLaunchBlock(launched.code),
      reason: `Codex ACP launch blocked (${launched.code})`,
    };
  }
  const negotiated = await negotiateAcpCapabilities(launched, options.timeoutMs ?? 15_000);
  if (!negotiated.ok) {
    const outdated = negotiated.failure === 'protocol-version';
    return {
      ...recognized,
      status: outdated ? 'update-required' : 'unavailable',
      reasonCode: outdated ? 'upgrade-required' : 'probe-inconclusive',
      reason: negotiated.reason,
    };
  }
  return {
    ...recognized, ...negotiated.value, status: 'available',
    lifecycle: { ...recognized.lifecycle, probed: true },
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { negotiateAcpCapabilities } from './AcpCapabilityNegotiation';
import type { AgentExecutableDescriptor, AgentExecutablePin, AgentProcessPolicy, AgentProcessSupervisor } from './AgentProcessSupervisor';
import {
  REQUIRED_ACP_CAPABILITIES, taskExecutorReasonForLaunchBlock,
  type ExternalAgentRuntimeCapability, type TaskExecutorReasonCode,
} from './AgentRuntimeTypes';

/** The environment key the reviewed adapter reads to locate its Claude CLI. */
const CLAUDE_CODE_EXECUTABLE = 'CLAUDE_CODE_EXECUTABLE';

/** The immutable inventory of a deployment-reviewed standalone release. */
export interface ReviewedClaudeAcpBundle {
  readonly adapter: AgentExecutablePin;
  readonly cli: AgentExecutablePin;
  readonly version: string;
  /**
   * `undefined` keeps the legacy layout: the Claude CLI is the sibling `claude`
   * file next to the adapter. `installed` permits a separately reviewed,
   * absolute Claude CLI anywhere on the host; its pinned companion descriptor
   * supplies the explicit executable path instead of a sibling convention.
   */
  readonly cliSource?: 'installed';
  /** The model the approved Claude starts with; its own default when absent. */
  readonly model?: string;
  /** The owner's check that must pass before every start of this Claude. */
  readonly startCheck?: AgentExecutablePin;
  /** The proxy this Claude connects through; the host's proxy settings when absent. */
  readonly proxy?: string;
}

function reviewedCliSource(bundle: ReviewedClaudeAcpBundle): 'installed' | undefined {
  // The type is the contract, but a parsed review can still present an
  // unexpected value at runtime. Fail closed rather than silently falling back
  // to the legacy sibling layout.
  if (bundle.cliSource === undefined) return undefined;
  if (bundle.cliSource !== 'installed') {
    throw new Error('Reviewed Claude ACP cliSource must be "installed" when present');
  }
  return 'installed';
}

function hasValidPins(bundle: ReviewedClaudeAcpBundle): boolean {
  return /^[0-9a-f]{64}$/u.test(bundle.adapter.sha256) &&
    /^[0-9a-f]{64}$/u.test(bundle.cli.sha256) &&
    Boolean(bundle.version.trim()) &&
    !/[\u0000-\u001f\u007f]/u.test(bundle.version);
}

/**
 * The adapter locates the sibling CLI itself in the legacy layout. With
 * `cliSource: 'installed'` the reviewed companion is a separately installed,
 * absolute Claude file and the adapter receives it explicitly.
 */
export function claudeAcpDescriptor(bundle: ReviewedClaudeAcpBundle): AgentExecutableDescriptor {
  const { adapter, cli, version } = bundle;
  const installed = reviewedCliSource(bundle) === 'installed';
  const suffix = path.basename(adapter.executable) === 'claude-agent-acp.exe' ? '.exe' : '';
  if (!installed) {
    // Unchanged legacy contract: the reviewed CLI is exactly the sibling file.
    if (!path.isAbsolute(adapter.executable) || !path.isAbsolute(cli.executable) ||
        path.basename(adapter.executable) !== `claude-agent-acp${suffix}` ||
        cli.executable !== path.join(path.dirname(adapter.executable), `claude${suffix}`)) {
      throw new Error('Reviewed Claude ACP requires its bundled Claude executable next to the adapter');
    }
  } else if (!path.isAbsolute(adapter.executable) || !path.isAbsolute(cli.executable) ||
      path.basename(adapter.executable) !== `claude-agent-acp${suffix}`) {
    throw new Error('Reviewed Claude ACP requires an absolute adapter path and a separately reviewed absolute Claude executable');
  }
  if (!hasValidPins(bundle)) {
    throw new Error('Reviewed Claude ACP requires both executable digests and a version line');
  }
  const adapterPath = fs.realpathSync.native(adapter.executable);
  const cliPath = fs.realpathSync.native(cli.executable);
  if (path.basename(adapterPath) !== `claude-agent-acp${suffix}`) {
    throw new Error(installed
      ? 'Reviewed Claude ACP adapter must resolve to claude-agent-acp'
      : 'Reviewed Claude ACP files must resolve to the same installed directory');
  }
  if (installed) {
    // The two reviewed executables are independent files. A symlink (or any
    // other alias) that collapses them into one binary would let the adapter
    // launch itself as Claude.
    if (cliPath === adapterPath) {
      throw new Error('Reviewed Claude ACP adapter and installed Claude executable must resolve to distinct paths');
    }
  } else if (cliPath !== path.join(path.dirname(adapterPath), `claude${suffix}`)) {
    throw new Error('Reviewed Claude ACP files must resolve to the same installed directory');
  }
  return {
    ...adapter,
    executable: adapterPath,
    id: 'claude-acp',
    args: [],
    version: { args: ['--version'], expected: version },
    companions: [{ ...cli, executable: cliPath }],
    ...(bundle.startCheck && { startCheck: bundle.startCheck }),
  };
}

/**
 * The program-owned environment for a reviewed bundle.
 *
 * Legacy bundles keep the adapter's sibling lookup and therefore contribute no
 * environment at all. An `installed` bundle contributes exactly the canonical
 * Claude path already resolved into its descriptor's sole companion. This
 * function never resolves a path itself: a mutable `bundle.cli.executable`
 * cannot redirect a launch whose descriptor was already bound.
 */
export function claudeAcpExecutableEnvironment(
  bundle: ReviewedClaudeAcpBundle,
  descriptor: AgentExecutableDescriptor,
): Record<string, string> {
  if (reviewedCliSource(bundle) !== 'installed') return {};
  const companions = descriptor.companions ?? [];
  const companion = companions.length === 1 ? companions[0] : undefined;
  if (!companion || !path.isAbsolute(companion.executable) ||
      companion.executable === descriptor.executable ||
      /[\u0000-\u001f\u007f]/u.test(companion.executable) ||
      !/^[0-9a-f]{64}$/u.test(companion.sha256)) {
    throw new Error('Reviewed Claude ACP installed mode requires one canonical pinned Claude companion');
  }
  return { [CLAUDE_CODE_EXECUTABLE]: companion.executable };
}

interface ClaudeAcpProbeOptions {
  bundle?: ReviewedClaudeAcpBundle;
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
    id: 'claude', protocol: 'acp', argv: [], executable: null, status: 'unavailable',
    lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
    reasonCode, reason,
  };
}

function hasOwn(object: Readonly<Record<string, string>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Add only the descriptor-derived Claude path to the caller's policy.
 *
 * The probe never reads the host environment and never accepts a caller-supplied
 * Claude path. An explicit policy value is admitted only when it is exactly the
 * same already-resolved companion path; everything else is a conflicting
 * override and fails before a launch.
 */
function installedProbePolicy(
  policy: ClaudeAcpProbeOptions['policy'],
  environment: Record<string, string>,
): Omit<AgentProcessPolicy, 'descriptor'> | undefined {
  const derived = environment[CLAUDE_CODE_EXECUTABLE];
  if (hasOwn(policy.env, CLAUDE_CODE_EXECUTABLE) && policy.env[CLAUDE_CODE_EXECUTABLE] !== derived) {
    return undefined;
  }
  const envAllowlist = [ ...new Set([ ...(policy.envAllowlist ?? []), CLAUDE_CODE_EXECUTABLE ]) ];
  return {
    ...policy,
    env: { ...policy.env, [CLAUDE_CODE_EXECUTABLE]: derived },
    envAllowlist,
  };
}

/** Installation and ACP negotiation make no claim about the account or its plan. */
export async function probeClaudeAcpCapability(options: ClaudeAcpProbeOptions): Promise<ExternalAgentRuntimeCapability> {
  const capability: ExternalAgentRuntimeCapability = {
    id: 'claude', protocol: 'acp', argv: [], executable: null, status: 'unavailable',
    lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
  };
  if (!options.bundle) return unavailable('No reviewed Claude ACP release is configured', 'review-missing');

  let descriptor: AgentExecutableDescriptor;
  let installed: boolean;
  let environment: Record<string, string>;
  try {
    descriptor = options.reviewedDescriptor ?? claudeAcpDescriptor(options.bundle);
    installed = reviewedCliSource(options.bundle) === 'installed';
    environment = claudeAcpExecutableEnvironment(options.bundle, descriptor);
  } catch {
    return unavailable('Reviewed Claude ACP executable inventory is unavailable or invalid', 'review-missing');
  }

  let policy: ClaudeAcpProbeOptions['policy'];
  if (installed) {
    const installedPolicy = installedProbePolicy(options.policy, environment);
    if (!installedPolicy) {
      return unavailable(
        'Reviewed Claude ACP refuses an explicit Claude executable that conflicts with its pinned companion',
        'review-missing',
      );
    }
    policy = installedPolicy;
  } else {
    // Legacy bundles rely on the adapter's sibling lookup. Any explicit value,
    // including a mutable absolute path, would replace the reviewed companion.
    if (hasOwn(options.policy.env, CLAUDE_CODE_EXECUTABLE)) {
      return unavailable('Reviewed Claude ACP uses the installed companion executable', 'review-missing');
    }
    policy = options.policy;
  }

  const launched = await options.supervisor.launch({ ...policy, descriptor });
  const recognized = {
    ...capability,
    executable: { id: descriptor.id, path: descriptor.executable, version: descriptor.version.expected },
    lifecycle: { ...capability.lifecycle, installed: true },
  };
  if (launched.status === 'blocked') {
    const updateRequired = launched.code === 'version-mismatch' || launched.code === 'identity-mismatch';
    return {
      ...recognized,
      status: updateRequired ? 'update-required' : 'unavailable',
      reasonCode: taskExecutorReasonForLaunchBlock(launched.code),
      reason: `Claude ACP launch blocked (${launched.code})`,
    };
  }

  const negotiated = await negotiateAcpCapabilities(launched, options.timeoutMs ?? 15_000);
  if (!negotiated.ok) {
    // Same semantics as the AGY probe: only an answered integer protocol mismatch
    // is an established version fact. Timeout/abort/missing response is an
    // unconfirmed probe and stays unselectable with a neutral reason.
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
    lifecycle: { ...recognized.lifecycle, probed: true },
  };
}

import type {
  AcpRunnerType,
  AgentRuntimeEvent,
  ExternalAgentRuntimeCapability,
  TaskExecutorStatus,
} from './AgentRuntimeTypes';
import {
  acpExecutorLabel, isAcpRunnerType, isExternalAgentRuntimeSelectable, REQUIRED_ACP_CAPABILITIES, requiresInstalledAcpCapability,
  taskExecutorReason,
} from './AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput } from './RunExecutionBackend';

export interface ExternalAgentRuntimeRegistration {
  readonly id: AcpRunnerType;
  readonly backend: RunExecutionBackend;
  /**
   * Program-owned declaration for this executor. AGY requires one; without a
   * probed declaration the selection stays unavailable instead of starting a
   * process or falling back to Pi.
   */
  readonly capability?: ExternalAgentRuntimeCapability;
  /**
   * Optional last check immediately before a launch. A declaration can go stale
   * (for example the CLI was replaced after startup) and must then be refused.
   */
  readonly assertLaunchable?: (input: RunExecutionInput) => void;
}

/**
 * The single execution-runtime registry and catalog projection.
 *
 * It is deliberately independent of `/v1/models` and the provider pool: an
 * external Agent is an executor, never a synthetic model or a per-brand
 * connection. Selection comes from the persisted `protocol:type` reference and
 * is never rewritten to Pi or another ACP executor.
 */
export class AgentRuntimeRegistry implements RunExecutionBackend {
  private readonly external = new Map<AcpRunnerType, ExternalAgentRuntimeRegistration>();

  public constructor(
    private readonly pi: RunExecutionBackend,
    registrations: readonly ExternalAgentRuntimeRegistration[] = [],
  ) {
    for (const registration of registrations) {
      if (!isAcpRunnerType(registration.id)) {
        throw new Error('The external runtime registration is unknown');
      }
      if (this.external.has(registration.id)) {
        throw new Error(`Duplicate external runtime registration: ${registration.id}`);
      }
      if (registration.capability && registration.capability.id !== registration.id) {
        throw new Error(`External runtime capability id does not match registration: ${registration.id}`);
      }
      this.external.set(registration.id, registration);
    }
  }

  /** Executor catalog for UI host slots. Carries no model or provider identity. */
  public listCapabilities(): readonly ExternalAgentRuntimeCapability[] {
    const declared: ExternalAgentRuntimeCapability[] = [];
    for (const [ id, registration ] of this.external) {
      declared.push(registration.capability ?? {
        id,
        protocol: 'acp',
        argv: [],
        executable: null,
        status: 'unavailable',
        lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
        capabilities: [],
        missingCapabilities: [ ...REQUIRED_ACP_CAPABILITIES ],
        unsupportedCapabilities: [],
        reason: 'The selected execution runtime does not declare probed capabilities',
      });
    }
    return declared;
  }

  /** Host UI can report a successful probe without claiming vendor login or execution. */
  public taskExecutorStatuses(): TaskExecutorStatus[] {
    return this.listCapabilities().map(capability => {
      const selectable = isExternalAgentRuntimeSelectable(capability);
      const reason = taskExecutorReason(capability);
      return {
        runner: `acp:${capability.id}`, label: acpExecutorLabel(capability.id),
        version: capability.executable?.version,
        installed: capability.lifecycle.installed,
        probed: capability.lifecycle.probed,
        availability: selectable ? 'unverified'
          : capability.status === 'update-required' ? 'update-required' : 'unavailable',
        authenticated: capability.lifecycle.authenticated,
        verified: capability.lifecycle.verified,
        quota: null,
        ...(reason && { reason }),
        ...(selectable && {
          sessionRestore: capability.capabilities.includes('acp.session_load') ? 'load' as const
            : capability.capabilities.includes('acp.session_resume') ? 'resume' as const : 'single-turn' as const,
        }),
      };
    });
  }

  public hasRegistration(id: AcpRunnerType): boolean {
    return this.external.has(id);
  }

  public hasProbedRuntime(id: AcpRunnerType): boolean {
    return isExternalAgentRuntimeSelectable(this.external.get(id)?.capability);
  }

  public hasRestorableRuntime(id: AcpRunnerType): boolean {
    const capability = this.external.get(id)?.capability;
    return isExternalAgentRuntimeSelectable(capability) && Boolean(capability?.capabilities.some(entry =>
      entry === 'acp.session_load' || entry === 'acp.session_resume'));
  }

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    if (input.signal?.aborted) return;
    const { protocol = 'pi', type } = input.config.runner;
    if (type !== 'pi' && !isAcpRunnerType(type)) {
      yield { type: 'error', message: 'The selected execution runtime is unavailable' };
      return;
    }
    if (type !== 'pi' && protocol !== 'acp' && requiresInstalledAcpCapability(type)) {
      yield {
        type: 'error',
        message: 'The selected executor requires ACP',
      };
      return;
    }
    if (protocol === 'pi') {
      yield* this.pi.start(input);
      return;
    }
    if (protocol !== 'acp' || type === 'pi') {
      yield { type: 'error', message: 'The selected execution runtime is unavailable' };
      return;
    }
    const registration = this.external.get(type);
    if (!registration) {
      yield { type: 'error', message: 'The selected execution runtime is unavailable' };
      return;
    }
    if ((requiresInstalledAcpCapability(type) || registration.capability) &&
        !isExternalAgentRuntimeSelectable(registration.capability)) {
      yield {
        type: 'error',
        message: registration.capability?.reason ?? 'The selected executor has not been verified for ACP support',
      };
      return;
    }
    try {
      registration.assertLaunchable?.(input);
    } catch (error) {
      yield {
        type: 'error',
        message: error instanceof Error ? error.message : 'The selected execution runtime is unavailable',
      };
      return;
    }
    yield* registration.backend.start(input);
  }
}

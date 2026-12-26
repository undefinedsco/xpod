import { getLoggerFor } from 'global-logger-factory';
import { createHash } from 'node:crypto';
import type { EventPayload } from 'inngest/types';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { InlineRunExecutionBackend, XpodRunFinishedEvent } from '../runs/InlineRunExecutionBackend';
import { scopedQueueId, type RunQueueScope } from '../runs/RunAuthContextRegistry';
import type { StaleRunRecoveryResult } from '../runs/StaleRunWatchdog';
import {
  XPOD_RUN_FINISHED_EVENT,
  type RunFinishedCallback,
  type RunFinishedEventData,
} from '../runs/RunExecutionBackend';
import {
  CausalChainError,
  readCausalChain,
  type CausalChain,
} from '../runs/CausalChain';
import {
  prepareReverseWakeFromRunFinished,
  type ReverseWakeRequest,
} from '../runs/RunFinishedEvent';
import type { StoreContext } from '../chatkit/store';
import { generateId, nowTimestamp } from '../chatkit/types';
import type { TaskService } from './TaskService';
import type { MaterializedTaskRun } from './TaskMaterializer';
import type { StagedTaskEvent, TaskEventReference } from './LocalTaskEventStore';

export const XPOD_TASK_MATERIALIZE_DUE_EVENT = 'xpod/task.materialize_due';
export const XPOD_TASK_EVENT = 'xpod/task.event';
export const XPOD_TASK_MATERIALIZE_DUE_FUNCTION_ID = 'xpod-task-materialize-due-runs';
export const XPOD_TASK_EVENT_FUNCTION_ID = 'xpod-task-event';
export const XPOD_TASK_RUN_FINISHED_FUNCTION_ID = 'xpod-task-run-finished';
export { XPOD_RUN_FINISHED_EVENT };

export interface XpodTaskMaterializeDueEventData {
  source: string;
  requestId?: string;
  now?: number;
  limit?: number;
  authBindingId?: string;
  webId?: string;
  podIri?: string;
}

export type XpodTaskMaterializeDueEvent = EventPayload<XpodTaskMaterializeDueEventData> & {
  name: string;
};

export interface XpodTaskEventData {
  source: string;
  requestId?: string;
  occurredAt?: number;
  authBindingId?: string;
  webId?: string;
  podIri?: string;
  eventName: string;
  hasPayload?: boolean;
  sourceDeviceId?: string;
  causalChain?: CausalChain;
}

export type XpodTaskEvent = EventPayload<XpodTaskEventData> & {
  name: string;
};

export interface InngestTaskSchedulerOptions<TContext = StoreContext> {
  backend: InlineRunExecutionBackend;
  taskService: TaskService<TContext>;
  getContext?: () => TContext | undefined;
  getContexts?: () => Iterable<TContext> | Promise<Iterable<TContext>>;
  resolveContext?: (
    data: Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData>,
  ) => TContext | Promise<TContext | undefined> | undefined;
  recordContext?: (context: TContext | undefined) => RunQueueScope | void | Promise<RunQueueScope | void>;
  onRunFinished?: RunFinishedCallback<TContext>;
  onReverseWake?: (request: ReverseWakeRequest, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
  onReverseWakeBlocked?: (error: CausalChainError, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
  sweepStaleRuns?: (context: TContext, options?: { now?: number; limit?: number }) => Promise<StaleRunRecoveryResult[]>;
  readStagedEvent?(eventName: string, reference: TaskEventReference, context: TContext): Promise<StagedTaskEvent>;
  managedTasks?: {
    service: TaskService<TContext>;
    contexts(): AsyncIterable<TContext>;
    identifyEvent(context: TContext, deviceId: string): Promise<RunQueueScope | undefined>;
    resolveEvent(scope: RunQueueScope & { deviceId: string }): Promise<TContext | undefined>;
  };
  durableDelivery?: boolean;
  executeInline?: boolean;
}

type InngestTaskEventContext = {
  event: XpodTaskEvent;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

type InngestRunFinishedTaskContext = {
  event: XpodRunFinishedEvent;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

type InngestCronContext = {
  event?: XpodTaskMaterializeDueEvent;
  step: {
    run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  };
};

function taskRunReferences(runs: MaterializedTaskRun[]) {
  return runs.map(({ task, run }) => ({
    task: { id: task.id },
    run: { id: run.id, status: run.status },
  }));
}

function hasScopedTaskContext(data: Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData> | undefined): boolean {
  return data?.webId !== undefined || data?.podIri !== undefined || data?.authBindingId !== undefined;
}

export class InngestTaskScheduler<TContext = StoreContext> {
  public readonly materializeDueRunsFunction;
  public readonly eventTaskFunction;
  public readonly runFinishedFunction;

  private readonly taskService: TaskService<TContext>;
  private readonly getContext: () => TContext | undefined;
  private readonly getContexts?: () => Iterable<TContext> | Promise<Iterable<TContext>>;
  private readonly resolveContext?: InngestTaskSchedulerOptions<TContext>['resolveContext'];
  private readonly recordContext?: InngestTaskSchedulerOptions<TContext>['recordContext'];
  private readonly onRunFinished?: RunFinishedCallback<TContext>;
  private readonly onReverseWake?: InngestTaskSchedulerOptions<TContext>['onReverseWake'];
  private readonly onReverseWakeBlocked?: InngestTaskSchedulerOptions<TContext>['onReverseWakeBlocked'];
  private readonly sweepStaleRunsFn?: InngestTaskSchedulerOptions<TContext>['sweepStaleRuns'];
  private readonly readStagedEvent?: InngestTaskSchedulerOptions<TContext>['readStagedEvent'];
  private readonly managedTasks?: InngestTaskSchedulerOptions<TContext>['managedTasks'];
  private readonly durableDelivery: boolean;
  private readonly executeInline: boolean;
  private readonly client: ReturnType<InlineRunExecutionBackend['getClient']>;
  private readonly source: string;
  private readonly materializeDueEventName: string;
  private readonly taskEventName: string;
  private readonly runFinishedEventName: string;

  public constructor(options: InngestTaskSchedulerOptions<TContext>) {
    this.taskService = options.taskService;
    this.getContext = options.getContext ?? (() => undefined);
    this.getContexts = options.getContexts;
    this.resolveContext = options.resolveContext;
    this.recordContext = options.recordContext;
    this.onRunFinished = options.onRunFinished;
    this.onReverseWake = options.onReverseWake;
    this.onReverseWakeBlocked = options.onReverseWakeBlocked;
    this.sweepStaleRunsFn = options.sweepStaleRuns;
    this.readStagedEvent = options.readStagedEvent;
    this.managedTasks = options.managedTasks;
    this.durableDelivery = options.durableDelivery ?? true;
    this.executeInline = options.executeInline ?? true;
    this.client = options.backend.getClient();
    this.source = options.backend.getSource();
    const identitySuffix = this.source === 'production' ? '' : `-${this.source}`;
    const eventPath = this.source === 'production' ? 'xpod' : `xpod/${this.source}`;
    this.materializeDueEventName = `${eventPath}/task.materialize_due`;
    this.taskEventName = `${eventPath}/task.event`;
    this.runFinishedEventName = `${eventPath}/run.finished`;

    this.materializeDueRunsFunction = this.client.createFunction(
      {
        id: `${XPOD_TASK_MATERIALIZE_DUE_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Task Materialize Due Runs' : `Xpod Task Materialize Due Runs (${this.source})`,
        triggers: [
          { cron: '*/1 * * * *' },
          { event: this.materializeDueEventName },
        ],
      },
      (ctx: any) => this.handleDueTasks(ctx as InngestCronContext, taskRunReferences),
    );

    this.eventTaskFunction = this.client.createFunction(
      {
        id: `${XPOD_TASK_EVENT_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Task Event' : `Xpod Task Event (${this.source})`,
        triggers: [{ event: this.taskEventName }],
      },
      (ctx: any) => this.handleTaskEvent(ctx as InngestTaskEventContext, taskRunReferences),
    );

    this.runFinishedFunction = this.client.createFunction(
      {
        id: `${XPOD_TASK_RUN_FINISHED_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Task Run Finished' : `Xpod Task Run Finished (${this.source})`,
        triggers: [{ event: this.runFinishedEventName }],
        idempotency: 'event.data.executionKey',
      },
      (ctx: any) => this.handleRunFinished(ctx as InngestRunFinishedTaskContext),
    );
  }

  public getFunctions(): unknown[] {
    return [this.materializeDueRunsFunction, this.eventTaskFunction, this.runFinishedFunction];
  }

  public async materializeDueTasks(
    context: TContext,
    options: { now?: number; limit?: number } = {},
  ): Promise<MaterializedTaskRun[]> {
    const requestId = this.sourceRequestId(generateId('task-due'));
    const scope = await this.recordContext?.(context);
    if (this.durableDelivery) {
      await this.client.send({
        id: scopedQueueId(requestId, scope || undefined),
        name: this.materializeDueEventName,
        data: {
          source: this.source,
          requestId,
          now: options.now,
          limit: options.limit,
          ...this.contextEventData(context),
          ...(scope ? { webId: scope.webId, podIri: scope.podIri } : {}),
        },
      });
    }
    if (!this.executeInline) return [];
    return this.handleDueTasks(this.createInlineDueContext(requestId, options), runs => runs, context);
  }

  public async materializeEventTasks(input: {
    eventName: string;
    causalChain?: CausalChain;
    context: TContext;
    reference?: TaskEventReference;
  }): Promise<MaterializedTaskRun[]> {
    const causalChain = readCausalChain(input.causalChain);
    if (causalChain && causalChain.hopCount >= causalChain.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain exceeded maxHops (${causalChain.hopCount}/${causalChain.maxHops}) for event ${input.eventName}`,
        { chain: causalChain },
      );
    }
    if (Object.prototype.hasOwnProperty.call(input, 'payload')) throw new Error('Stage event bodies on the source device before delivery');
    const requestId = input.reference?.id ?? this.sourceRequestId(generateId('task-event'));
    const sourceDeviceId = input.reference?.sourceDeviceId;
    const deliveryId = sourceDeviceId === undefined
      ? (input.reference ? this.sourceRequestId(requestId) : requestId)
      : `task-event-${createHash('sha256').update(JSON.stringify([this.source, sourceDeviceId, requestId])).digest('hex')}`;
    const managedScope = sourceDeviceId && await this.managedTasks?.identifyEvent(input.context, sourceDeviceId);
    const scope = managedScope || await this.recordContext?.(input.context);
    const event: XpodTaskEvent = {
      id: scopedQueueId(deliveryId, scope || undefined),
      name: this.taskEventName,
      data: {
        source: this.source,
        requestId,
        occurredAt: input.reference?.at ?? nowTimestamp(),
        ...this.contextEventData(input.context),
        ...(scope ? { webId: scope.webId, podIri: scope.podIri } : {}),
        eventName: input.eventName,
        ...(causalChain ? { causalChain } : {}),
        ...(input.reference && { hasPayload: input.reference.hasPayload, sourceDeviceId: input.reference.sourceDeviceId }),
      },
    };
    if (this.durableDelivery) await this.client.send(event);
    if (!this.executeInline) return [];
    return this.handleTaskEvent({
      event,
      step: { run: async (_id, fn) => fn() },
    }, runs => runs, input.context);
  }

  public async sweepStaleRuns(
    context: TContext,
    options: { now?: number; limit?: number } = {},
  ): Promise<StaleRunRecoveryResult[]> {
    await this.recordContext?.(context);
    if (!this.sweepStaleRunsFn) {
      return [];
    }
    return this.sweepStaleRunsFn(context, options);
  }

  public async sweepAllStaleRuns(
    options: { now?: number; limit?: number } = {},
  ): Promise<StaleRunRecoveryResult[]> {
    if (!this.sweepStaleRunsFn) {
      return [];
    }

    const byKey = new Map<string, { context: TContext; webId?: string; podScope?: string }>();
    const scopedWebIds = new Set<string>();
    const unkeyed: TContext[] = [];
    const seenRefs = new Set<TContext>();
    const addContext = (context: TContext): void => {
      if (seenRefs.has(context)) {
        return;
      }
      seenRefs.add(context);
      const identity = this.contextSweepIdentity(context);
      if (!identity) {
        unkeyed.push(context);
        return;
      }
      if (identity.webId && identity.podScope) {
        scopedWebIds.add(identity.webId);
      }
      if (!byKey.has(identity.key)) {
        byKey.set(identity.key, {
          context,
          webId: identity.webId,
          podScope: identity.podScope,
        });
      }
    };

    try {
      for (const context of await this.resolveDueContexts(undefined)) {
        addContext(context);
      }
    } catch (error) {
      getLoggerFor(this).error(`Failed to resolve due contexts for stale run sweep: ${String(error)}`);
    }

    if (this.managedTasks) {
      try {
        for await (const context of this.managedTasks.contexts()) {
          addContext(context);
        }
      } catch (error) {
        getLoggerFor(this).error(`Failed to enumerate managed task contexts for stale run sweep: ${String(error)}`);
      }
    }

    const contexts: TContext[] = [];
    for (const entry of byKey.values()) {
      if (entry.webId && entry.podScope === '' && scopedWebIds.has(entry.webId)) {
        continue;
      }
      contexts.push(entry.context);
    }
    contexts.push(...unkeyed);

    const recovered: StaleRunRecoveryResult[] = [];
    for (const context of contexts) {
      try {
        recovered.push(...await this.sweepStaleRunsFn(context, options));
      } catch (error) {
        getLoggerFor(this).error(`Failed to sweep stale runs for scheduled context: ${String(error)}`);
      }
    }
    return recovered;
  }

  private contextSweepIdentity(context: TContext): {
    key: string;
    webId?: string;
    podScope?: string;
  } | undefined {
    const record = context as {
      userId?: unknown;
      auth?: {
        type?: unknown;
        webId?: unknown;
        authorizedPodUrl?: unknown;
        requestedPodUrl?: unknown;
      };
    } | undefined;
    const auth = record?.auth;
    if (auth?.type === 'solid' && typeof auth.webId === 'string' && auth.webId.length > 0) {
      const rawPodUrl = typeof auth.authorizedPodUrl === 'string' && auth.authorizedPodUrl.length > 0
        ? auth.authorizedPodUrl
        : typeof auth.requestedPodUrl === 'string' && auth.requestedPodUrl.length > 0
          ? auth.requestedPodUrl
          : '';
      let podScope = '';
      if (rawPodUrl) {
        try {
          podScope = normalizeVerifiedPodRoot(rawPodUrl);
        } catch {
          podScope = rawPodUrl;
        }
      }
      return {
        key: `solid:${auth.webId}\u0000${podScope}`,
        webId: auth.webId,
        podScope,
      };
    }
    if (typeof record?.userId === 'string' && record.userId.length > 0) {
      return { key: `user:${record.userId}` };
    }
    return undefined;
  }

  private async handleDueTasks<T>(
    ctx: InngestCronContext, project: (runs: MaterializedTaskRun[]) => T, inlineContext?: TContext,
  ): Promise<T> {
    const contexts = inlineContext ? [inlineContext] : await this.resolveDueContexts(ctx.event?.data);
    const managed = inlineContext || hasScopedTaskContext(ctx.event?.data) ? undefined : this.managedTasks;
    if (contexts.length === 0 && !managed) return project([]);
    const options = { now: ctx.event?.data?.now, limit: ctx.event?.data?.limit };
    const result = await ctx.step.run('materialize-due-tasks', async () => {
      const runs: MaterializedTaskRun[] = [];
      if (managed) {
        for await (const context of managed.contexts()) {
          try {
            runs.push(...await managed.service.materializeDueTasks(context, options));
          } catch {
            // The Pod still carries the due occurrence. Let the next cron tick retry
            // the same reference without preventing other owner scopes from running.
            getLoggerFor(this).warn('A managed device schedule is awaiting delivery');
          }
        }
      }
      for (const context of contexts) {
        try {
          runs.push(...await this.taskService.materializeDueTasks(context, options));
        } catch (error) {
          if (inlineContext) {
            throw error;
          }
          getLoggerFor(this).warn(`Failed to materialize due tasks for scheduled context: ${String(error)}`);
        }
      }
      // Inngest persists the step result. Project here, before it sees the
      // Pod's task definition, prompt or transcript.
      return project(runs);
    });
    if (this.sweepStaleRunsFn && contexts.length > 0) {
      await ctx.step.run('sweep-stale-runs', async () => {
        const recovered: StaleRunRecoveryResult[] = [];
        for (const context of contexts) {
          try {
            recovered.push(...await this.sweepStaleRunsFn!(context, options));
          } catch (error) {
            getLoggerFor(this).error(`Failed to sweep stale runs for scheduled context: ${String(error)}`);
          }
        }
        return recovered;
      });
    }
    return result;
  }

  private async handleTaskEvent<T>(
    ctx: InngestTaskEventContext, project: (runs: MaterializedTaskRun[]) => T, inlineContext?: TContext,
  ): Promise<T> {
    const data = ctx.event.data;
    if (!data?.eventName) {
      return project([]);
    }
    const { eventName, hasPayload, sourceDeviceId } = data;
    if (Object.prototype.hasOwnProperty.call(data, 'payload')) throw new Error('Task event bodies are not queue inputs');
    if (hasPayload !== undefined && typeof hasPayload !== 'boolean') {
      throw new Error('Invalid referenced task event');
    }
    const managed = this.managedTasks;
    const deviceContext = managed && sourceDeviceId && data.webId && data.podIri
      ? await managed.resolveEvent({ deviceId: sourceDeviceId, webId: data.webId, podIri: data.podIri })
      : undefined;
    const context = deviceContext ?? inlineContext ?? await this.resolveSingleContext(data);
    if (!context) {
      if (sourceDeviceId !== undefined) throw new Error('Source device event is awaiting authorized context');
      return project([]);
    }
    // The queue's scope-qualified ID is for delivery deduplication. Device
    // acceptance continues to use the original occurrence supplied by the caller.
    const eventId = data.podIri === undefined && hasPayload === undefined ? ctx.event.id ?? data.requestId : data.requestId;
    const occurredAt = data.occurredAt ?? (ctx.event.ts === undefined ? undefined : Math.floor(ctx.event.ts / 1000));
    if ((data.podIri !== undefined || hasPayload !== undefined || sourceDeviceId !== undefined) &&
        (!eventId || occurredAt === undefined)) {
      throw new Error('Invalid scoped task occurrence');
    }
    const occurrence = eventId && occurredAt !== undefined ? { id: eventId, at: occurredAt } : undefined;
    return ctx.step.run('materialize-event-tasks', async () => {
      let source: StagedTaskEvent | undefined;
      if (sourceDeviceId !== undefined) {
        if (!this.readStagedEvent || !occurrence || typeof hasPayload !== 'boolean') {
          throw new Error('Source device event is unavailable');
        }
        source = await this.readStagedEvent(eventName, { ...occurrence, hasPayload, sourceDeviceId }, context);
        if (source.confirmed) return project([]);
      }
      const service = deviceContext && managed ? managed.service : this.taskService;
      const runs = await service.materializeEventTasks({
        eventName,
        hasPayload,
        occurrence,
        context,
        sourceDeviceId,
        ...(data.causalChain ? { causalChain: data.causalChain } : {}),
        selectTasks: source?.selectTasks,
      });
      source?.confirm();
      return project(runs);
    });
  }

  private async handleRunFinished(ctx: InngestRunFinishedTaskContext): Promise<{
    runId: string;
    woken: boolean;
    blocked: boolean;
    targetAgentId?: string;
    errorCode?: string;
  }> {
    const data = ctx.event.data;
    if (!data?.runId) {
      return { runId: 'unknown', woken: false, blocked: false };
    }
    const context = await this.resolveSingleContext({
      source: data.source,
      authBindingId: data.authBindingId,
      webId: data.webId,
    });
    if (!context) {
      return { runId: data.runId, woken: false, blocked: false };
    }

    return ctx.step.run('handle-task-run-finished', async () => {
      if (this.onRunFinished) {
        await this.onRunFinished(data, context);
      }
      const decision = prepareReverseWakeFromRunFinished(data);
      if (decision.shouldWake) {
        await this.onReverseWake?.(decision.request, data, context);
        return {
          runId: data.runId,
          woken: true,
          blocked: false,
          targetAgentId: decision.request.targetAgentId,
        };
      }
      if (decision.blocked) {
        await this.onReverseWakeBlocked?.(decision.error, data, context);
        return {
          runId: data.runId,
          woken: false,
          blocked: true,
          errorCode: decision.error.code,
        };
      }
      return { runId: data.runId, woken: false, blocked: false };
    });
  }

  private createInlineDueContext(requestId: string, options: { now?: number; limit?: number }): InngestCronContext {
    return {
      event: {
        id: requestId,
        name: this.materializeDueEventName,
        data: {
          source: this.source,
          requestId,
          now: options.now,
          limit: options.limit,
        },
      },
      step: {
        run: async <T>(_id: string, fn: () => Promise<T> | T): Promise<T> => fn(),
      },
    };
  }

  private async resolveDueContexts(
    eventData: XpodTaskMaterializeDueEventData | undefined,
  ): Promise<TContext[]> {
    const eventContext = await this.resolveSingleContext(eventData);
    if (eventContext) {
      return [eventContext];
    }
    if (hasScopedTaskContext(eventData)) return [];
    if (this.getContexts) {
      return Array.from(await this.getContexts());
    }
    const fallback = this.getContext();
    return fallback ? [fallback] : [];
  }

  private sourceRequestId(requestId: string): string {
    return this.source === 'production' ? requestId : `${this.source}:${requestId}`;
  }

  private async resolveSingleContext(
    eventData: Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData> | undefined,
  ): Promise<TContext | undefined> {
    const resolved = eventData ? await this.resolveContext?.(eventData) : undefined;
    return resolved ?? (hasScopedTaskContext(eventData) ? undefined : this.getContext());
  }

  private contextEventData(context: TContext): Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData> {
    const auth = (context as Record<string, unknown>).auth as { type?: unknown; webId?: unknown } | undefined;
    const data: Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData> = {};
    const authBindingId = (context as Record<string, unknown>).authBindingId;
    if (typeof authBindingId === 'string' && authBindingId.length > 0) {
      data.authBindingId = authBindingId;
    }
    if (auth?.type === 'solid' && typeof auth.webId === 'string') {
      data.webId = auth.webId;
    }
    return data;
  }
}

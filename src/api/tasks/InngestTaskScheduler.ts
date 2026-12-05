import { getLoggerFor } from 'global-logger-factory';
import type { EventPayload } from 'inngest/types';
import type { InngestRunExecutionBackend, XpodRunFinishedEvent } from '../runs/InngestRunExecutionBackend';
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
import { generateId } from '../chatkit/types';
import type { TaskService } from './TaskService';
import type { MaterializedTaskRun } from './TaskMaterializer';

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
}

export type XpodTaskMaterializeDueEvent = EventPayload<XpodTaskMaterializeDueEventData> & {
  name: string;
};

export interface XpodTaskEventData {
  source: string;
  requestId?: string;
  authBindingId?: string;
  webId?: string;
  eventName: string;
  payload?: Record<string, unknown>;
  causalChain?: CausalChain;
}

export type XpodTaskEvent = EventPayload<XpodTaskEventData> & {
  name: string;
};

export interface InngestTaskSchedulerOptions<TContext = StoreContext> {
  backend: InngestRunExecutionBackend;
  taskService: TaskService<TContext>;
  getContext?: () => TContext | undefined;
  getContexts?: () => Iterable<TContext> | Promise<Iterable<TContext>>;
  resolveContext?: (
    data: Partial<XpodTaskMaterializeDueEventData & XpodTaskEventData>,
  ) => TContext | Promise<TContext | undefined> | undefined;
  recordContext?: (context: TContext | undefined) => void;
  onRunFinished?: RunFinishedCallback<TContext>;
  onReverseWake?: (request: ReverseWakeRequest, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
  onReverseWakeBlocked?: (error: CausalChainError, event: RunFinishedEventData, context: TContext) => void | Promise<void>;
  sweepStaleRuns?: (context: TContext, options?: { now?: number; limit?: number }) => Promise<StaleRunRecoveryResult[]>;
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
  private readonly durableDelivery: boolean;
  private readonly executeInline: boolean;
  private readonly pendingDueTasks = new Map<string, { context: TContext; now?: number; limit?: number }>();
  private readonly pendingTaskEvents = new Map<
    string,
    { context: TContext; eventName: string; payload?: Record<string, unknown>; causalChain?: CausalChain }
  >();
  private readonly client: ReturnType<InngestRunExecutionBackend['getClient']>;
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
      (ctx: any) => this.handleDueTasks(ctx as InngestCronContext),
    );

    this.eventTaskFunction = this.client.createFunction(
      {
        id: `${XPOD_TASK_EVENT_FUNCTION_ID}${identitySuffix}`,
        name: this.source === 'production' ? 'Xpod Task Event' : `Xpod Task Event (${this.source})`,
        triggers: [{ event: this.taskEventName }],
      },
      (ctx: any) => this.handleTaskEvent(ctx as InngestTaskEventContext),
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
    this.recordContext?.(context);
    this.pendingDueTasks.set(requestId, { context, ...options });
    try {
      if (this.durableDelivery) {
        await this.client.send({
          id: requestId,
          name: this.materializeDueEventName,
          data: {
            source: this.source,
            requestId,
            now: options.now,
            limit: options.limit,
            ...this.contextEventData(context),
          },
        });
      }
      if (!this.executeInline) {
        return [];
      }
      return this.handleDueTasks(this.createInlineDueContext(requestId, options));
    } catch (error) {
      this.pendingDueTasks.delete(requestId);
      throw error;
    }
  }

  public async materializeEventTasks(input: {
    eventName: string;
    payload?: Record<string, unknown>;
    causalChain?: CausalChain;
    context: TContext;
  }): Promise<MaterializedTaskRun[]> {
    const causalChain = readCausalChain(input.causalChain ?? input.payload?.causalChain);
    if (causalChain && causalChain.hopCount >= causalChain.maxHops) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
        `CausalChain exceeded maxHops (${causalChain.hopCount}/${causalChain.maxHops}) for event ${input.eventName}`,
        { chain: causalChain },
      );
    }

    const requestId = this.sourceRequestId(generateId('task-event'));
    this.recordContext?.(input.context);
    this.pendingTaskEvents.set(requestId, { ...input, causalChain });
    try {
      if (this.durableDelivery) {
        await this.client.send({
          id: requestId,
          name: this.taskEventName,
          data: {
            source: this.source,
            requestId,
            ...this.contextEventData(input.context),
            eventName: input.eventName,
            payload: input.payload,
            ...(causalChain ? { causalChain } : {}),
          },
        });
      }
      if (!this.executeInline) {
        return [];
      }
      return this.handleTaskEvent(this.createInlineEventContext(requestId, { ...input, causalChain }));
    } catch (error) {
      this.pendingTaskEvents.delete(requestId);
      throw error;
    }
  }

  public async sweepStaleRuns(
    context: TContext,
    options: { now?: number; limit?: number } = {},
  ): Promise<StaleRunRecoveryResult[]> {
    this.recordContext?.(context);
    if (!this.sweepStaleRunsFn) {
      return [];
    }
    return this.sweepStaleRunsFn(context, options);
  }

  private async handleDueTasks(ctx: InngestCronContext): Promise<MaterializedTaskRun[]> {
    const requestId = ctx.event?.data?.requestId;
    const pending = requestId ? this.pendingDueTasks.get(requestId) : undefined;
    const contexts = await this.resolveDueContexts(pending?.context, ctx.event?.data);
    if (contexts.length === 0) {
      return [];
    }
    const now = pending?.now ?? ctx.event?.data?.now;
    const limit = pending?.limit ?? ctx.event?.data?.limit;
    try {
      const runs = await ctx.step.run('materialize-due-tasks', async () => {
        const materialized: MaterializedTaskRun[] = [];
        for (const context of contexts) {
          materialized.push(...await this.taskService.materializeDueTasks(context, {
            now,
            limit,
          }));
        }
        return materialized;
      });
      if (this.sweepStaleRunsFn) {
        await ctx.step.run('sweep-stale-runs', async () => {
          const recovered: StaleRunRecoveryResult[] = [];
          for (const context of contexts) {
            try {
              recovered.push(...await this.sweepStaleRunsFn!(context, { now, limit }));
            } catch (error) {
              getLoggerFor(this).error(`Failed to sweep stale runs for scheduled context: ${String(error)}`);
            }
          }
          return recovered;
        });
      }
      return runs;
    } finally {
      if (requestId) {
        this.pendingDueTasks.delete(requestId);
      }
    }
  }

  private async handleTaskEvent(ctx: InngestTaskEventContext): Promise<MaterializedTaskRun[]> {
    const requestId = ctx.event.data?.requestId;
    const pending = requestId ? this.pendingTaskEvents.get(requestId) : undefined;
    const eventName = pending?.eventName ?? ctx.event.data?.eventName;
    if (!eventName) {
      return [];
    }
    const context = pending?.context ?? await this.resolveSingleContext(ctx.event.data);
    if (!context) {
      return [];
    }
    try {
      return await ctx.step.run('materialize-event-tasks', async () => this.taskService.materializeEventTasks({
        eventName,
        payload: pending?.payload ?? ctx.event.data?.payload,
        causalChain: pending?.causalChain ?? ctx.event.data?.causalChain,
        context,
      }));
    } finally {
      if (requestId) {
        this.pendingTaskEvents.delete(requestId);
      }
    }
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
    const pending = this.pendingDueTasks.get(requestId);
    return {
      event: {
        id: requestId,
        name: this.materializeDueEventName,
        data: {
          source: this.source,
          requestId,
          now: options.now,
          limit: options.limit,
          ...(pending ? this.contextEventData(pending.context) : {}),
        },
      },
      step: {
        run: async <T>(_id: string, fn: () => Promise<T> | T): Promise<T> => fn(),
      },
    };
  }

  private createInlineEventContext(
    requestId: string,
    input: {
      eventName: string;
      payload?: Record<string, unknown>;
      causalChain?: CausalChain;
    },
  ): InngestTaskEventContext {
    const pending = this.pendingTaskEvents.get(requestId);
    return {
      event: {
        id: requestId,
        name: this.taskEventName,
        data: {
          source: this.source,
          requestId,
          ...(pending ? this.contextEventData(pending.context) : {}),
          eventName: input.eventName,
          payload: input.payload,
          ...(input.causalChain ? { causalChain: input.causalChain } : {}),
        },
      },
      step: {
        run: async <T>(_id: string, fn: () => Promise<T> | T): Promise<T> => fn(),
      },
    };
  }

  private async resolveDueContexts(
    pendingContext: TContext | undefined,
    eventData: XpodTaskMaterializeDueEventData | undefined,
  ): Promise<TContext[]> {
    if (pendingContext) {
      return [pendingContext];
    }
    const eventContext = await this.resolveSingleContext(eventData);
    if (eventContext) {
      return [eventContext];
    }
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
    return resolved ?? this.getContext();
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

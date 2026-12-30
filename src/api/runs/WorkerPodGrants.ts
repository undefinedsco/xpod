import { WorkerAction } from '@undefineds.co/models';
import { getLoggerFor } from 'global-logger-factory';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionIdentity';

/**
 * The owner's own Pod grants for what a Worker may do without being asked.
 *
 * A Worker operation is answered without a request only while the device
 * ceiling (`RoutineWorkspaceApprovals`) and a grant in the owner's Pod both
 * allow it. This file is the Pod half: it reads `grantResource` rows, keeps
 * the answer for at most a minute, and matches one operation against them.
 * Nothing here knows which executor sent the operation.
 */

/** The three operation classes a Pod grant can cover; the vocabulary lives in `@undefineds.co/models`. */
export type WorkerActionClass = 'read' | 'edit' | 'test';

export type WorkerGrantRisk = 'low' | 'medium' | 'high';

/** Program-owned declaration: the grant action of each class and the risk the operation carries. */
export const WORKER_ACTION_CLASSES: Readonly<Record<WorkerActionClass, { readonly action: string; readonly risk: WorkerGrantRisk }>> = {
  read: { action: WorkerAction.READ, risk: 'low' },
  edit: { action: WorkerAction.EDIT, risk: 'medium' },
  // Running the project's own test and type-check tools executes workspace code.
  test: { action: WorkerAction.TEST, risk: 'medium' },
};

const RISK_ORDER: readonly WorkerGrantRisk[] = [ 'low', 'medium', 'high' ];

/** `decisionRole` of a grant the owner decided in person. */
export const POD_GRANT_HUMAN_ROLE = 'human';
export const POD_GRANT_ALLOW = 'allow';
export const POD_GRANT_DENY = 'deny';

/** How long one read of the grants may answer. A revocation reaches new operations within this time. */
export const POD_GRANT_CACHE_MS = 60_000;
/** The longest one read of the Pod may take before the operation is asked instead. */
export const POD_GRANT_READ_TIMEOUT_MS = 10_000;
const CACHE_ENTRY_LIMIT = 64;

export interface PodGrantRecord {
  /** The grant resource IRI, named in the audit line. */
  readonly iri: string;
  readonly target: string;
  readonly action: string;
  readonly effect: string;
  readonly decisionBy: string;
  readonly decisionRole: string;
  readonly riskCeiling?: string;
  /** The one assistant this grant was given to; absent when it applies to every assistant. */
  readonly agent?: string;
  readonly revoked: boolean;
}

export interface PodGrantEvidence {
  readonly grant: string;
  readonly action: WorkerActionClass;
}

export interface PodGrantQuery {
  readonly owner: string;
  /** Exact IRIs the grant `target` may be; no prefix or container match. */
  readonly targets: readonly string[];
  readonly actions: readonly WorkerActionClass[];
}

/**
 * The IRIs a grant for this task's work may name: the task's repository when it
 * has one, otherwise its workspace. Never both, and never a containing resource.
 */
export function grantTargets(input: { workspace: string; repository?: string }): string[] {
  return [ input.repository ?? input.workspace ];
}

/** Parse the rows one Pod read returned. A row that cannot be read fails the whole document: nothing is granted from it. */
export function parsePodGrantRows(rows: unknown): PodGrantRecord[] {
  if (!Array.isArray(rows)) throw new Error('The Pod grants are not a list');
  return rows.map((entry): PodGrantRecord => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('A Pod grant is not a record');
    const row = entry as Record<string, unknown>;
    const risk = row.riskCeiling;
    if (risk !== undefined && risk !== null && typeof risk !== 'string') throw new Error('A Pod grant risk ceiling is not text');
    const agent = grantedAgent(row.context);
    return {
      iri: text(row.iri), target: text(row.target), action: text(row.action), effect: text(row.effect),
      decisionBy: text(row.decisionBy), decisionRole: text(row.decisionRole),
      ...(typeof risk === 'string' && { riskCeiling: risk }),
      ...(agent && { agent }),
      revoked: isRevoked(row.revokedAt),
    };
  });
}

/** Clients record a grant given to one assistant as `{ "agent": "<IRI>" }` in its context; other context is free text. */
function grantedAgent(context: unknown): string | undefined {
  if (typeof context !== 'string') return undefined;
  try {
    const agent = (JSON.parse(context) as { agent?: unknown } | null)?.agent;
    return typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
  } catch {
    return undefined;
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) throw new Error('A Pod grant field is not text');
  return value;
}

function isRevoked(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const time = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) throw new Error('A Pod grant revocation time is not a date');
  return true;
}

/**
 * Whether the grants cover every requested action, and which grant covers each.
 *
 * A grant covers an action when it is an unrevoked `allow` decided by the
 * owner in person (`decisionRole` human) for exactly one of the targets, and
 * its risk ceiling, when it has one, is not below the action's risk. A grant
 * given to one named assistant does not cover Workers. Any
 * unrevoked `deny` for the same target and action refuses the operation, whoever
 * decided it. Nothing else matches: no other effect, role or ceiling value.
 */
export function matchPodGrants(rows: readonly PodGrantRecord[], query: PodGrantQuery): PodGrantEvidence[] | undefined {
  const actions = [ ...new Set(query.actions) ];
  if (actions.length === 0) return undefined;
  const found: PodGrantEvidence[] = [];
  for (const action of actions) {
    const { action: iri, risk } = WORKER_ACTION_CLASSES[action];
    const named = rows.filter(row => !row.revoked && row.action === iri && query.targets.includes(row.target));
    if (named.some(row => row.effect === POD_GRANT_DENY)) return undefined;
    const allowing = named.filter(row => row.effect === POD_GRANT_ALLOW && !row.agent && row.decisionBy === query.owner &&
      row.decisionRole === POD_GRANT_HUMAN_ROLE && withinCeiling(row.riskCeiling, risk)).map(row => row.iri).sort();
    if (allowing.length === 0) return undefined;
    found.push({ grant: allowing[0], action });
  }
  return found;
}

function withinCeiling(ceiling: string | undefined, risk: WorkerGrantRisk): boolean {
  if (ceiling === undefined) return true;
  const allowed = RISK_ORDER.indexOf(ceiling as WorkerGrantRisk);
  return allowed >= 0 && allowed >= RISK_ORDER.indexOf(risk);
}

/** The Pod store that reads the owner's grants as that owner, fresh from the Pod, within the signal. */
export interface PodGrantStore<TContext> {
  listAutonomyGrants(context: TContext, options: { signal: AbortSignal }): Promise<unknown>;
}

/**
 * One authority over the owner's Pod: the context is the device's own approved
 * owner context for the scope, never a caller's.
 */
export function createPodGrantAuthority<TContext>(input: {
  store: PodGrantStore<TContext>;
  resolveContext(scope: RunProjectionScope, signal: AbortSignal): Promise<TContext | undefined>;
} & Pick<PodGrantAuthorityOptions, 'ttlMs' | 'timeoutMs' | 'now'>): PodGrantAuthority {
  const { store, resolveContext, ...timing } = input;
  return new PodGrantAuthority({
    ...timing,
    async read(scope, signal) {
      const context = await resolveContext(scope, signal);
      return context === undefined ? undefined : store.listAutonomyGrants(context, { signal });
    },
  });
}

export interface PodGrantAuthorityOptions {
  /**
   * Read the grant rows of one owner's Pod, as that owner. `undefined` means the
   * Pod cannot be opened for this scope. The signal aborts at the deadline.
   */
  read(scope: RunProjectionScope, signal: AbortSignal): Promise<unknown>;
  ttlMs?: number;
  timeoutMs?: number;
  now?(): number;
}

/** Reads and caches the Pod grants per owner, Pod and device, and judges operations against them. */
export class PodGrantAuthority {
  private readonly logger = getLoggerFor(this);
  private readonly cache = new Map<string, { at: number; rows: PodGrantRecord[] }>();
  private readonly reads = new Map<string, Promise<PodGrantRecord[] | undefined>>();

  public constructor(private readonly options: PodGrantAuthorityOptions) {}

  /** The grants covering every requested action, or `undefined` when the owner must be asked. Never rejects. */
  public async authorize(scope: RunProjectionScope, request: Pick<PodGrantQuery, 'targets' | 'actions'>,
    signal: AbortSignal): Promise<PodGrantEvidence[] | undefined> {
    if (signal.aborted) return undefined;
    try {
      const rows = await untilAborted(this.rows(runExecutionScopeKey(scope), scope), signal);
      return rows && matchPodGrants(rows, { ...request, owner: scope.webId });
    } catch {
      return undefined;
    }
  }

  private rows(key: string, scope: RunProjectionScope): Promise<PodGrantRecord[] | undefined> {
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < (this.options.ttlMs ?? POD_GRANT_CACHE_MS) && now >= hit.at) return Promise.resolve(hit.rows);
    // An expired answer is gone before the next read starts, so a failed read can never fall back to it.
    this.cache.delete(key);
    const running = this.reads.get(key);
    if (running) return running;
    const read = this.read(scope).then(rows => {
      if (rows) this.remember(key, now, rows);
      return rows;
    }).finally(() => this.reads.delete(key));
    this.reads.set(key, read);
    return read;
  }

  private async read(scope: RunProjectionScope): Promise<PodGrantRecord[] | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? POD_GRANT_READ_TIMEOUT_MS);
    timer.unref?.();
    try {
      const raw = await untilAborted(this.options.read(scope, controller.signal), controller.signal);
      return raw === undefined ? undefined : parsePodGrantRows(raw);
    } catch (error) {
      this.logger.warn(`Pod grants could not be read (${controller.signal.aborted ? 'timed out' : (error as Error)?.name ?? 'error'}); asking instead`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The answer is dated at the start of its read, the conservative end. */
  private remember(key: string, startedAt: number, rows: PodGrantRecord[]): void {
    if (this.cache.size >= CACHE_ENTRY_LIMIT) {
      const now = this.now();
      for (const [ name, entry ] of this.cache) {
        if (now - entry.at >= (this.options.ttlMs ?? POD_GRANT_CACHE_MS)) this.cache.delete(name);
      }
      if (this.cache.size >= CACHE_ENTRY_LIMIT) this.cache.delete(this.cache.keys().next().value as string);
    }
    this.cache.set(key, { at: startedAt, rows });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Resolve with the promise, or reject as soon as the signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('Aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

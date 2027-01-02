import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { SuperAgentBindingStatus, superAgentBindingResource } from '@undefineds.co/models';
import { createDefaultScannerRegistry, defaultPiSessionRoots, executeContinuation } from '@undefineds.co/xpod-client';
import type { AgentWorkerLogin } from './AgentWorkerPodAccess';
import { PodDocumentChanges } from './PodDocumentChanges';

/** How often the document is read even when no change was announced. */
const CHECK_MS = 60_000;
/** How long several changes in a row are collected before anybody is told. */
const SETTLE_MS = 20_000;
/** How often the promoted sessions are listed. */
const SESSIONS_MS = 300_000;
/** Least time between two messages to one session, so that sessions cannot keep waking each other. */
const SESSION_PAUSE_MS = 600_000;
/** A session that worked this recently is taken for the author of a change that names it. */
const AUTHOR_MS = 120_000;
const LINE_CHARS = 700;
const LINES_CHARS = 3_000;
/** Too short a name would be found in unrelated text. */
const NAME_CHARS = 8;

export interface SuperAgentSession {
  sessionKey: string;
  harnessId: string;
  nativeSessionId: string;
  deviceId: string;
  roadmapUrl?: string | null;
}

/** The sessions on this machine. */
export interface LocalSessions {
  /** When the session last worked, or nothing when it is not on this machine. */
  workedAt(session: SuperAgentSession): Promise<number | undefined>;
  /** Gives the session one more turn. False when it is busy and has to be told later. */
  tell(session: SuperAgentSession, prompt: string): Promise<boolean>;
}

interface DocumentState {
  seen: string;
  /** Lines a session still has to be told, by session key. */
  pending: Record<string, string[]>;
  toldAt: Record<string, number>;
}

export interface SuperAgentUpdatesOptions {
  login: Pick<AgentWorkerLogin, 'podIri' | 'webId'>;
  /** Private directory for what was already seen, so nothing is missed or repeated after a restart. */
  root: string;
  deviceId: string;
  podFetch(): Promise<typeof fetch | undefined>;
  report(message: string): void;
  /** Test seams: who is promoted according to the Pod, and the sessions of this machine. */
  promoted?: () => Promise<SuperAgentSession[]>;
  sessions?: LocalSessions;
  now?: () => number;
  checkMs?: number;
  settleMs?: number;
}

/**
 * Tells the promoted sessions of this machine what changed in the roadmap they
 * align with, and starts the ones that are not running.
 *
 * Only a session that is named in a changed line is told, by the first eight
 * characters of its id. A change made while the session itself was at work is
 * taken for its own.
 */
export class SuperAgentUpdates {
  private readonly closed = new AbortController();
  private readonly watched = new Map<string, Promise<void>>();
  private readonly delivering = new Map<string, Promise<void>>();
  private promoted: SuperAgentSession[] = [];
  private running?: Promise<void>;
  private readonly local: LocalSessions;

  public constructor(private readonly options: SuperAgentUpdatesOptions) {
    this.local = options.sessions ?? localSessions();
  }

  public start(): void {
    this.running ??= this.run();
  }

  public async close(): Promise<void> {
    this.closed.abort();
    await this.running;
    // A session goes on with its turn without this worker, so it is not waited for.
    await Promise.all(this.watched.values());
  }

  private async run(): Promise<void> {
    const { signal } = this.closed;
    while (!signal.aborted) {
      try {
        const promoted = await (this.options.promoted ?? (() => this.readPromoted()))();
        this.promoted = promoted.filter(({ deviceId }) => deviceId === this.options.deviceId);
        for (const { roadmapUrl } of this.promoted) {
          // The owner's login is used to read it, so it never leaves their Pod.
          if (!roadmapUrl?.startsWith(this.options.login.podIri) || this.watched.has(roadmapUrl)) continue;
          this.watched.set(roadmapUrl, this.watch(roadmapUrl));
        }
      } catch {
        // A Pod without promoted sessions has nothing to follow; an unreachable one is read again.
      }
      await pause(SESSIONS_MS, signal);
    }
  }

  private async watch(document: string): Promise<void> {
    const { signal } = this.closed;
    const { podFetch, settleMs = SETTLE_MS, checkMs = CHECK_MS } = this.options;
    const changes = new PodDocumentChanges({ topic: document, podFetch });
    const file = path.join(this.options.root, `${createHash('sha256').update(document).digest('hex').slice(0, 32)}.json`);
    let failed = false;
    try {
      let state = await readJsonState<DocumentState>(file);
      while (!signal.aborted) {
        try {
          let text = await this.read(document);
          if (!state) {
            state = { seen: text, pending: {}, toldAt: {} };
            await saveJsonState(file, state);
          } else if (text !== state.seen) {
            const workedAt = await this.workedAt(document);
            await pause(settleMs, signal);
            if (signal.aborted) return;
            text = await this.read(document);
            this.collect(state, text, document, workedAt);
            await saveJsonState(file, state);
          }
          this.deliver(document, state, file);
          failed = false;
        } catch (error) {
          if (signal.aborted) return;
          if (!failed) this.options.report(`The roadmap of your superagents could not be followed: ${error instanceof Error ? error.message : String(error)}. Trying again.`);
          failed = true;
        }
        await changes.wait(checkMs, signal);
      }
    } finally {
      await changes.close();
    }
  }

  private collect(state: DocumentState, text: string, document: string, workedAt: ReadonlyMap<string, number>): void {
    const before = new Set(state.seen.split('\n'));
    const changed = text.split('\n').filter(line => line.trim() && !before.has(line));
    const now = this.now();
    for (const session of this.promoted) {
      if (session.roadmapUrl !== document || session.nativeSessionId.length < NAME_CHARS) continue;
      const lines = changed.filter(line => line.includes(session.nativeSessionId.slice(0, NAME_CHARS)));
      if (lines.length === 0 || this.delivering.has(session.sessionKey) || now - (workedAt.get(session.sessionKey) ?? 0) < AUTHOR_MS) continue;
      state.pending[session.sessionKey] = [ ...new Set([ ...state.pending[session.sessionKey] ?? [], ...lines ]) ];
    }
    state.seen = text;
  }

  private deliver(document: string, state: DocumentState, file: string): void {
    for (const [ sessionKey, lines ] of Object.entries(state.pending)) {
      const session = this.promoted.find(candidate => candidate.sessionKey === sessionKey);
      // Kept until the Pod was read; a session that is no longer promoted is simply never told.
      if (!session) continue;
      if (this.delivering.has(sessionKey) || this.now() - (state.toldAt[sessionKey] ?? 0) < SESSION_PAUSE_MS) continue;
      const delivery = this.tell(session, document, lines).then(async told => {
        state.toldAt[sessionKey] = this.now();
        if (told) {
          const rest = (state.pending[sessionKey] ?? []).filter(line => !lines.includes(line));
          if (rest.length > 0) state.pending[sessionKey] = rest;
          else delete state.pending[sessionKey];
        }
        await saveJsonState(file, state);
      }).catch(() => undefined).finally(() => { this.delivering.delete(sessionKey); });
      this.delivering.set(sessionKey, delivery);
    }
  }

  private async tell(session: SuperAgentSession, document: string, lines: readonly string[]): Promise<boolean> {
    try {
      return await this.local.tell(session, updatePrompt(document, lines));
    } catch (error) {
      // Trying again would only fail again, or tell the session twice.
      this.options.report(`A superagent could not be told about a change of its roadmap: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  }

  private async workedAt(document: string): Promise<Map<string, number>> {
    const sessions = this.promoted.filter(session => session.roadmapUrl === document);
    return new Map(await Promise.all(sessions.map(async session =>
      [ session.sessionKey, await this.local.workedAt(session) ?? 0 ] as const)));
  }

  private async readPromoted(): Promise<SuperAgentSession[]> {
    const { login, podFetch } = this.options;
    const fetchPod = await podFetch();
    if (!fetchPod) throw new Error('The login was removed');
    const db = drizzle({ fetch: fetchPod, info: { webId: login.webId, isLoggedIn: true } } as never,
      { podUrl: login.podIri, schema: { superAgentBindingResource } } as never);
    const rows = await db.select().from(superAgentBindingResource) as Array<typeof superAgentBindingResource.$inferSelect>;
    return rows.filter(row => row.status === SuperAgentBindingStatus.PROMOTED);
  }

  private async read(document: string): Promise<string> {
    const fetchPod = await this.options.podFetch();
    if (!fetchPod) throw new Error('the login was removed');
    const response = await fetchPod(document, {
      headers: { accept: 'text/markdown, */*;q=0.1' }, signal: AbortSignal.any([ this.closed.signal, AbortSignal.timeout(30_000) ]),
    });
    if (response.ok) return response.text();
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`the Pod answered HTTP ${response.status}`);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function localSessions(): LocalSessions {
  const scanners = createDefaultScannerRegistry();
  const find = async ({ harnessId, nativeSessionId }: SuperAgentSession) =>
    (await scanners.scan({ harnessIds: [ harnessId ], nativeSessionId, limit: 1 })).find(found => found.nativeSessionId === nativeSessionId);
  return {
    workedAt: async session => {
      const found = await find(session);
      return found && Date.parse(found.updatedAt);
    },
    tell: async (session, prompt) => {
      const found = await find(session);
      if (!found) throw new Error('its session is no longer on this machine');
      const result = await executeContinuation({
        harnessId: session.harnessId, nativeSessionId: session.nativeSessionId, prompt, mode: 'resume',
        sourcePath: found.sourcePath, cwd: found.cwd, ...(session.harnessId === 'pi' && { allowedSessionRoots: defaultPiSessionRoots() }),
      });
      if (!result.ok && result.code !== 'session_busy') throw new Error(result.message);
      return result.ok;
    },
  };
}

function updatePrompt(document: string, lines: readonly string[]): string {
  let listed = '';
  let left = 0;
  for (const line of lines) {
    const next = `${line.slice(0, LINE_CHARS)}\n`;
    if (listed.length + next.length > LINES_CHARS) left += 1;
    else listed += next;
  }
  return [
    `The roadmap you align with changed in lines that name you: ${document}`,
    'Read it again before you act. Take up what is yours, write its state back with If-Match, and reply in one sentence when there is nothing to do.',
    `Changed lines${left > 0 ? ` (${left} more in the document)` : ''}:\n${listed.trimEnd()}`,
  ].join('\n\n');
}

export async function readJsonState<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export async function saveJsonState(file: string, state: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.next`;
  await writeFile(next, JSON.stringify(state), { mode: 0o600 });
  await rename(next, file);
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => undefined);
}

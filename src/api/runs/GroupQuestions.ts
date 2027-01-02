import { createHash } from 'node:crypto';
import { drizzle, eq } from '@undefineds.co/drizzle-solid';
import { inputRequestResource, sessionResource } from '@undefineds.co/models';
import type { AgentWorkerLogin } from './AgentWorkerPodAccess';

/** Something somebody in a group asked the assistant that only its owner can answer. */
export interface GroupQuestion {
  roomId: string;
  /** The message it came from; the answer replies to it. */
  eventId: string;
  /** What the owner reads. */
  prompt: string;
  /** What was written in the group, word for word. */
  asked: string;
}
export interface AnsweredGroupQuestion extends GroupQuestion { id: string; response: string }

/** The owner's inbox, as far as group questions need it. */
export interface GroupQuestions {
  ask(question: GroupQuestion): Promise<void>;
  /** Questions the owner answered that the group was not told about yet, and whether any is still open. */
  answered(): Promise<{ answered: AnsweredGroupQuestion[]; open: boolean }>;
  told(id: string): Promise<void>;
}

const KIND = 'group-question';
const TOLD = 'told-the-group';
const OPEN_MS = 3 * 24 * 60 * 60_000;

/** Kept in the owner's Pod, so it waits for them on any device and outlives a restart of this one. */
export function createGroupQuestions({ login, podFetch }: {
  login: Pick<AgentWorkerLogin, 'podIri' | 'webId'>; podFetch(): Promise<typeof fetch | undefined>;
}): GroupQuestions {
  const open = async () => {
    const fetchPod = await podFetch();
    if (!fetchPod) throw new Error('The login no longer opens this Pod');
    return drizzle({ fetch: fetchPod, info: { webId: login.webId, isLoggedIn: true } } as never,
      { podUrl: login.podIri, schema: { inputRequestResource, sessionResource } } as never);
  };
  return {
    async ask(question) {
      const db = await open();
      const createdAt = new Date();
      const key = createHash('sha256').update(JSON.stringify([ question.roomId, question.eventId ])).digest('hex').slice(0, 32);
      const session = { id: sessionResource.buildId({ id: `group_${createHash('sha256').update(question.roomId).digest('hex').slice(0, 32)}`, createdAt }), createdAt };
      await db.insert(sessionResource).values({ ...session, owner: login.webId, tool: 'group', status: 'active', updatedAt: createdAt } as never);
      await db.insert(inputRequestResource).values({
        id: inputRequestResource.buildId({ id: `group_${key}`, createdAt }), session: db.resolveRowIri(sessionResource, session as never),
        requestKind: KIND, prompt: question.prompt, status: 'pending', assignedTo: login.webId, createdAt, expiresAt: new Date(createdAt.getTime() + OPEN_MS),
        context: JSON.stringify({ roomId: question.roomId, eventId: question.eventId, asked: question.asked }),
      } as never);
    },
    async answered() {
      const db = await open();
      const rows = await db.select().from(inputRequestResource).where(eq(inputRequestResource.requestKind, KIND)) as Array<typeof inputRequestResource.$inferSelect>;
      return {
        open: rows.some(row => row.status === 'pending' && new Date(row.expiresAt ?? 0).getTime() > Date.now()),
        answered: rows.flatMap(row => {
          if (row.status !== 'resolved' || row.reason === TOLD || !row.response) return [];
          const context = readContext(row.context);
          return context ? [ { id: row.id, prompt: row.prompt, response: row.response, ...context } ] : [];
        }),
      };
    },
    async told(id) {
      await (await open()).updateById(inputRequestResource, id, { reason: TOLD } as never);
    },
  };
}

function readContext(value: string | null | undefined): Pick<GroupQuestion, 'roomId' | 'eventId' | 'asked'> | undefined {
  try {
    const { roomId, eventId, asked } = JSON.parse(value ?? '') as Record<string, unknown>;
    return typeof roomId === 'string' && typeof eventId === 'string' && typeof asked === 'string' ? { roomId, eventId, asked } : undefined;
  } catch {
    return undefined;
  }
}

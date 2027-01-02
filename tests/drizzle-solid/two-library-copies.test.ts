import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { messageTable } from '@undefineds.co/models';

const pod = 'https://pod.example/alice/';

/** The compiled server requires drizzle-solid, while the ES module models import their own copy of it. */
describe('selecting shared models through the copy the compiled server loads', () => {
  it('returns the named columns', async () => {
    const { drizzle } = createRequire(import.meta.url)('@undefineds.co/drizzle-solid') as typeof import('@undefineds.co/drizzle-solid');
    const subject = `${pod}.data/chat/default/2027/01/02/messages.ttl#m1`;
    const queries: string[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      queries.push(String(init?.body ?? url.searchParams.get('query') ?? url.pathname));
      return Response.json({ head: { vars: [ 'subject', 'content' ] }, results: { bindings: [
        { subject: { type: 'uri', value: subject }, content: { type: 'literal', value: 'hello' } },
      ] } }, { headers: { 'content-type': 'application/sparql-results+json' } });
    };
    const db = drizzle({ fetch, info: { isLoggedIn: true, webId: `${pod}profile/card#me` } } as never, { podUrl: pod, resourcePreparation: 'off' });
    const Message = messageTable as any;

    const rows = await db.select({ id: Message.id, content: Message.content } as never).from(Message).execute() as Array<{ content: string }>;

    expect(rows.map(({ content }) => content)).toEqual([ 'hello' ]);
    // A nested query for inline objects can end a database process that is being written to.
    expect(queries.join('\n')).not.toContain('__inline');
  });
});

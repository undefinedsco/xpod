import { expect, test } from 'bun:test';
import { patchPodResourceConditionally, type GatewayClientConfig } from '@undefineds.co/xpod-client';

const patch = { relativePath: 'tasks.ttl', body: 'INSERT DATA {}', contentType: 'application/sparql-update' };

test('the distributed client enforces a condition before sending a Pod PATCH', async () => {
  const sent: Headers[] = [];
  const client: GatewayClientConfig = {
    podUrl: 'https://pod.example/alice/', token: 'synthetic',
    fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('PATCH');
      sent.push(new Headers(init?.headers));
      return new Response(null, { status: 205 });
    }) as typeof fetch,
  };
  await patchPodResourceConditionally(client, patch, { ifMatch: '"version-one"' });
  await patchPodResourceConditionally(client, patch, { ifNoneMatch: '*' });
  expect(sent.map(headers => [ headers.get('if-match'), headers.get('if-none-match') ])).toEqual([
    [ '"version-one"', null ], [ null, '*' ],
  ]);
  // A missing or mixed condition from a JavaScript or older caller must never become an unconditional write.
  for (const invalid of [ undefined, null, false, true, 'etag', 2, [], {}, { ifMatch: '*' }, { ifMatch: 'W/"x"' }, { ifNoneMatch: '' },
    { ifMatch: '"x"', ifNoneMatch: '*' }, { ifMatch: '"one", "two"' } ]) {
    await expect(patchPodResourceConditionally(client, patch, invalid as never)).rejects.toMatchObject({ code: 'invalid_argument' });
  }
  expect(sent).toHaveLength(2);
});

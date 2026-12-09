import { createRequire } from 'node:module';
import { RDF, UDFS } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { decideApproval } from '../../ui/src/shell/shell-state';

const approval = 'https://pod.example/tasks/approvals.ttl#pending';
const owner = 'https://pod.example/profile/card#me';

function approvalTransport() {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') return new Response(null, { status: 204 });
    return new Response(`<${approval}> <${RDF.type}> <${UDFS.ApprovalRequest}> ; <${UDFS.status}> "pending" .`, {
      headers: { 'content-type': 'text/turtle', etag: '"approval-revision"' },
    });
  });
}

it('does not send an approval PUT when the serializer returns no Turtle', async () => {
  // Each workspace resolves n3 relative to its own installed Models package.
  const writers = new Set(['../../package.json', '../../ui/package.json'].map(manifest => {
    const consumer = createRequire(new URL(manifest, import.meta.url));
    const models = createRequire(consumer.resolve('@undefineds.co/models'));
    const n3 = models('n3') as typeof import('n3');
    return n3.Writer.prototype;
  }));
  const replacements = [...writers].map(writer => vi.spyOn(writer, 'end').mockImplementation(callback => {
    if (callback) Reflect.apply(callback, undefined, [null]);
  }));
  const transport = approvalTransport();
  try {
    const settled = decideApproval(transport, approval, owner, 'approved');
    await expect(settled).rejects.toThrow('Approval serialization did not produce Turtle.');
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    for (const replacement of replacements) replacement.mockRestore();
  }
});

it('writes the serialized decision once with the read document ETag', async () => {
  const transport = approvalTransport();
  await decideApproval(transport, approval, owner, 'approved');
  expect(transport).toHaveBeenCalledTimes(2);
  const request = transport.mock.calls[1]?.[1];
  expect(request?.method).toBe('PUT');
  expect(new Headers(request?.headers).get('if-match')).toBe('"approval-revision"');
  expect(request?.body).toEqual(expect.stringContaining('"approved"'));
});

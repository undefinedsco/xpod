import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { expect, it } from 'vitest';
import {
  DeliverableContentConflictError,
  DeliverableDestinationError,
  DeliverableWriteUnconfirmedError,
  resolveDeliverableDestination,
  saveSelectedDeliverable,
  type DeliverableFileDraft,
} from '../../ui/src/pages/tasks/run-deliverable-file';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const RUN_ID = 'task/work/2026/11/25/runs.ttl#run_selected_deliverable';

async function testRoot(): Promise<string> {
  const fixtureDir = path.resolve('.test-data', 'selected-deliverable', 'real-pod');
  await mkdir(fixtureDir, { recursive: true });
  return mkdtemp(path.join(fixtureDir, 'pod-'));
}

function draft(destination: string, bytes: Uint8Array, fileName = 'review.bin'): DeliverableFileDraft {
  return { fileName, bytes, destination };
}

async function ensureContainer(authFetch: typeof fetch, podUrl: string, name: string): Promise<string> {
  const url = new URL(name, podUrl);
  const created = await authFetch(url, {
    method: 'PUT',
    headers: {
      'content-type': 'text/turtle', 'if-none-match': '*',
      link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"',
    },
    body: '',
  });
  expect([201, 205, 409]).toContain(created.status);
  await created.arrayBuffer();
  return url.href;
}

async function readBytes(authFetch: typeof fetch, url: string): Promise<{ status: number; bytes?: Uint8Array; contentType: string | null }> {
  const response = await authFetch(url);
  const contentType = response.headers.get('content-type');
  if (!response.ok) {
    await response.arrayBuffer();
    return { status: response.status, contentType };
  }
  return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()), contentType };
}

it('saves only an explicitly selected raw deliverable to a disposable Pod', async () => {
  const root = await testRoot();
  const stack = new XpodTestStack();
  try {
    await stack.start('local', {
      runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', open: false, authMode: 'acp', logLevel: 'error',
    });
    const owner = await setupAccount(stack.baseUrl, 'selected-deliverable');
    const other = await setupAccount(stack.baseUrl, 'selected-deliverable-other');
    expect(owner).toBeTruthy();
    expect(other).toBeTruthy();
    const session = await loginWithClientCredentials(owner!);
    const otherSession = await loginWithClientCredentials(other!);
    const scope = { webId: owner!.webId, podIri: owner!.podUrl, runId: RUN_ID };

    const container = await ensureContainer(session.fetch, owner!.podUrl, 'deliverables/');
    const target = resolveDeliverableDestination(owner!.podUrl, 'deliverables/', 'review.bin');
    expect(target).toBe(`${container}review.bin`);

    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0x7f, 0x0a, 0x00]);
    for (const destination of [new URL('deliverables/other.bin', other!.podUrl).href, `https://outside.example/${owner!.podUrl}`]) {
      await expect(saveSelectedDeliverable({ fetch: session.fetch, scope, draft: draft(destination, bytes) }))
        .rejects.toBeInstanceOf(DeliverableDestinationError);
    }
    expect(await readBytes(session.fetch, target)).toMatchObject({ status: 404 });

    // An explicit confirmation writes opaque bytes once and reads the same bytes back.
    await expect(saveSelectedDeliverable({ fetch: session.fetch, scope, draft: draft(target, bytes) })).resolves.toEqual({
      uri: target, fileName: 'review.bin', byteLength: bytes.byteLength,
      contentType: 'application/octet-stream', confirmedExisting: false,
    });
    expect(await readBytes(session.fetch, target)).toEqual({
      status: 200, bytes, contentType: 'application/octet-stream',
    });

    // A receipt can be lost after the Pod committed the write. Retrying the
    // exact draft must confirm the same resource rather than duplicate it.
    const retryTarget = resolveDeliverableDestination(owner!.podUrl, 'deliverables/', 'retry.bin');
    expect(retryTarget).not.toBe(target);
    const committed = 'new selected content';
    const dropReceipt: typeof fetch = async (input, init) => {
      const response = await session.fetch(input, init);
      if (init?.method === 'PUT') {
        expect(response.status).toBe(201);
        await response.arrayBuffer();
        throw new TypeError('Connection dropped after the Pod committed the file');
      }
      return response;
    };
    const recovering = draft(retryTarget, new TextEncoder().encode(committed));
    await expect(saveSelectedDeliverable({ fetch: dropReceipt, scope, draft: recovering }))
      .rejects.toBeInstanceOf(DeliverableWriteUnconfirmedError);
    await expect(saveSelectedDeliverable({ fetch: session.fetch, scope, draft: recovering }))
      .resolves.toMatchObject({ uri: retryTarget, confirmedExisting: true });
    expect(await readBytes(session.fetch, retryTarget)).toEqual({
      status: 200, bytes: new TextEncoder().encode(committed), contentType: 'application/octet-stream',
    });

    // Different content at an occupied destination is a conflict, never an overwrite.
    const replacement = new TextEncoder().encode('owner replacement');
    await expect(saveSelectedDeliverable({ fetch: session.fetch, scope, draft: draft(retryTarget, replacement) }))
      .rejects.toBeInstanceOf(DeliverableContentConflictError);
    expect(await readBytes(session.fetch, retryTarget)).toEqual({
      status: 200, bytes: new TextEncoder().encode(committed), contentType: 'application/octet-stream',
    });

    const peerRead = await otherSession.fetch(target, { method: 'HEAD' });
    expect([401, 403]).toContain(peerRead.status);
  } finally {
    try {
      await stack.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90_000);

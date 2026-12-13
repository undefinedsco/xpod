import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { LocalSolidFS, PodSolidFsSyncer, SolidFsConflictError, resolvePodResourceUrl } from '../../src/solidfs';
import type { SolidFsChange, SolidFsManifest } from '../../src/solidfs';

const TEST_DATA_ROOT = path.resolve('.test-data', 'pod-solidfs-syncer');
async function tempWorkspace(): Promise<string> {
  await mkdir(TEST_DATA_ROOT, { recursive: true });
  return mkdtemp(path.join(TEST_DATA_ROOT, 'case-'));
}

describe('PodSolidFsSyncer', () => {
  it('resolves workspace-relative file paths to Pod resource URLs', () => {
    const change = rdfChange('notes/data.ttl', '/tmp/data.ttl', 'updated');
    const manifest = manifestFor('https://pod.example/alice/projects/demo/');

    expect(resolvePodResourceUrl(change, manifest)).toBe('https://pod.example/alice/projects/demo/notes/data.ttl');
  });

  it('uses a change IRI as the canonical Pod resource URL when present', () => {
    const change = {
      ...rdfChange('ignored/data.ttl', '/tmp/data.ttl', 'updated'),
        resource: 'https://pod.example/alice/.data/chat/default/index.ttl',
    };
    const manifest = manifestFor('https://pod.example/alice/projects/demo/');

    expect(resolvePodResourceUrl(change, manifest)).toBe('https://pod.example/alice/.data/chat/default/index.ttl');
  });

  it('commits direct Markdown and text changes through the Pod HTTP authority', async () => {
    const root = await tempWorkspace();
    const workspace = 'https://pod.example/alice/project/';
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 201 }));
    const fs = new LocalSolidFS({ syncer: new PodSolidFsSyncer({ fetch: fetchMock as unknown as typeof fetch }) });
    try {
      const materialized = await fs.prepare({
        workspace, sourcePath: root, projection: 'direct',
        context: {
          auth: { type: 'solid', webId: 'https://pod.example/alice#me', accessToken: 'fixture-token', tokenType: 'Bearer' },
        },
      });
      await writeFile(path.join(root, 'notes.md'), '# Pod note');
      await writeFile(path.join(root, 'run.log'), 'Task output');
      await writeFile(path.join(root, 'untracked.bin'), new Uint8Array([0, 1]));
      await materialized.commit();
      expect(fetchMock.mock.calls.map(([url, init]) => ({
        url, method: init.method, contentType: new Headers(init.headers).get('Content-Type'),
      }))).toEqual([
        { url: workspace + 'notes.md', method: 'PUT', contentType: 'text/markdown' },
        { url: workspace + 'run.log', method: 'PUT', contentType: 'text/plain' },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('PUTs changed RDF files through the authenticated Pod HTTP surface', async () => {
    const root = await tempWorkspace();
    const filePath = path.join(root, 'data.ttl');
    await writeFile(filePath, '<#me> <https://schema.org/name> "Alice" .\n', 'utf8');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    const syncer = new PodSolidFsSyncer({ fetch: fetchMock as any });

    try {
      await syncer.sync(
        rdfChange('data.ttl', filePath, 'updated'),
        manifestFor('https://pod.example/alice/projects/demo/'),
        {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'token-123',
            tokenType: 'Bearer',
          },
        },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/projects/demo/data.ttl');
      expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
      expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer token-123');
      expect(fetchMock.mock.calls[0][1].headers.get('Content-Type')).toBe('text/turtle');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('PUTs standard RDF/XML files through the authenticated Pod HTTP surface', async () => {
    const root = await tempWorkspace();
    const filePath = path.join(root, 'ontology.owl');
    await writeFile(filePath, '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>', 'utf8');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    const syncer = new PodSolidFsSyncer({ fetch: fetchMock as any });

    try {
      await syncer.sync(
        rdfChange('ontology.owl', filePath, 'updated', 'application/rdf+xml'),
        manifestFor('https://pod.example/alice/projects/demo/'),
        {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'token-123',
            tokenType: 'Bearer',
          },
        },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/projects/demo/ontology.owl');
      expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
      expect(fetchMock.mock.calls[0][1].headers.get('Content-Type')).toBe('application/rdf+xml');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('PUTs changed non-RDF workspace files through the authenticated Pod HTTP surface', async () => {
    const root = await tempWorkspace();
    const filePath = path.join(root, 'marker.txt');
    await writeFile(filePath, 'XPOD_TASK_abc\n', 'utf8');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    const syncer = new PodSolidFsSyncer({ fetch: fetchMock as any });

    try {
      await syncer.sync(
        {
          path: 'marker.txt',
          source: 'pod-http',
          sourcePath: filePath,
          contentType: 'text/plain',
          projection: 'direct',
          type: 'created',
        },
        manifestFor('https://pod.example/alice/acceptance/task-1/'),
        {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'token-123',
            tokenType: 'Bearer',
          },
        },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/acceptance/task-1/marker.txt');
      expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
      expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer token-123');
      expect(fetchMock.mock.calls[0][1].headers.get('Content-Type')).toBe('text/plain');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('round-trips arbitrary binary bytes through the Pod resource URL without re-encoding', async () => {
    const root = await tempWorkspace();
    const filePath = path.join(root, 'blob.bin');
    const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0a, 0x00]);
    await writeFile(filePath, bytes);
    let uploaded: Buffer | undefined;
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      uploaded = Buffer.from(await new Response(init.body as any).arrayBuffer());
      return new Response('"etag"', { status: 201, headers: { etag: '"etag"' } });
    });
    const syncer = new PodSolidFsSyncer({ fetch: fetchMock as any });

    try {
      await syncer.sync(
        {
          path: 'blob.bin',
          source: 'pod-http',
          sourcePath: filePath,
          contentType: 'application/octet-stream',
          projection: 'direct',
          type: 'created',
        },
        manifestFor('https://pod.example/alice/acceptance/task-1/'),
        {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'token-123',
            tokenType: 'Bearer',
          },
        },
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/acceptance/task-1/blob.bin');
      expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
      expect(fetchMock.mock.calls[0][1].headers.get('Content-Type')).toBe('application/octet-stream');
      expect(uploaded && uploaded.equals(bytes)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('DELETEs removed RDF files with shared authenticated Pod transport and ignores non-Pod workspaces', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const syncer = new PodSolidFsSyncer({
      fetch: fetchMock as any,
      podAccess: { getPodFetch: async () => async (input, init) => {
        const headers = new Headers(init?.headers); headers.set('Authorization', 'Bearer token-from-client-credentials');
        return fetchMock(input, { ...init, headers });
      } },
    });

    await syncer.sync(
      rdfChange('data.ttl', '/tmp/data.ttl', 'deleted'),
      manifestFor('https://pod.example/alice/projects/demo/'),
      {
        auth: {
          type: 'solid',
          webId: 'https://pod.example/alice/profile/card#me',
          clientId: 'client-id',
          clientSecret: 'client-secret',
        },
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
    expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer token-from-client-credentials');

    await syncer.sync(
      rdfChange('data.ttl', '/tmp/data.ttl', 'updated'),
      manifestFor('file:///tmp/workspace/'),
      {
        auth: {
          type: 'solid',
          webId: 'https://pod.example/alice/profile/card#me',
          accessToken: 'token-123',
        },
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends If-Match when sourceVersion is an HTTP ETag and raises SolidFsConflictError on 412/409', async () => {
    const root = await tempWorkspace();
    const filePath = path.join(root, 'doc.ttl');
    await writeFile(filePath, '<#a> <https://schema.org/name> "v2" .\n', 'utf8');
    const authContext = {
      auth: {
        type: 'solid',
        webId: 'https://pod.example/alice/profile/card#me',
        accessToken: 'token-123',
        tokenType: 'Bearer',
      },
    };
    const manifest = manifestFor('https://pod.example/alice/projects/demo/');

    try {
      const putConflictFetch = vi.fn().mockResolvedValue(
        new Response('Precondition Failed', { status: 412, headers: { etag: '"etag-2"' } }),
      );
      const putSyncer = new PodSolidFsSyncer({ fetch: putConflictFetch as any });
      await expect(putSyncer.sync(
        { ...rdfChange('doc.ttl', filePath, 'updated'), sourceVersion: '"etag-1"' },
        manifest,
        authContext,
      )).rejects.toBeInstanceOf(SolidFsConflictError);
      expect(putConflictFetch.mock.calls[0][1].headers.get('If-Match')).toBe('"etag-1"');

      const deleteConflictFetch = vi.fn().mockResolvedValue(
        new Response('Conflict', { status: 409, headers: { etag: '"etag-3"' } }),
      );
      const deleteSyncer = new PodSolidFsSyncer({ fetch: deleteConflictFetch as any });
      await expect(deleteSyncer.sync(
        { ...rdfChange('doc.ttl', filePath, 'deleted'), sourceVersion: 'W/"etag-2"' },
        manifest,
        authContext,
      )).rejects.toBeInstanceOf(SolidFsConflictError);
      expect(deleteConflictFetch.mock.calls[0][1].headers.get('If-Match')).toBe('W/"etag-2"');

      // Local filesystem hashes are not HTTP ETags and must not be forwarded as If-Match.
      const okFetch = vi.fn().mockResolvedValue(new Response(null, { status: 205 }));
      const okSyncer = new PodSolidFsSyncer({ fetch: okFetch as any });
      await okSyncer.sync(
        { ...rdfChange('doc.ttl', filePath, 'updated'), sourceVersion: '42:1700000000:deadbeef' },
        manifest,
        authContext,
      );
      expect(okFetch.mock.calls[0][1].headers.get('If-Match')).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function rdfChange(
  pathValue: string,
  sourcePath: string,
  type: SolidFsChange['type'],
  contentType = 'text/turtle',
): SolidFsChange {
  return {
    path: pathValue,
    source: 'pod-http',
    sourcePath,
    contentType,
    projection: 'direct',
    type,
  };
}

function manifestFor(workspace: string): SolidFsManifest {
  return {
    workspace,
    cwd: '/tmp/workspace',
    projection: 'direct',
    entries: [],
  };
}

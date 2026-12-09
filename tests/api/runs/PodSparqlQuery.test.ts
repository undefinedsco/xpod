import { describe, expect, it, vi } from 'vitest';
import {
  approvalResource,
  evidenceResource,
  messageResource,
  reportResource,
  runResource,
  taskResource,
  threadResource,
} from '@undefineds.co/models';
import {
  buildPodSparqlSchemaSummary,
  DEFAULT_POD_SPARQL_LIMIT,
  DEFAULT_POD_SPARQL_SCOPE,
  executeReadOnlyPodSparql,
  formatPodSparqlSchemaAsText,
  MAX_POD_SPARQL_LIMIT,
  normalizePodSparqlScope,
  PodSparqlError,
  validateReadOnlyPodSparql,
} from '../../../src/api/runs/PodSparqlQuery';

describe('PodSparqlQuery', () => {
  describe('buildPodSparqlSchemaSummary', () => {
    it('reflects canonical classes, container paths, and predicates from @undefineds.co/models', () => {
      const summary = buildPodSparqlSchemaSummary();

      expect(summary.version).toBe(1);
      expect(summary.defaultScope).toBe(DEFAULT_POD_SPARQL_SCOPE);
      expect(summary.defaultLimit).toBe(DEFAULT_POD_SPARQL_LIMIT);
      expect(summary.maxLimit).toBe(MAX_POD_SPARQL_LIMIT);
      expect(summary.forbiddenScopeRoots).toEqual(['settings', '.internal', '.well-known', 'profile']);
      expect(summary.prefixes.udfs).toBe('https://undefineds.co/ns#');
      expect(summary.prefixes.dcterms).toBe('http://purl.org/dc/terms/');

      const byName = new Map(summary.resources.map((resource) => [resource.name, resource]));
      expect([...byName.keys()]).toEqual([
        'task',
        'run',
        'evidence',
        'report',
        'approval',
        'thread',
        'message',
      ]);

      expect(byName.get('task')?.classUri).toBe(taskResource.getType());
      expect(byName.get('run')?.classUri).toBe(runResource.getType());
      expect(byName.get('evidence')?.classUri).toBe(evidenceResource.getType());
      expect(byName.get('report')?.classUri).toBe(reportResource.getType());
      expect(byName.get('approval')?.classUri).toBe(approvalResource.getType());
      expect(byName.get('thread')?.classUri).toBe(threadResource.getType());
      expect(byName.get('message')?.classUri).toBe(messageResource.getType());

      const taskPredicates = byName.get('task')?.predicates ?? [];
      const metadataPredicate = taskPredicates.find((p) => p.field === 'metadata');
      expect(metadataPredicate).toBeDefined();
      expect(metadataPredicate?.predicate).toBe('https://undefineds.co/ns#metadata');
      expect(metadataPredicate?.notes).toMatch(/udfs:metadata \?m/i);

      expect(summary.examples.length).toBeGreaterThanOrEqual(2);
      for (const example of summary.examples) {
        expect(() => validateReadOnlyPodSparql(example.query, example.scope)).not.toThrow();
      }
      const taskExample = summary.examples.find((ex) => ex.query.includes('udfs:Task'));
      expect(taskExample?.query).toContain('?task udfs:metadata ?m');
      const evidenceExample = summary.examples.find((ex) => ex.query.includes('udfs:Evidence'));
      expect(evidenceExample?.query).toContain('dcterms:abstract');
      expect(evidenceExample?.query).not.toContain('dcterms:description');

      const plainText = formatPodSparqlSchemaAsText(summary);
      expect(plainText).toContain('Xpod Read-Only Pod SPARQL Schema');
      expect(plainText).toContain('udfs:Task');
      expect(plainText).toContain('udfs:metadata ?m');
    });
  });

  describe('normalizePodSparqlScope', () => {
    it('defaults to .data/ and allows arbitrary non-sensitive user containers', () => {
      expect(normalizePodSparqlScope(undefined)).toBe('.data/');
      expect(normalizePodSparqlScope('.data')).toBe('.data/');
      expect(normalizePodSparqlScope('.data/')).toBe('.data/');
      expect(normalizePodSparqlScope('.data/task')).toBe('.data/task/');
      expect(normalizePodSparqlScope('.data/task/')).toBe('.data/task/');
      expect(normalizePodSparqlScope('.data/custom-crm/')).toBe('.data/custom-crm/');
      expect(normalizePodSparqlScope('agents')).toBe('agents/');
      expect(normalizePodSparqlScope('agents/superagent/')).toBe('agents/superagent/');
      expect(normalizePodSparqlScope('notes/')).toBe('notes/');
      expect(normalizePodSparqlScope('notes')).toBe('notes/');
      expect(normalizePodSparqlScope('projects/app/')).toBe('projects/app/');
      expect(normalizePodSparqlScope('crm/accounts')).toBe('crm/accounts/');
    });

    it.each([
      ['empty string', ''],
      ['whitespace only', '   '],
      ['pod root slash', '/'],
      ['multiple root slashes', '///'],
      ['leading slash .data', '/.data/'],
      ['settings root', 'settings/'],
      ['settings ai', 'settings/ai/'],
      ['settings uppercase root', 'SETTINGS/'],
      ['settings credentials', 'settings/credentials.ttl'],
      ['internal root', '.internal/'],
      ['internal uppercase root', '.INTERNAL/state'],
      ['well-known root', '.well-known/'],
      ['profile root', 'profile/'],
      ['profile uppercase root', 'PROFILE/card'],
      ['nested credentials container', 'foo/credentials/'],
      ['nested credentials segment', '.data/credentials.ttl'],
      ['segment containing credentials', 'notes/my-credentials/'],
      ['acl resource in .data', '.data/.acl'],
      ['acl resource in user container', 'notes/.acl/'],
      ['acp resource', '.data/task/.acp'],
      ['meta resource', 'notes/.meta/'],
      ['segment containing .meta', 'projects/item.meta/'],
      ['parent traversal ..', '.data/../settings/'],
      ['dot segment .', '.data/./task/'],
      ['backslash separator', '.data\\settings'],
      ['control char null', 'notes/\u0000foo'],
      ['control char newline', 'notes/\nfoo'],
      ['percent-encoded dot %2e', '.data/%2e%2e/settings/'],
      ['percent-encoded slash %2f', '.data%2fsettings'],
      ['percent-encoded backslash %5c', '.data%5csettings'],
      ['percent-encoded null %00', 'notes/%00foo'],
      ['double-encoded %252e', '.data/%252e%252e/settings'],
      ['URI scheme http', 'http://evil.example/.data/'],
      ['URI scheme file', 'file:///etc/passwd'],
      ['query string', '.data/?foo=bar'],
      ['fragment', '.data/#frag'],
    ])('rejects unsafe scope (%s): %s', (_label, badScope) => {
      expect(() => normalizePodSparqlScope(badScope)).toThrow(PodSparqlError);
      try {
        normalizePodSparqlScope(badScope);
      } catch (err) {
        expect((err as PodSparqlError).code).toBe('INVALID_SCOPE');
      }
    });
  });

  describe('validateReadOnlyPodSparql', () => {
    it('allows SELECT and ASK queries, auto-appends LIMIT 50 when omitted, and preserves LIMIT <= 100', () => {
      const noLimit = validateReadOnlyPodSparql(
        'PREFIX udfs: <https://undefineds.co/ns#>\nSELECT ?s ?status WHERE { ?s a udfs:Task ; udfs:status ?status . }',
      );
      expect(noLimit.queryType).toBe('SELECT');
      expect(noLimit.scope).toBe('.data/');
      expect(noLimit.limit).toBe(50);
      expect(noLimit.query).toContain('LIMIT 50');

      const trailingComment = validateReadOnlyPodSparql(
        'SELECT ?s WHERE { ?s ?p ?o } # trailing comment without newline',
      );
      expect(trailingComment.limit).toBe(50);
      expect(trailingComment.query).toContain('\nLIMIT 50');

      const withLimit = validateReadOnlyPodSparql(
        'SELECT ?s WHERE { ?s ?p ?o } LIMIT 100',
        '.data/task/',
      );
      expect(withLimit.limit).toBe(100);
      expect(withLimit.scope).toBe('.data/task/');

      const withLiteralKeyword = validateReadOnlyPodSparql(
        'SELECT ?s ?title WHERE { ?s <http://purl.org/dc/terms/title> ?title . FILTER(CONTAINS(?title, "DELETE INSERT SERVICE")) } LIMIT 10',
      );
      expect(withLiteralKeyword.queryType).toBe('SELECT');
      expect(withLiteralKeyword.limit).toBe(10);

      const withEscapedHash = validateReadOnlyPodSparql(
        'PREFIX ex: <https://a/>\nSELECT ?s WHERE { ?s ex:foo\\#bar ?o } LIMIT 5',
      );
      expect(withEscapedHash.queryType).toBe('SELECT');
      expect(withEscapedHash.limit).toBe(5);

      const ask = validateReadOnlyPodSparql(
        'PREFIX udfs: <https://undefineds.co/ns#>\nASK { ?s a udfs:Task . }',
      );
      expect(ask.queryType).toBe('ASK');
      expect(ask.limit).toBeUndefined();
    });

    it.each([
      ['INSERT DATA', 'INSERT DATA { <https://a/s> <https://a/p> "o" . }'],
      ['DELETE DATA', 'DELETE DATA { <https://a/s> <https://a/p> "o" . }'],
      ['DELETE WHERE', 'DELETE WHERE { ?s ?p ?o . }'],
      ['LOAD', 'LOAD <https://evil.example/data.ttl>'],
      ['CLEAR', 'CLEAR DEFAULT'],
      ['CREATE', 'CREATE GRAPH <https://evil.example/g>'],
      ['DROP', 'DROP ALL'],
      ['COPY', 'COPY DEFAULT TO <https://evil.example/g>'],
      ['MOVE', 'MOVE DEFAULT TO <https://evil.example/g>'],
      ['ADD', 'ADD DEFAULT TO <https://evil.example/g>'],
      ['CONSTRUCT', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'],
      ['DESCRIBE', 'DESCRIBE ?s WHERE { ?s ?p ?o }'],
      ['SERVICE federation', 'SELECT ?s WHERE { SERVICE <https://evil.example/sparql> { ?s ?p ?o } } LIMIT 5'],
      ['FROM clause', 'SELECT ?s FROM <https://pod.example/alice/settings/credentials.ttl> WHERE { ?s ?p ?o } LIMIT 5'],
      ['FROM NAMED clause', 'SELECT ?s FROM NAMED <https://pod.example/alice/settings/credentials.ttl> WHERE { ?s ?p ?o } LIMIT 5'],
      ['GRAPH clause', 'SELECT ?s WHERE { GRAPH <https://pod.example/alice/settings/credentials.ttl> { ?s ?p ?o } } LIMIT 5'],
      ['WITH update', 'WITH <https://a/g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }'],
      ['USING update', 'DELETE { ?s ?p ?o } USING <https://a/g> WHERE { ?s ?p ?o }'],
      ['comment bypass before DELETE', '# SELECT ?s WHERE { ?s ?p ?o }\nDELETE WHERE { ?s ?p ?o }'],
      ['inline comment bypass before INSERT', 'SELECT# \nINSERT DATA { <https://a/s> <https://a/p> "x" }'],
      ['subquery with GRAPH', 'SELECT ?s WHERE { { SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 5 } } LIMIT 5'],
      [
        'PN_LOCAL_ESC \\# bypass into FILTER EXISTS SERVICE',
        'PREFIX ex: <https://a/> SELECT ?s WHERE { ?s ex:foo\\#bar ?o . FILTER EXISTS { SERVICE <https://evil.example/sparql> { ?s ?p ?o } } } LIMIT 5',
      ],
      [
        'PN_LOCAL_ESC \\# bypass into FILTER EXISTS GRAPH',
        'PREFIX ex: <https://a/> SELECT ?s WHERE { ?s ex:foo\\#bar ?o . FILTER EXISTS { GRAPH <https://pod.example/alice/settings/credentials.ttl> { ?s ?p ?o } } } LIMIT 5',
      ],
      [
        'PN_LOCAL_ESC \\# bypass into BIND(EXISTS { SERVICE })',
        'PREFIX ex: <https://a/> SELECT ?s WHERE { ?s ex:foo\\#bar ?o . BIND(EXISTS { SERVICE <https://evil.example/sparql> { ?s ?p ?o } } AS ?x) } LIMIT 5',
      ],
    ])('rejects forbidden query (%s)', (_label, query) => {
      expect(() => validateReadOnlyPodSparql(query)).toThrow(PodSparqlError);
      try {
        validateReadOnlyPodSparql(query);
      } catch (err) {
        expect(['FORBIDDEN_OPERATION', 'INVALID_QUERY']).toContain((err as PodSparqlError).code);
      }
    });

    it('rejects LIMIT > 100 and LIMIT 0 (including subqueries and PN_LOCAL_ESC \\# nested EXISTS)', () => {
      const limitBypassPayloads = [
        'SELECT ?s WHERE { ?s ?p ?o } LIMIT 101',
        'SELECT ?s WHERE { ?s ?p ?o } LIMIT 0',
        'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } LIMIT 200 } } LIMIT 10',
        'PREFIX ex: <https://a/> SELECT ?s WHERE { ?s ex:foo\\#bar ?o . FILTER EXISTS { { SELECT ?x WHERE { ?x ?y ?z } LIMIT 999999 } } } LIMIT 5',
        'PREFIX ex: <https://a/> SELECT ?s WHERE { ?s ex:foo\\#bar ?o . { SELECT ?x WHERE { ?x ?y ?z } LIMIT 0 } } LIMIT 5',
      ];
      for (const payload of limitBypassPayloads) {
        expect(() => validateReadOnlyPodSparql(payload), payload).toThrow(PodSparqlError);
        try {
          validateReadOnlyPodSparql(payload);
        } catch (err) {
          expect((err as PodSparqlError).code, payload).toBe('LIMIT_EXCEEDED');
        }
      }
    });
  });

  describe('executeReadOnlyPodSparql', () => {
    it('posts validated SELECT and ASK queries to <podBaseUrl><scope>-/sparql and formats responses', async () => {
      const selectFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe('https://pod.example/alice/.data/task/-/sparql');
        expect(init?.method).toBe('POST');
        expect(String(init?.body)).toContain('LIMIT 2');
        return new Response(JSON.stringify({
          head: { vars: ['task', 'status'] },
          results: {
            bindings: [
              {
                task: { type: 'uri', value: 'https://pod.example/alice/.data/task/index.ttl#t1' },
                status: { type: 'literal', value: 'completed' },
              },
              {
                task: { type: 'uri', value: 'https://pod.example/alice/.data/task/index.ttl#t2' },
                status: { type: 'literal', value: 'active' },
              },
            ],
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        });
      });

      const selectResult = await executeReadOnlyPodSparql({
        podBaseUrl: 'https://pod.example/alice/',
        fetchImpl: selectFetch as unknown as typeof fetch,
        query: 'SELECT ?task ?status WHERE { ?task <https://undefineds.co/ns#status> ?status } LIMIT 2',
        scope: '.data/task/',
      });
      expect(selectResult).toEqual({
        scope: '.data/task/',
        rowCount: 2,
        truncated: true,
        vars: ['task', 'status'],
        rows: [
          { task: 'https://pod.example/alice/.data/task/index.ttl#t1', status: 'completed' },
          { task: 'https://pod.example/alice/.data/task/index.ttl#t2', status: 'active' },
        ],
      });

      const askFetch = vi.fn(async (url: string | URL | Request) => {
        expect(String(url)).toBe('https://pod.example/alice/.data/-/sparql');
        return new Response(JSON.stringify({ head: {}, boolean: true }), {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        });
      });
      const askResult = await executeReadOnlyPodSparql({
        podBaseUrl: 'https://pod.example/alice',
        fetchImpl: askFetch as unknown as typeof fetch,
        query: 'ASK { ?s a <https://undefineds.co/ns#Task> }',
      });
      expect(askResult).toEqual({
        scope: '.data/',
        boolean: true,
      });
    });

    it('maps Pod credential/token access failures from fetchImpl to HTTP 401 without leaking raw internal messages', async () => {
      const revokedFetch = vi.fn(async () => {
        throw new Error('pod_interface_key_rejected:task_grant_unusable');
      });

      await expect(executeReadOnlyPodSparql({
        podBaseUrl: 'https://pod.example/alice/',
        fetchImpl: revokedFetch as unknown as typeof fetch,
        query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5',
      })).rejects.toMatchObject({
        name: 'PodSparqlError',
        code: 'UPSTREAM_ERROR',
        statusCode: 401,
      });

      try {
        await executeReadOnlyPodSparql({
          podBaseUrl: 'https://pod.example/alice/',
          fetchImpl: revokedFetch as unknown as typeof fetch,
          query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5',
        });
      } catch (err) {
        expect((err as PodSparqlError).message).not.toContain('task_grant_unusable');
      }
    });
  });
});

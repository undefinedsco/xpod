import { describe, expect, it, vi } from 'vitest';
import { resolveAgentConfig } from '../../src/agents/config/resolve';

describe('resolveAgentConfig with real drizzle-solid in IdP-SP split mode (F-02)', () => {
  it('reads /agents/superagent/.meta and AGENTS.md from storage Pod without touching IdP origin', async () => {
    const idpOrigin = 'https://id.example/';
    const storagePod = 'https://storage.example/alice/';
    const webId = `${idpOrigin}alice/profile/card#me`;

    const metaTurtle = `@prefix udfs: <https://undefineds.co/ns#>.
@prefix foaf: <http://xmlns.com/foaf/0.1/>.
@prefix dcterms: <http://purl.org/dc/terms/>.

<${storagePod}agents/superagent/.meta#config> a udfs:AgentConfig;
  foaf:name "SuperAgent";
  dcterms:description "Plan-mode orchestrator";
  udfs:runtimeKind "pi";
  udfs:model "kimi-k3";
  udfs:permissionMode "plan";
  udfs:allowedTool "dispatch_worker_task", "get_task_run_result", "submit_review_report";
  udfs:enabled "true".
`;

    const authenticatedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith(idpOrigin)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url === `${storagePod}agents/superagent/.meta`) {
        return new Response(metaTurtle, {
          status: 200,
          headers: { 'content-type': 'text/turtle' },
        });
      }
      if (url === `${storagePod}agents/superagent/AGENTS.md`) {
        return new Response('You are SuperAgent. Review carefully before accepting.', {
          status: 200,
          headers: { 'content-type': 'text/markdown' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const config = await resolveAgentConfig('superagent', {
      podBaseUrl: storagePod,
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
      webId,
    });

    expect(config).toEqual({
      id: 'superagent',
      displayName: 'SuperAgent',
      description: 'Plan-mode orchestrator',
      systemPrompt: 'You are SuperAgent. Review carefully before accepting.',
      executorType: 'pi',
      model: 'kimi-k3',
      maxTurns: undefined,
      allowedTools: ['dispatch_worker_task', 'get_task_run_result', 'submit_review_report'],
      disallowedTools: [],
      permissionMode: 'plan',
      mcpServers: {},
      skillsContent: undefined,
      skills: [],
      enabled: true,
    });

    const requestedUrls = authenticatedFetch.mock.calls.map(([input]) => String(input));
    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(requestedUrls.every((url) => url.startsWith(storagePod))).toBe(true);
    expect(requestedUrls.some((url) => url.startsWith(idpOrigin))).toBe(false);
  });
});

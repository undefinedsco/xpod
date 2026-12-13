import { beforeEach, describe, expect, it, vi } from 'vitest';

const { drizzleMock } = vi.hoisted(() => ({
  drizzleMock: vi.fn(),
}));

vi.mock('global-logger-factory', () => ({
  getLoggerFor: () => ({
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@undefineds.co/drizzle-solid', async () => {
  const actual = await vi.importActual<typeof import('@undefineds.co/drizzle-solid')>('@undefineds.co/drizzle-solid');
  return {
    ...actual,
    drizzle: drizzleMock,
  };
});

import { isRuntimeKind, resolveAgentConfig } from '../../src/agents/config/resolve';

describe('isRuntimeKind', () => {
  it('accepts pi alongside codebuddy, claude, and codex', () => {
    expect(isRuntimeKind('pi')).toBe(true);
    expect(isRuntimeKind('codebuddy')).toBe(true);
    expect(isRuntimeKind('claude')).toBe(true);
    expect(isRuntimeKind('codex')).toBe(true);
    expect(isRuntimeKind('unknown')).toBe(false);
    expect(isRuntimeKind(undefined)).toBe(false);
  });
});

describe('resolveAgentConfig (pi runtime & F-02 fixes)', () => {
  beforeEach(() => {
    drizzleMock.mockReset();
  });

  it('resolves pi agent without legacy Provider, passes podUrl, calls db.connect() first, and keeps plain model name', async () => {
    const callOrder: string[] = [];
    const metaRecord = {
      id: 'config',
      name: 'SuperAgent',
      description: 'Read-only orchestrator',
      runtimeKind: 'pi',
      model: 'kimi-k3',
      permissionMode: 'plan',
      allowedTools: ['dispatch_worker_task', 'get_task_run_result', 'submit_review_report'],
      enabled: 'true',
      maxTurns: 12,
    };

    const db = {
      connect: vi.fn().mockImplementation(async () => {
        callOrder.push('connect');
      }),
      findById: vi.fn().mockImplementation(async (_table: unknown, id: string) => {
        callOrder.push(`findById:${id}`);
        if (id === '.meta#config') {
          return metaRecord;
        }
        return null;
      }),
      findByIri: vi.fn().mockResolvedValue(null),
    };
    drizzleMock.mockReturnValue(db);

    const authenticatedFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url) === 'https://storage.example/alice/agents/superagent/AGENTS.md') {
        return {
          ok: true,
          text: async () => '# SuperAgent\n\nYou orchestrate worker tasks in plan mode.',
        };
      }
      return { ok: false, status: 404 };
    });

    const result = await resolveAgentConfig('superagent', {
      podBaseUrl: 'https://storage.example/alice/',
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
      webId: 'https://id.example/alice/profile/card#me',
    });

    expect(drizzleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        info: {
          isLoggedIn: true,
          webId: 'https://id.example/alice/profile/card#me',
        },
        fetch: authenticatedFetch,
      }),
      expect.objectContaining({
        podUrl: 'https://storage.example/alice/',
        schema: expect.objectContaining({
          agentConfig: expect.anything(),
          provider: expect.anything(),
          model: expect.anything(),
        }),
      }),
    );

    expect(db.connect).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['connect', 'findById:.meta#config']);
    expect(db.findByIri).not.toHaveBeenCalled();

    expect(result).toEqual({
      id: 'superagent',
      displayName: 'SuperAgent',
      description: 'Read-only orchestrator',
      systemPrompt: '# SuperAgent\n\nYou orchestrate worker tasks in plan mode.',
      executorType: 'pi',
      model: 'kimi-k3',
      maxTurns: 12,
      allowedTools: ['dispatch_worker_task', 'get_task_run_result', 'submit_review_report'],
      disallowedTools: [],
      permissionMode: 'plan',
      mcpServers: {},
      skillsContent: undefined,
      skills: [],
      enabled: true,
    });
  });

  it('resolves model URI when provided without a legacy Provider', async () => {
    const metaRecord = {
      id: 'config',
      name: 'Pi Worker',
      runtimeKind: 'pi',
      model: 'https://storage.example/alice/settings/providers/kimi.ttl#kimi-k3',
      enabled: 'true',
    };

    const db = {
      connect: vi.fn().mockResolvedValue(undefined),
      findById: vi.fn().mockResolvedValue(metaRecord),
      findByIri: vi.fn().mockImplementation(async (_table: unknown, iri: string) => {
        if (iri === 'https://storage.example/alice/settings/providers/kimi.ttl#kimi-k3') {
          return { id: 'kimi-k3' };
        }
        return null;
      }),
    };
    drizzleMock.mockReturnValue(db);

    const authenticatedFetch = vi.fn().mockResolvedValue({ ok: false, status: 404 });

    const result = await resolveAgentConfig('worker', {
      podBaseUrl: 'https://storage.example/alice/',
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
      webId: 'https://id.example/alice/profile/card#me',
    });

    expect(result?.executorType).toBe('pi');
    expect(result?.model).toBe('kimi-k3');
    expect(db.findByIri).toHaveBeenCalledTimes(1);
  });

  it('allows pi agent without provider or model so runtime defaults to AI Connections routing', async () => {
    const metaRecord = {
      id: 'config',
      name: 'Default Pi',
      runtimeKind: 'pi',
      enabled: 'true',
    };

    const db = {
      connect: vi.fn().mockResolvedValue(undefined),
      findById: vi.fn().mockResolvedValue(metaRecord),
      findByIri: vi.fn().mockResolvedValue(null),
    };
    drizzleMock.mockReturnValue(db);

    const authenticatedFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => 'Default pi instructions.',
    });

    const result = await resolveAgentConfig('default-pi', {
      podBaseUrl: 'https://storage.example/alice/',
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
    });

    expect(result).toMatchObject({
      id: 'default-pi',
      displayName: 'Default Pi',
      executorType: 'pi',
      model: undefined,
      systemPrompt: 'Default pi instructions.',
      enabled: true,
    });
  });

  it('preserves backward compatibility by returning null when explicit provider is missing in Pod', async () => {
    const metaRecord = {
      id: 'config',
      name: 'Legacy Agent',
      runtimeKind: 'claude',
      provider: 'https://storage.example/alice/settings/providers/missing.ttl',
      enabled: 'true',
    };

    const db = {
      connect: vi.fn().mockResolvedValue(undefined),
      findById: vi.fn().mockResolvedValue(metaRecord),
      findByIri: vi.fn().mockResolvedValue(null),
    };
    drizzleMock.mockReturnValue(db);

    const authenticatedFetch = vi.fn().mockResolvedValue({ ok: false, status: 404 });

    const result = await resolveAgentConfig('legacy', {
      podBaseUrl: 'https://storage.example/alice/',
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
    });

    expect(result).toBeNull();
    expect(db.findByIri).toHaveBeenCalledWith(
      expect.anything(),
      'https://storage.example/alice/settings/providers/missing.ttl',
    );
  });

  it('normalizes trailing/duplicate slashes on valid subpath skills and blocks traversal & cross-origin SSRF without calling authenticatedFetch', async () => {
    const metaRecord = {
      id: 'config',
      name: 'SuperAgent',
      runtimeKind: 'pi',
      enabled: 'true',
      skills: [
        '/skills/shared/',
        'skills/local//',
        '/../../bob/secret.md',
        '../../../../bob/secret.md',
        '/https://evil.example/skill.md',
        'https://evil.example/skill.md',
        '/skills/%2e%2e/bob/secret.md',
        '/agents/../bob/secret.md',
      ],
    };

    const db = {
      connect: vi.fn().mockResolvedValue(undefined),
      findById: vi.fn().mockResolvedValue(metaRecord),
      findByIri: vi.fn().mockResolvedValue(null),
    };
    drizzleMock.mockReturnValue(db);

    const authenticatedFetch = vi.fn().mockImplementation(async (url: string) => {
      const href = String(url);
      if (href === 'https://storage.example/alice/agents/superagent/AGENTS.md') {
        return { ok: true, text: async () => 'Safe agent instructions.' };
      }
      if (href === 'https://storage.example/alice/skills/shared/SKILL.md') {
        return { ok: true, text: async () => 'Shared skill body.' };
      }
      if (href === 'https://storage.example/alice/agents/superagent/skills/local/SKILL.md') {
        return { ok: true, text: async () => 'Local skill body.' };
      }
      return { ok: false, status: 404 };
    });

    const result = await resolveAgentConfig('superagent', {
      podBaseUrl: 'https://storage.example/alice/',
      authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
      webId: 'https://id.example/alice/profile/card#me',
    });

    expect(result?.skills).toEqual([
      { name: 'shared', content: 'Shared skill body.' },
      { name: 'local', content: 'Local skill body.' },
    ]);

    const requestedUrls = authenticatedFetch.mock.calls.map(([input]) => String(input));
    expect(requestedUrls).toEqual([
      'https://storage.example/alice/agents/superagent/AGENTS.md',
      'https://storage.example/alice/skills/shared/SKILL.md',
      'https://storage.example/alice/agents/superagent/skills/local/SKILL.md',
    ]);
    expect(requestedUrls.some((url) => url.includes('//SKILL.md'))).toBe(false);
    expect(requestedUrls.some((url) => url.includes('evil.example') || url.includes('/bob/'))).toBe(false);
  });

  it.each(['../bob', 'alice/evil', '%2e%2e', 'https://evil.example/agent', ''])(
    'rejects unsafe agentId (%s) before touching Pod or authenticatedFetch',
    async (badAgentId) => {
      const authenticatedFetch = vi.fn();
      const result = await resolveAgentConfig(badAgentId, {
        podBaseUrl: 'https://storage.example/alice/',
        authenticatedFetch: authenticatedFetch as unknown as typeof fetch,
        webId: 'https://id.example/alice/profile/card#me',
      });

      expect(result).toBeNull();
      expect(drizzleMock).not.toHaveBeenCalled();
      expect(authenticatedFetch).not.toHaveBeenCalled();
    },
  );
});

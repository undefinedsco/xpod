import { describe, expect, it, vi } from 'vitest';
import { resolveTaskBoundRunContext } from '../../../src/api/container/common';
import type { StoreContext } from '../../../src/api/chatkit/store';

const OWNER = 'https://pod.example/alice/profile/card#me';

describe('resolveTaskBoundRunContext', () => {
  it('fails closed when authBindingId cannot be resolved instead of falling back to cached context', async () => {
    const cachedContext: StoreContext = {
      userId: OWNER,
      auth: {
        type: 'solid',
        webId: OWNER,
        clientId: 'cached-client',
        clientSecret: 'cached-secret',
      },
    };
    const resolve = vi.fn(() => cachedContext);
    const resolveRunContext = vi.fn(async () => undefined);

    const resolved = await resolveTaskBoundRunContext(
      { webId: OWNER, authBindingId: 'taskcred_revoked_1' },
      {
        runAuthContextRegistry: { resolve },
        taskAuthBindingService: { resolveRunContext },
      },
    );

    expect(resolved).toBeUndefined();
    expect(resolve).toHaveBeenCalledWith({ webId: OWNER });
    expect(resolveRunContext).toHaveBeenCalledWith('taskcred_revoked_1', cachedContext);
  });

  it('returns the bound context when authBindingId resolves cleanly', async () => {
    const cachedContext: StoreContext = { userId: OWNER, auth: { type: 'solid', webId: OWNER } };
    const boundContext: StoreContext = {
      userId: OWNER,
      auth: { type: 'solid', webId: OWNER, clientId: 'bound-client', clientSecret: 'bound-secret', viaApiKey: true },
      taskCredential: { credentialRef: 'taskcred_active_1', version: 2 },
    };

    const resolved = await resolveTaskBoundRunContext(
      { webId: OWNER, authBindingId: 'taskcred_active_1' },
      {
        runAuthContextRegistry: { resolve: () => cachedContext },
        taskAuthBindingService: { resolveRunContext: async () => boundContext },
      },
    );

    expect(resolved).toBe(boundContext);
  });

  it('uses the cached registry context when no authBindingId is attached', async () => {
    const cachedContext: StoreContext = { userId: OWNER, auth: { type: 'solid', webId: OWNER } };
    const resolveRunContext = vi.fn();

    const resolved = await resolveTaskBoundRunContext(
      { webId: OWNER },
      {
        runAuthContextRegistry: { resolve: () => cachedContext },
        taskAuthBindingService: { resolveRunContext },
      },
    );

    expect(resolved).toBe(cachedContext);
    expect(resolveRunContext).not.toHaveBeenCalled();
  });

  it('returns undefined when authBindingId is present and no cached context exists', async () => {
    const resolveRunContext = vi.fn();

    const resolved = await resolveTaskBoundRunContext(
      { webId: OWNER, authBindingId: 'taskcred_active_1' },
      {
        runAuthContextRegistry: { resolve: () => undefined },
        taskAuthBindingService: { resolveRunContext },
      },
    );

    expect(resolved).toBeUndefined();
    expect(resolveRunContext).not.toHaveBeenCalled();
  });
});

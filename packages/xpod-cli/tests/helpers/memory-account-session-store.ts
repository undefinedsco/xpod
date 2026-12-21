import type { AccountSessionStore, StoredAccountSession } from '@undefineds.co/xpod-client';

/** In-memory account session store so tests never touch the real $SOLID_HOME. */
export function memoryAccountSessionStore(): AccountSessionStore & { entries: Map<string, StoredAccountSession> } {
  const entries = new Map<string, StoredAccountSession>();
  return {
    entries,
    load: (baseUrl) => ({ ...(entries.get(baseUrl) ?? {}) }),
    save: (baseUrl, session) => {
      entries.set(baseUrl, { email: session.email, ...(session.token ? { token: session.token } : {}) });
    },
    clear: (baseUrl) => {
      if (!baseUrl) {
        entries.clear();
        return;
      }
      const current = entries.get(baseUrl);
      if (current?.email) entries.set(baseUrl, { email: current.email });
      else entries.delete(baseUrl);
    },
  };
}

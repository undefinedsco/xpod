import type { ServerResponse } from 'node:http';
import * as path from 'node:path';
import type { ApiServer } from '../ApiServer';
import type { AuthenticatedRequest } from '../middleware/AuthMiddleware';
import { readBoundedJsonBody } from '../http/readBoundedJsonBody';
import {
  SystemNotificationDispatcher,
  type SystemNotificationEventKind,
} from '../../notifications/SystemNotificationChannel';
import {
  FileWebPushSubscriptionStore,
  loadOrCreateVapidKeyPair,
  validateWebPushEndpoint,
  validateWebPushKeys,
  WebPushChannel,
  type WebPushSubscriptionStore,
} from '../../notifications/WebPushChannel';
import {
  createSmtpEmailSenderFromEnv,
  DEFAULT_EMAIL_NOTIFICATION_EVENTS,
  EmailNotificationChannel,
  FileEmailNotificationPreferenceStore,
  type EmailNotificationPreferenceStore,
  type SendNotificationEmailFn,
} from '../../notifications/EmailNotificationChannel';

const VALID_EVENT_KINDS = new Set<SystemNotificationEventKind>([
  'approval_required',
  'run_completed',
  'run_failed',
  'worker_blocked',
]);

export interface SystemNotificationHandlerOptions {
  /** Public origin used to derive default VAPID mailto subject. */
  publicOrigin: string;
  /** Optional persistence directory (e.g. local data dir) for auto-generated VAPID keys & subscriptions. */
  dataDir?: string;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  pushStore?: WebPushSubscriptionStore;
  emailPreferenceStore?: EmailNotificationPreferenceStore;
  sendEmail?: SendNotificationEmailFn;
  fetchImpl?: typeof fetch;
  allowInsecureEndpointsForTest?: boolean;
  /** Pre-created shared notification runtime handle (avoids duplicate initialization). */
  runtime?: SystemNotificationRuntimeHandle;
}

export interface SystemNotificationRuntimeHandle {
  readonly dispatcher: SystemNotificationDispatcher;
  readonly webPush: WebPushChannel;
  readonly email: EmailNotificationChannel;
}

function deriveVapidSubject(origin: string): string {
  try {
    const host = new URL(origin).hostname;
    if (host && host.includes('.')) {
      return `mailto:noreply@${host}`;
    }
  } catch {
    // Fallback below
  }
  return 'mailto:noreply@xpod.local';
}

function requireSolidWebId(req: AuthenticatedRequest, res: ServerResponse): string | undefined {
  if (req.auth?.type !== 'solid' || req.auth.internalInvocation || !req.auth.webId) {
    sendJson(res, 401, { error: 'Solid authentication is required' });
    return undefined;
  }
  return req.auth.webId;
}

export function createSystemNotificationRuntime(
  options: Omit<SystemNotificationHandlerOptions, 'runtime'>,
): SystemNotificationRuntimeHandle {
  const notifDir = options.dataDir ? path.join(options.dataDir, 'notifications') : undefined;
  const vapidKeys = loadOrCreateVapidKeyPair({
    publicKey: options.vapidPublicKey ?? process.env.XPOD_VAPID_PUBLIC_KEY,
    privateKey: options.vapidPrivateKey ?? process.env.XPOD_VAPID_PRIVATE_KEY,
    persistFilePath: notifDir ? path.join(notifDir, 'vapid-keys.json') : undefined,
  });
  const pushStore = options.pushStore ?? (notifDir
    ? new FileWebPushSubscriptionStore(path.join(notifDir, 'push-subscriptions.json'))
    : undefined);
  const emailPrefStore = options.emailPreferenceStore ?? (notifDir
    ? new FileEmailNotificationPreferenceStore(path.join(notifDir, 'email-preferences.json'))
    : undefined);

  const webPush = new WebPushChannel({
    vapidKeys,
    subject: deriveVapidSubject(options.publicOrigin),
    store: pushStore,
    fetchImpl: options.fetchImpl,
    allowInsecureEndpointsForTest: options.allowInsecureEndpointsForTest,
  });
  const email = new EmailNotificationChannel({
    preferences: emailPrefStore,
    sendEmail: options.sendEmail ?? createSmtpEmailSenderFromEnv(),
  });
  const dispatcher = new SystemNotificationDispatcher([webPush, email]);
  return { dispatcher, webPush, email };
}

export function registerSystemNotificationRoutes(
  server: ApiServer,
  options: SystemNotificationHandlerOptions,
): SystemNotificationRuntimeHandle {
  const runtime = options.runtime ?? createSystemNotificationRuntime(options);
  const { dispatcher, webPush, email } = runtime;

  // Public VAPID key discovery for PWA PushManager.subscribe()
  server.get('/v1/notifications/push/vapid-public-key', async (_req, res) => {
    sendJson(res, 200, {
      supported: webPush.isConfigured(),
      publicKey: webPush.vapidKeys.publicKey,
    });
  }, { public: true });

  // List caller's own Web Push subscriptions (never returning raw p256dh/auth secrets)
  server.get('/v1/notifications/push/subscriptions', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const subs = await webPush.store.listByWebId(webId);
    sendJson(res, 200, {
      subscriptions: subs.map((sub) => ({
        endpoint: sub.endpoint,
        deviceLabel: sub.deviceLabel,
        createdAt: sub.createdAt,
      })),
    });
  });

  // Register or update a Web Push subscription for the signed-in user
  server.post('/v1/notifications/push/subscriptions', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const body = await readBoundedJsonBody(req, { limitBytes: 4096 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as {
      endpoint?: unknown;
      keys?: { p256dh?: unknown; auth?: unknown };
      deviceLabel?: unknown;
    } | null;
    if (!value || typeof value.endpoint !== 'string' || !value.keys || typeof value.keys !== 'object') {
      sendJson(res, 400, { error: 'endpoint and keys.{p256dh, auth} are required' });
      return;
    }
    try {
      const endpointUrl = validateWebPushEndpoint(value.endpoint.trim(), options.allowInsecureEndpointsForTest);
      const keys = validateWebPushKeys(value.keys);
      const deviceLabel = typeof value.deviceLabel === 'string'
        ? value.deviceLabel.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || undefined
        : undefined;
      await webPush.store.upsert({
        webId,
        endpoint: endpointUrl.toString(),
        keys,
        deviceLabel,
        createdAt: Date.now(),
      });
      sendJson(res, 200, { ok: true, endpoint: endpointUrl.toString() });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid push subscription' });
    }
  });

  // Unsubscribe a Web Push endpoint owned by the signed-in user
  server.delete('/v1/notifications/push/subscriptions', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const body = await readBoundedJsonBody(req, { limitBytes: 2048 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as { endpoint?: unknown } | null;
    if (!value || typeof value.endpoint !== 'string' || !value.endpoint.trim()) {
      sendJson(res, 400, { error: 'endpoint is required' });
      return;
    }
    const removed = await webPush.store.remove(webId, value.endpoint.trim());
    sendJson(res, 200, { ok: true, removed });
  });

  // Read notification channels & optional email opt-in preferences
  server.get('/v1/notifications/preferences', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const [emailPref, subs] = await Promise.all([
      email.preferences.get(webId),
      webPush.store.listByWebId(webId),
    ]);
    sendJson(res, 200, {
      channels: dispatcher.listChannels(),
      webPushSubscriptionCount: subs.length,
      email: emailPref,
    });
  });

  // Update optional email notification preferences
  server.put('/v1/notifications/preferences', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const body = await readBoundedJsonBody(req, { limitBytes: 2048 });
    if (!body.ok) {
      sendJson(res, body.status, { error: body.error });
      return;
    }
    const value = body.value as {
      email?: { enabled?: unknown; address?: unknown; events?: unknown };
    } | null;
    if (!value?.email || typeof value.email !== 'object') {
      sendJson(res, 400, { error: 'email preference object is required' });
      return;
    }
    const enabled = Boolean(value.email.enabled);
    const address = typeof value.email.address === 'string' ? value.email.address.trim() : undefined;
    if (enabled && (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))) {
      sendJson(res, 400, { error: 'A valid email address is required when email notifications are enabled' });
      return;
    }
    const rawEvents = Array.isArray(value.email.events) ? value.email.events : [];
    const events = rawEvents.filter((e): e is SystemNotificationEventKind =>
      typeof e === 'string' && VALID_EVENT_KINDS.has(e as SystemNotificationEventKind),
    );
    await email.preferences.set(webId, {
      enabled,
      address,
      events: events.length > 0 ? events : [...DEFAULT_EMAIL_NOTIFICATION_EVENTS],
    });
    sendJson(res, 200, { ok: true, email: await email.preferences.get(webId) });
  });

  // Trigger a test notification to the signed-in user's configured channels
  server.post('/v1/notifications/test', async (req: AuthenticatedRequest, res) => {
    const webId = requireSolidWebId(req, res);
    if (!webId) return;
    const results = await dispatcher.dispatch(webId, {
      kind: 'test',
      title: 'Xpod notifications active',
      body: 'You will receive alerts here when SuperAgent requires approval or finishes a run.',
      priority: 'normal',
      createdAt: Date.now(),
    });
    sendJson(res, 200, { ok: true, results });
  });

  return { dispatcher, webPush, email };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

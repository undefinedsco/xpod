import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  ChannelDeliveryResult,
  SystemNotificationChannel,
  SystemNotificationEvent,
  SystemNotificationEventKind,
} from './SystemNotificationChannel';

export interface EmailNotificationPreference {
  readonly enabled: boolean;
  readonly address?: string;
  readonly events: readonly SystemNotificationEventKind[];
}

export const DEFAULT_EMAIL_NOTIFICATION_EVENTS: readonly SystemNotificationEventKind[] = Object.freeze([
  'approval_required',
  'run_failed',
  'worker_blocked',
]);

export interface EmailNotificationPreferenceStore {
  get(webId: string): Promise<EmailNotificationPreference>;
  set(webId: string, preference: EmailNotificationPreference): Promise<void>;
}

export class MemoryEmailNotificationPreferenceStore implements EmailNotificationPreferenceStore {
  private readonly map = new Map<string, EmailNotificationPreference>();

  public async get(webId: string): Promise<EmailNotificationPreference> {
    return this.map.get(webId) ?? {
      enabled: false,
      events: [...DEFAULT_EMAIL_NOTIFICATION_EVENTS],
    };
  }

  public async set(webId: string, preference: EmailNotificationPreference): Promise<void> {
    this.map.set(webId, {
      enabled: Boolean(preference.enabled),
      ...(preference.address?.trim() ? { address: preference.address.trim() } : {}),
      events: preference.events.length > 0 ? [...preference.events] : [...DEFAULT_EMAIL_NOTIFICATION_EVENTS],
    });
  }
}

export class FileEmailNotificationPreferenceStore implements EmailNotificationPreferenceStore {
  private readonly filePath: string;
  private readonly memory = new MemoryEmailNotificationPreferenceStore();
  private loaded = false;

  public constructor(filePath: string) {
    this.filePath = filePath;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, EmailNotificationPreference>;
      if (parsed && typeof parsed === 'object') {
        for (const [webId, pref] of Object.entries(parsed)) {
          if (pref && typeof pref === 'object') {
            void this.memory.set(webId, pref);
          }
        }
      }
    } catch {
      // Ignore unreadable file.
    }
  }

  private persist(): void {
    const internal = (this.memory as unknown as { map: Map<string, EmailNotificationPreference> }).map;
    const obj: Record<string, EmailNotificationPreference> = {};
    for (const [webId, pref] of internal.entries()) {
      obj[webId] = pref;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.filePath, JSON.stringify(obj, null, 2), { mode: 0o600 });
  }

  public async get(webId: string): Promise<EmailNotificationPreference> {
    this.ensureLoaded();
    return this.memory.get(webId);
  }

  public async set(webId: string, preference: EmailNotificationPreference): Promise<void> {
    this.ensureLoaded();
    await this.memory.set(webId, preference);
    this.persist();
  }
}

export interface EmailDeliveryMessage {
  readonly recipient: string;
  readonly subject: string;
  readonly text: string;
}

export type SendNotificationEmailFn = (message: EmailDeliveryMessage) => Promise<void>;

/**
 * Optional SMTP email sender reusing existing CSS_EMAIL_CONFIG_* environment
 * variables (zero new deployment configuration required).
 */
export function createSmtpEmailSenderFromEnv(env: Record<string, string | undefined> = process.env): SendNotificationEmailFn | undefined {
  const host = env.CSS_EMAIL_CONFIG_HOST?.trim();
  const user = env.CSS_EMAIL_CONFIG_AUTH_USER?.trim();
  const pass = env.CSS_EMAIL_CONFIG_AUTH_PASS?.trim();
  if (!host || !user || !pass) {
    return undefined;
  }
  const port = Number(env.CSS_EMAIL_CONFIG_PORT ?? '465') || 465;
  const secure = port === 465 || env.CSS_EMAIL_CONFIG_SECURE === 'true';
  return async (message) => {
    const nodemailer = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
    });
    await transporter.sendMail({
      from: user,
      to: message.recipient,
      subject: message.subject,
      text: message.text,
    });
  };
}

export class EmailNotificationChannel implements SystemNotificationChannel {
  public readonly id = 'email';
  public readonly preferences: EmailNotificationPreferenceStore;
  private readonly sendEmail?: SendNotificationEmailFn;

  public constructor(options: {
    preferences?: EmailNotificationPreferenceStore;
    sendEmail?: SendNotificationEmailFn;
  } = {}) {
    this.preferences = options.preferences ?? new MemoryEmailNotificationPreferenceStore();
    this.sendEmail = options.sendEmail;
  }

  public isConfigured(): boolean {
    return typeof this.sendEmail === 'function';
  }

  public async send(recipientWebId: string, event: SystemNotificationEvent): Promise<ChannelDeliveryResult> {
    if (!this.sendEmail) {
      return { channelId: this.id, attempted: 0, delivered: 0, failed: 0, skipped: true };
    }
    const pref = await this.preferences.get(recipientWebId);
    if (!pref.enabled || !pref.address) {
      return { channelId: this.id, attempted: 0, delivered: 0, failed: 0, skipped: true };
    }
    if (event.kind !== 'test' && !pref.events.includes(event.kind)) {
      return { channelId: this.id, attempted: 0, delivered: 0, failed: 0, skipped: true };
    }
    const lines = [
      event.body,
      ...(event.url ? ['', `Open in Xpod: ${event.url}`] : []),
    ];
    await this.sendEmail({
      recipient: pref.address,
      subject: `[Xpod] ${event.title}`,
      text: lines.join('\n'),
    });
    return { channelId: this.id, attempted: 1, delivered: 1, failed: 0 };
  }
}

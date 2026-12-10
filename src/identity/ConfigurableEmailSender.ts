import { BaseEmailSender, type EmailArgs, type EmailSenderArgs } from '@solid/community-server';
import { getLoggerFor } from 'global-logger-factory';

const DEFAULT_FALLBACK_SENDER = 'Undefineds Support Team <support@undefineds.co>';
const SIMPLE_EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+$/u;
const VERIFY_OK_TTL_MS = 30_000;
const VERIFY_FAIL_TTL_MS = 10_000;

export interface VerifiableEmailSender {
  verifyDelivery(): Promise<boolean>;
  markDeliveryFailure(): void;
}

export function isVerifiableEmailSender(value: unknown): value is VerifiableEmailSender {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as Partial<VerifiableEmailSender>).verifyDelivery === 'function' &&
    typeof (value as Partial<VerifiableEmailSender>).markDeliveryFailure === 'function',
  );
}

export function resolveEmailSenderFrom(input: {
  explicitFrom?: string;
  authUser?: string;
  defaultSenderName?: string;
}): string {
  const explicit = input.explicitFrom?.trim();
  if (explicit) {
    return explicit;
  }
  const authUser = input.authUser?.trim();
  if (authUser && SIMPLE_EMAIL_PATTERN.test(authUser)) {
    return `Undefineds Support Team <${authUser}>`;
  }
  return input.defaultSenderName?.trim() || DEFAULT_FALLBACK_SENDER;
}

/**
 * Drop-in replacement for CSS `BaseEmailSender` that avoids hardcoded sender addresses
 * and exposes cached SMTP readiness checks so recovery routes fail with 503 instead of
 * returning false 200 success when mail delivery is unconfigured or broken.
 */
export class ConfigurableEmailSender extends BaseEmailSender {
  private readonly senderLogger = getLoggerFor(this);
  private readonly smtpHost: string;
  private verifyCache?: { ok: boolean; expiresAt: number };

  public constructor(args: EmailSenderArgs) {
    super({
      ...args,
      senderName: resolveEmailSenderFrom({
        explicitFrom: process.env.CSS_EMAIL_CONFIG_FROM,
        authUser: args.emailConfig?.auth?.user,
        defaultSenderName: args.senderName,
      }),
    });
    this.smtpHost = args.emailConfig?.host?.trim() ?? '';
  }

  public async verifyDelivery(): Promise<boolean> {
    if (!this.smtpHost) {
      return false;
    }
    const now = Date.now();
    if (this.verifyCache && this.verifyCache.expiresAt > now) {
      return this.verifyCache.ok;
    }
    try {
      const transporter = (this as unknown as { mailTransporter?: { verify?: () => Promise<unknown> } }).mailTransporter;
      if (typeof transporter?.verify === 'function') {
        await transporter.verify();
      }
      this.verifyCache = { ok: true, expiresAt: now + VERIFY_OK_TTL_MS };
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.senderLogger.error(`SMTP verification failed: ${message}`);
      this.verifyCache = { ok: false, expiresAt: now + VERIFY_FAIL_TTL_MS };
      return false;
    }
  }

  public markDeliveryFailure(): void {
    this.verifyCache = { ok: false, expiresAt: Date.now() + VERIFY_FAIL_TTL_MS };
  }

  public override async handle(args: EmailArgs): Promise<void> {
    try {
      await super.handle(args);
    } catch (error) {
      this.markDeliveryFailure();
      throw error;
    }
  }
}

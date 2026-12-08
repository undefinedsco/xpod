import { BaseEmailSender, type EmailSenderArgs } from '@solid/community-server';

const DEFAULT_FALLBACK_SENDER = 'Undefineds Support Team <support@undefineds.co>';
const SIMPLE_EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+$/u;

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
 * Drop-in replacement for CSS `BaseEmailSender` that avoids hardcoded sender addresses:
 * 1. Explicit `CSS_EMAIL_CONFIG_FROM` wins when set (for custom display names or non-email SMTP usernames like Resend/SES).
 * 2. Otherwise derives `Undefineds Support Team <authUser>` when `emailConfig.auth.user` is an email address, preventing SMTP 553 mismatches.
 * 3. Falls back to `senderName` or the default support address.
 */
export class ConfigurableEmailSender extends BaseEmailSender {
  public constructor(args: EmailSenderArgs) {
    super({
      ...args,
      senderName: resolveEmailSenderFrom({
        explicitFrom: process.env.CSS_EMAIL_CONFIG_FROM,
        authUser: args.emailConfig?.auth?.user,
        defaultSenderName: args.senderName,
      }),
    });
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigurableEmailSender, resolveEmailSenderFrom } from '../../src/identity/ConfigurableEmailSender';

describe('ConfigurableEmailSender', () => {
  const originalFrom = process.env.CSS_EMAIL_CONFIG_FROM;

  afterEach(() => {
    if (originalFrom === undefined) delete process.env.CSS_EMAIL_CONFIG_FROM;
    else process.env.CSS_EMAIL_CONFIG_FROM = originalFrom;
  });

  it('prefers explicit CSS_EMAIL_CONFIG_FROM, then derives from email-like authUser, then falls back', () => {
    expect(resolveEmailSenderFrom({
      explicitFrom: 'Xpod CN <noreply@undefineds.cn>',
      authUser: 'support@undefineds.cn',
      defaultSenderName: 'Fallback <support@undefineds.co>',
    })).toBe('Xpod CN <noreply@undefineds.cn>');

    expect(resolveEmailSenderFrom({
      explicitFrom: '   ',
      authUser: 'support@undefineds.cn',
      defaultSenderName: 'Fallback <support@undefineds.co>',
    })).toBe('Undefineds Support Team <support@undefineds.cn>');

    expect(resolveEmailSenderFrom({
      authUser: 'resend',
      defaultSenderName: 'Fallback <support@undefineds.co>',
    })).toBe('Fallback <support@undefineds.co>');

    expect(resolveEmailSenderFrom({
      authUser: 'apikey',
    })).toBe('Undefineds Support Team <support@undefineds.co>');
  });

  it('passes resolved senderName to BaseEmailSender transport on handle()', async () => {
    delete process.env.CSS_EMAIL_CONFIG_FROM;
    const derivedSender = new ConfigurableEmailSender({
      emailConfig: {
        host: 'smtp.example.test',
        port: 465,
        auth: { user: 'noreply@undefineds.cn', pass: 'secret' },
      },
      senderName: 'Undefineds Support Team <support@undefineds.co>',
    });
    const sendMail = vi.fn().mockResolvedValue(undefined);
    (derivedSender as unknown as { mailTransporter: { sendMail: typeof sendMail } }).mailTransporter = { sendMail };

    await derivedSender.handle({
      recipient: 'user@example.test',
      subject: 'Reset your password',
      text: 'Reset link',
      html: '<p>Reset link</p>',
    });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: 'Undefineds Support Team <noreply@undefineds.cn>',
      to: 'user@example.test',
    }));

    process.env.CSS_EMAIL_CONFIG_FROM = 'Custom Brand <mail@undefineds.cn>';
    const overrideSender = new ConfigurableEmailSender({
      emailConfig: {
        host: 'smtp.example.test',
        port: 465,
        auth: { user: 'resend', pass: 'secret' },
      },
      senderName: 'Undefineds Support Team <support@undefineds.co>',
    });
    const sendMailOverride = vi.fn().mockResolvedValue(undefined);
    (overrideSender as unknown as { mailTransporter: { sendMail: typeof sendMailOverride } }).mailTransporter = {
      sendMail: sendMailOverride,
    };

    await overrideSender.handle({
      recipient: 'user@example.test',
      subject: 'Reset your password',
      text: 'Reset link',
      html: '<p>Reset link</p>',
    });
    expect(sendMailOverride).toHaveBeenCalledWith(expect.objectContaining({
      from: 'Custom Brand <mail@undefineds.cn>',
    }));
  });
});

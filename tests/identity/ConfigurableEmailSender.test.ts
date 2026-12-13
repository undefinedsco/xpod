import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '@solid/community-server';
import { ConfigurableEmailSender, resolveEmailSenderFrom } from '../../src/identity/ConfigurableEmailSender';
import { CheckedForgotPasswordHandler } from '../../src/identity/CheckedForgotPasswordHandler';
import { safeXpodRecoveryMessage } from '../../ui/src/auth/xpod-account-copy';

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

  it('verifyDelivery returns false when host is empty or SMTP verify fails (535) and caches healthy checks', async () => {
    const unconfigured = new ConfigurableEmailSender({
      emailConfig: { host: '', port: 587, auth: { user: '', pass: '' } },
    });
    expect(await unconfigured.verifyDelivery()).toBe(false);

    const broken = new ConfigurableEmailSender({
      emailConfig: { host: 'smtp.qq.com', port: 465, auth: { user: 'a@b.cn', pass: 'bad' } },
    });
    const verifyFail = vi.fn().mockRejectedValue(new Error('Invalid login: 535 Error: authentication failed'));
    (broken as unknown as { mailTransporter: { verify: typeof verifyFail } }).mailTransporter = { verify: verifyFail };
    expect(await broken.verifyDelivery()).toBe(false);
    expect(await broken.verifyDelivery()).toBe(false);
    expect(verifyFail).toHaveBeenCalledTimes(1);

    const healthy = new ConfigurableEmailSender({
      emailConfig: { host: 'smtp.qq.com', port: 465, auth: { user: 'a@b.cn', pass: 'good' } },
    });
    const verifyOk = vi.fn().mockResolvedValue(true);
    (healthy as unknown as { mailTransporter: { verify: typeof verifyOk } }).mailTransporter = { verify: verifyOk };
    expect(await healthy.verifyDelivery()).toBe(true);
    expect(await healthy.verifyDelivery()).toBe(true);
    expect(verifyOk).toHaveBeenCalledTimes(1);
    healthy.markDeliveryFailure();
    expect(await healthy.verifyDelivery()).toBe(false);
  });
});

describe('CheckedForgotPasswordHandler', () => {
  function makeDeps(emailSender: ConfigurableEmailSender) {
    const findByEmail = vi.fn();
    const generate = vi.fn().mockResolvedValue('record-123');
    const render = vi.fn().mockResolvedValue('<p>reset</p>');
    const handler = new CheckedForgotPasswordHandler({
      passwordStore: { findByEmail } as never,
      forgotPasswordStore: { generate } as never,
      templateEngine: { handleSafe: render },
      emailSender,
      resetRoute: { getPath: () => 'https://id.undefineds.cn/.account/login/password/reset/' } as never,
    });
    return { handler, findByEmail, generate, render };
  }

  it('returns 503 BEFORE looking up account when SMTP is down (no false 200 and no email enumeration)', async () => {
    const sender = new ConfigurableEmailSender({
      emailConfig: { host: 'smtp.qq.com', port: 465, auth: { user: 'a@b.cn', pass: 'bad' } },
    });
    (sender as unknown as { mailTransporter: { verify: () => Promise<never> } }).mailTransporter = {
      verify: async () => { throw new Error('Invalid login: 535'); },
    };
    const { handler, findByEmail } = makeDeps(sender);

    await expect(
      handler.handle({ json: { email: 'known@example.test' } } as never),
    ).rejects.toSatisfy((error: unknown) => HttpError.isInstance(error) && error.statusCode === 503);
    await expect(
      handler.handle({ json: { email: 'unknown@example.test' } } as never),
    ).rejects.toSatisfy((error: unknown) => HttpError.isInstance(error) && error.statusCode === 503);
    expect(findByEmail).not.toHaveBeenCalled();
    expect(safeXpodRecoveryMessage(503)).toContain('邮件服务暂不可用');
  });

  it('returns 200 silently for unknown email when SMTP is healthy, sends mail for known email, and returns 503 if sendMail throws', async () => {
    const sender = new ConfigurableEmailSender({
      emailConfig: { host: 'smtp.qq.com', port: 465, auth: { user: 'support@undefineds.cn', pass: 'ok' } },
    });
    const sendMail = vi.fn().mockResolvedValue(undefined);
    (sender as unknown as { mailTransporter: { verify: () => Promise<boolean>; sendMail: typeof sendMail } }).mailTransporter = {
      verify: async () => true,
      sendMail,
    };
    const { handler, findByEmail } = makeDeps(sender);

    findByEmail.mockResolvedValueOnce(undefined);
    const unknownRes = await handler.handle({ json: { email: 'nobody@example.test' } } as never);
    expect(unknownRes.json).toEqual({ email: 'nobody@example.test' });
    expect(sendMail).not.toHaveBeenCalled();

    findByEmail.mockResolvedValueOnce({ id: 'pwd-1' });
    const knownRes = await handler.handle({ json: { email: 'alice@example.test' } } as never);
    expect(knownRes.json).toEqual({ email: 'alice@example.test' });
    expect(sendMail).toHaveBeenCalledTimes(1);

    // Sudden SMTP failure during sendMail propagates 503 instead of fake 200.
    findByEmail.mockResolvedValueOnce({ id: 'pwd-1' });
    sendMail.mockRejectedValueOnce(new Error('553 Mail from must equal authorized user'));
    await expect(
      handler.handle({ json: { email: 'alice@example.test' } } as never),
    ).rejects.toSatisfy((error: unknown) => HttpError.isInstance(error) && error.statusCode === 503);
  });
});

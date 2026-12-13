import {
  BadRequestHttpError,
  ForgotPasswordHandler,
  HttpError,
  type EmailSender,
  type ForgotPasswordHandlerArgs,
  type ForgotPasswordStore,
  type InteractionRoute,
  type JsonInteractionHandlerInput,
  type JsonRepresentation,
  type PasswordStore,
} from '@solid/community-server';
import { isVerifiableEmailSender } from './ConfigurableEmailSender';

const EMAIL_SYNTAX_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

type ForgotOutType = { email: string };

export interface CheckedForgotPasswordHandlerArgs {
  passwordStore: PasswordStore;
  forgotPasswordStore: ForgotPasswordStore;
  templateEngine: unknown;
  emailSender: EmailSender;
  resetRoute: InteractionRoute;
}

/**
 * Drop-in replacement for CSS `ForgotPasswordHandler`.
 *
 * Verifies SMTP delivery readiness BEFORE looking up whether the email exists so:
 * 1. Broken/unconfigured SMTP fails loudly with HTTP 503 instead of returning a false 200 success.
 * 2. Both registered and unregistered emails receive the same 503 when SMTP is down, preserving
 *    account-existence privacy (no email enumeration side channel).
 * 3. When SMTP is healthy, unknown emails still return 200 silently, while real delivery failures
 *    propagate HTTP 503 and invalidate the readiness cache.
 */
export class CheckedForgotPasswordHandler extends ForgotPasswordHandler {
  private readonly checkedPasswordStore: PasswordStore;
  private readonly checkedForgotPasswordStore: ForgotPasswordStore;
  private readonly checkedTemplateEngine: ForgotPasswordHandlerArgs['templateEngine'];
  private readonly checkedEmailSender: EmailSender;
  private readonly checkedResetRoute: InteractionRoute;

  public constructor(args: CheckedForgotPasswordHandlerArgs) {
    const typedArgs: ForgotPasswordHandlerArgs = {
      passwordStore: args.passwordStore,
      forgotPasswordStore: args.forgotPasswordStore,
      templateEngine: args.templateEngine as ForgotPasswordHandlerArgs['templateEngine'],
      emailSender: args.emailSender,
      resetRoute: args.resetRoute,
    };
    super(typedArgs);
    this.checkedPasswordStore = typedArgs.passwordStore;
    this.checkedForgotPasswordStore = typedArgs.forgotPasswordStore;
    this.checkedTemplateEngine = typedArgs.templateEngine;
    this.checkedEmailSender = typedArgs.emailSender;
    this.checkedResetRoute = typedArgs.resetRoute;
  }

  public override async handle({ json }: JsonInteractionHandlerInput): Promise<JsonRepresentation<ForgotOutType>> {
    const rawEmail = json && typeof json === 'object' && 'email' in json
      ? (json as { email?: unknown }).email
      : undefined;
    const email = typeof rawEmail === 'string' ? rawEmail.trim() : '';
    if (!email || !EMAIL_SYNTAX_PATTERN.test(email)) {
      throw new BadRequestHttpError('A valid email address is required.');
    }

    if (isVerifiableEmailSender(this.checkedEmailSender)) {
      const ready = await this.checkedEmailSender.verifyDelivery();
      if (!ready) {
        throw new HttpError(503, 'ServiceUnavailableHttpError', 'Password recovery email service is unavailable.');
      }
    }

    const payload = await this.checkedPasswordStore.findByEmail(email);
    if (!payload?.id) {
      this.logger.warn(`Password reset request for unknown email ${email}`);
      return { json: { email } };
    }

    try {
      const recordId = await this.checkedForgotPasswordStore.generate(payload.id);
      this.logger.info(`Sending password reset to ${email}`);
      const resetLink = `${this.checkedResetRoute.getPath()}?rid=${encodeURIComponent(recordId)}`;
      const renderedEmail = await this.checkedTemplateEngine.handleSafe({ contents: { resetLink } });
      await this.checkedEmailSender.handleSafe({
        recipient: email,
        subject: 'Reset your password',
        text: `To reset your password, go to this link: ${resetLink}`,
        html: renderedEmail,
      });
    } catch (error) {
      if (isVerifiableEmailSender(this.checkedEmailSender)) {
        this.checkedEmailSender.markDeliveryFailure();
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Problem sending a recovery mail: ${message}`);
      throw new HttpError(503, 'ServiceUnavailableHttpError', 'Password recovery email service is unavailable.');
    }

    return { json: { email } };
  }
}

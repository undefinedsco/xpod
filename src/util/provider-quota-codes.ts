/**
 * Provider response codes that mean the selected account, app or project
 * has reached its usage or spending limit. Some providers send HTTP 429 for
 * these limits. The Gateway and embedding classifiers share this exact set
 * to distinguish them from temporary request throttling.
 *
 * Sources:
 * https://developers.openai.com/api/docs/guides/error-codes
 * https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/api_bridge.rs
 * https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
 * https://github.com/anomalyco/opencode/blob/5caf1f9f6f5f30e13fc50a788ad953d97ae3748f/packages/console/app/src/routes/zen/util/handler.ts#L507-L531
 */
const QUOTA_EXHAUSTED_PROVIDER_CODES: ReadonlySet<string> = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'subscription_sharing_usage_limit_exceeded',
  'usage_limit_reached',
  'GoUsageLimitError',
]);

/** True only for an exact, documented quota/billing response code. */
export function isQuotaExhaustedProviderCode(code: string | undefined): boolean {
  return code !== undefined && QUOTA_EXHAUSTED_PROVIDER_CODES.has(code);
}

/** Keep an exact quota marker even when another field has a generic throttle code. */
export function selectProviderErrorCode(...codes: (string | undefined)[]): string | undefined {
  return codes.find(isQuotaExhaustedProviderCode) ?? codes.find(code => code !== undefined);
}

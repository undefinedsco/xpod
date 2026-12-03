import {
  APICallError,
  LoadAPIKeyError,
  NoSuchModelError,
  RetryError,
} from 'ai';
import { isQuotaExhaustedProviderCode, selectProviderErrorCode } from '../../util/provider-quota-codes';
import { readProviderRetryAfterHeader, retryAfterDelayMs } from '../../util/retry-after';
import { isEmbeddingPolicyRejection } from './EmbeddingModelPolicy';

export type EmbeddingProviderFailureCategory =
  | 'embedding_authentication_failed'
  | 'embedding_authorization_failed'
  | 'embedding_model_invalid'
  | 'embedding_request_invalid'
  | 'embedding_quota_exhausted'
  | 'embedding_rate_limited'
  | 'embedding_upstream_unavailable'
  | 'embedding_provider_failed';

export interface EmbeddingProviderFailure {
  retryable: boolean;
  category: EmbeddingProviderFailureCategory;
  retryAt?: number;
}

function unwrapEmbeddingProviderError(error: unknown): unknown {
  return RetryError.isInstance(error) && error.lastError !== error
    ? unwrapEmbeddingProviderError(error.lastError)
    : error;
}

function embeddingRetryHint(error: APICallError): string | undefined {
  return readProviderRetryAfterHeader(new Headers(error.responseHeaders));
}

/** Only the upstream HTTP status and a validated retry hint cross the API boundary. */
export function readEmbeddingProviderHttpError(error: unknown): { status: number; retryAfter?: string } | undefined {
  const cause = unwrapEmbeddingProviderError(error);
  if (!APICallError.isInstance(cause)) return undefined;
  const status = cause.statusCode;
  if (status === undefined || !Number.isInteger(status) || status < 400 || status > 599) return undefined;
  return { status, retryAfter: embeddingRetryHint(cause) };
}

/** Classify AI SDK failures without inspecting provider-specific message text. */
export function classifyEmbeddingProviderFailure(failure: unknown): EmbeddingProviderFailure {
  const error = unwrapEmbeddingProviderError(failure);
  // A deployment rejecting the model or the endpoint is a permanent
  // configuration problem: the same request must not be retried against the provider.
  if (isEmbeddingPolicyRejection(error)) {
    return { retryable: false, category: 'embedding_model_invalid' };
  }
  if (NoSuchModelError.isInstance(error)) {
    return { retryable: false, category: 'embedding_model_invalid' };
  }
  if (LoadAPIKeyError.isInstance(error)) {
    return { retryable: false, category: 'embedding_authentication_failed' };
  }
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const now = Date.now();
    const delay = retryAfterDelayMs(embeddingRetryHint(error), now);
    const retry = delay === undefined ? {} : { retryAt: now + delay };
    if (status === 401) {
      return { retryable: false, category: 'embedding_authentication_failed' };
    }
    if (status === 403) {
      return { retryable: false, category: 'embedding_authorization_failed' };
    }
    if (status === 404) {
      return { retryable: false, category: 'embedding_model_invalid' };
    }
    if (status === 402) {
      return { retryable: true, category: 'embedding_quota_exhausted', ...retry };
    }
    if (status === 429) {
      // Some providers report an exhausted balance/spend limit with HTTP 429.
      // Only an exact structured code proves that; everything else stays the
      // temporary rate-limit failure.
      const category = isQuotaExhaustedProviderCode(apiCallErrorCode(error))
        ? 'embedding_quota_exhausted'
        : 'embedding_rate_limited';
      return { retryable: true, category, ...retry };
    }
    if (error.isRetryable || status === 408 || status === 409 || (status !== undefined && status >= 500)) {
      return { retryable: true, category: 'embedding_upstream_unavailable', ...retry };
    }
    if (status !== undefined && status >= 400 && status < 500) {
      return { retryable: false, category: 'embedding_request_invalid' };
    }
  }
  return { retryable: true, category: 'embedding_provider_failed' };
}

/**
 * Read exact codes and types from the SDK's parsed structured error object.
 * Provider prose and non-string values never change the classification.
 */
function apiCallErrorCode(error: APICallError): string | undefined {
  const data = error.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const providerError = (data as Record<string, unknown>).error;
  if (!providerError || typeof providerError !== 'object' || Array.isArray(providerError)) return undefined;
  const { code, type } = providerError as Record<string, unknown>;
  return selectProviderErrorCode(
    typeof code === 'string' ? code : undefined,
    typeof type === 'string' ? type : undefined,
  );
}

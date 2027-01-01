import { redactSecrets } from '@undefineds.co/xpod-client';
import type { ApprovalDetail } from './ApprovalRequestDetail';

/**
 * The part of a request that has no address anywhere else: the operation exists
 * only in the worker's tool call. It is put together before anybody judges, kept
 * in the owner's Pod, and given unchanged to the judge. Everything that already
 * is a resource (the Run with its task, wording and repository, the Approval with
 * the verdict) is linked from its Evidence record and never copied here.
 * See `docs/decision-material-and-precedents.md`.
 */
export interface DecisionMaterial {
  readonly v: 1;
  /** Taken from the tool call by the program. */
  readonly request: Omit<ApprovalDetail, 'reason' | 'scope' | 'outerSandbox'>;
  /** The worker's own words. Unverified, and never part of a precedent's verdict. */
  readonly claim?: string;
  readonly scope: ApprovalDetail['scope'] & { readonly outerSandbox: boolean };
  /** Something that looked like a secret was taken out. */
  readonly redacted?: true;
}

/** Small enough for any judge to read whole, so what was kept is also what was judged. */
const REQUEST_CHARS = 24_000;

export function buildDecisionMaterial(detail: ApprovalDetail): DecisionMaterial {
  const { reason, scope, outerSandbox, ...operation } = detail;
  let redacted = false as boolean;
  const clean = <T>(value: T): T => {
    if (typeof value === 'string') {
      const text = redactSecrets(value);
      redacted ||= text !== value;
      return text as T;
    }
    if (Array.isArray(value)) return value.map(clean) as T;
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([ key, item ]) => [ key, clean(item) ])) as T;
  };
  // Cleaned before it is cut: half a secret is no longer recognised as one.
  const request = clean(operation);
  const claim = clean(reason);
  const limits = clean(scope);
  while (JSON.stringify(request).length > REQUEST_CHARS && request.changes.pop()) request.changesTruncated = true;
  while (JSON.stringify(request).length > REQUEST_CHARS && request.files.pop()) request.filesTruncated = true;
  return {
    v: 1, request, ...(claim !== undefined && { claim }), scope: { ...limits, outerSandbox }, ...(redacted && { redacted: true as const }),
  };
}

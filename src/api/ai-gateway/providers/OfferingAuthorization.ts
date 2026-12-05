/** Public entry points, separate from how the resulting credential authenticates. */
export interface OfferingAuthorizationMethod {
  id: string;
  authMode: 'oauth' | 'deviceCode' | 'local' | 'apiKey';
  connectMode?: 'authorizationCodeOAuth' | 'deviceCodeOAuth' | 'browserAssistedApiKey';
  /**
   * Wording is the applet's (`display-wording.ts` in `@undefineds.co/ai-connections`),
   * decided from the entry's id. The gateway names the entry and says whether this
   * deployment can offer it; it does not write the button.
   */
  label?: string;
  lifecycle: 'active' | 'unavailable';
  reason?: string;
  custody?: 'execution-host';
}

/**
 * Program-side subscription admission.
 *
 * Technical compatibility, the provider's official scope, the account's actual
 * grant, and a real inference request are four independent conditions (spec
 * §5.4). This declaration is the program's own record of the second and third:
 * it ships with the build, is never derived from a login result, a stored
 * credential, caller-declared scopes, or a request header, and it gates every
 * path that would otherwise spend a subscription session - starting an
 * authorization, importing a host session, refreshing a token, discovering
 * models, reading quota, and dispatching inference.
 *
 * `granted` is program-level evidence that the build's own registration was
 * issued the declared `inferenceGrant`. It says nothing about any individual
 * account: whether a particular plan may run a request stays the provider's
 * decision at request time. A login that only proves identity leaves it false,
 * and a third-party public CLI client identity can never satisfy it.
 */
export interface SubscriptionAdmissionDeclaration {
  /** Program/issuer that must approve this use. */
  program: string;
  approval: {
    /** Application registration Xpod itself may present upstream, when one was approved. */
    registration?: { integrationId: string };
    /** Granted scope that proves plan inference (for example `chatgpt.tokens.use.direct`). */
    inferenceGrant?: string;
    /** Whether this build ships verified evidence of that grant. */
    granted: boolean;
  };
  /**
   * Deployment and workload this declaration covers. These narrow an already
   * approved registration; they never substitute for one.
   */
  deployments: SubscriptionDeployment[];
  workloads: SubscriptionWorkload[];
  /**
   * Where the program requires the session to live. Xpod only ever holds its own
   * granted session in its credential store; a host client's session file is
   * another product's token custody and is never adopted as an admission basis.
   */
  tokenBoundary: SubscriptionTokenCustody;
  /**
   * Entries the applet may display for this offering.
   *
   * Display is not registration: naming an entry here never attaches a client
   * id, a protocol, or a callback to it. It exists so the product can explain
   * what is missing while the offering is unavailable.
   */
  displayMethods: readonly OfferingAuthorizationMethodId[];
  /**
   * Entries an approved registration may actually start.
   *
   * This is the allowlist a future grant is bounded by: even with verified
   * program authorization, an entry that is not listed here is never exposed.
   * `local-session-import` additionally requires `host-session-import` custody.
   */
  registeredMethods: readonly OfferingAuthorizationMethodId[];
}

export type SubscriptionDeployment = 'local' | 'cloud';
export type SubscriptionWorkload = 'interactive' | 'index';

/**
 * Authorization entries the product may show for a subscription offering.
 *
 * These are display capabilities, not client registrations: a build with no
 * approved registration still names the entries so the applet can explain what
 * is missing, but no identity or protocol is attached to them.
 */
export type OfferingAuthorizationMethodId = 'browser-oauth' | 'device-code' | 'local-session-import';

/**
 * Where the program allows a subscription session to live.
 *
 * `xpod-credential-store` is Xpod's own token custody. `host-session-import`
 * means the installed CLI's file is the source of truth, which is only valid
 * for an independently supported path that explicitly declares it.
 */
export type SubscriptionTokenCustody = 'xpod-credential-store' | 'execution-host-store' | 'host-session-import';

export type OfferingAdmissionCode =
  | 'admitted'
  | 'application_registration_unavailable'
  | 'inference_grant_unverified'
  | 'deployment_unavailable'
  | 'workload_unavailable';

export interface OfferingAdmissionDecision {
  status: 'admitted' | 'unavailable';
  code: OfferingAdmissionCode;
  reason?: string;
}

const ADMISSION_REASONS: Record<Exclude<OfferingAdmissionCode, 'admitted'>, string> = {
  application_registration_unavailable:
    '未配置经供应商批准的 Xpod 应用注册，订阅接入暂不可用；请改用 API Key 接入。',
  inference_grant_unverified:
    '尚未验证该套餐实际授予的推理权限，订阅接入暂不可用；仅登录成功不代表已获授权。',
  deployment_unavailable: '该订阅接入未获准用于当前部署方式。',
  workload_unavailable: '该订阅接入未获准用于当前工作负载。',
};

/**
 * OpenAI's ChatGPT-plan offering. This build has no Xpod application
 * registration for it and no granted Responses-API scope: the ChatGPT sign-in
 * that exists today authorizes a public CLI client, which is that client's
 * identity, not Xpod's. The offering therefore stays unavailable until an
 * approved registration and a granted inference scope are provisioned.
 *
 * The published open-source path for this plan is interactive browser OAuth:
 * a per-account issued client tied to a stable host, an exact loopback
 * callback, and a protected local credential record whose granted token reaches
 * `GET https://api.openai.com/v1/models` and `POST https://api.openai.com/v1/responses`.
 * That is the only entry this declaration names, for display and for a future
 * approved registration alike. Device code and host-session import are not part
 * of that path, and the old ChatGPT backend route is not a route this build may
 * advertise at all, so neither is listed and no adapter, callback or token
 * exchange exists for them.
 */
export const OPENAI_SUBSCRIPTION_ADMISSION: SubscriptionAdmissionDeclaration = {
  program: 'openai/sign-in-with-chatgpt',
  approval: {
    inferenceGrant: 'chatgpt.tokens.use.direct',
    granted: false,
  },
  deployments: [ 'local' ],
  workloads: [ 'interactive' ],
  tokenBoundary: 'execution-host-store',
  displayMethods: [ 'browser-oauth' ],
  registeredMethods: [ 'browser-oauth' ],
};

/**
 * Anthropic's Claude Pro/Max offering.
 *
 * Xpod has no approved Anthropic application registration for this direct
 * subscription path, and this build deliberately keeps none: the P2 decision is
 * to retire it rather than to borrow the Claude Code CLI's identity or login
 * state. The declaration is the offering's recognition record, so stored rows
 * from earlier builds can still be identified, listed and removed without ever
 * being opened, renewed, discovered or dispatched.
 *
 * `registeredMethods` is empty on purpose. Unlike OpenAI's browser allowance,
 * no method of this offering may be brought back by a future grant: re-enabling
 * the path requires a code change that adds a real registration, never a build
 * flag or an account login.
 */
export const ANTHROPIC_SUBSCRIPTION_ADMISSION: SubscriptionAdmissionDeclaration = {
  program: 'anthropic/claude-subscription',
  approval: {
    inferenceGrant: 'claude.subscription.tokens.use.direct',
    granted: false,
  },
  // The offering is host-local: it may only ever be considered on a local
  // deployment, and only for interactive work.
  deployments: [ 'local' ],
  workloads: [ 'interactive' ],
  tokenBoundary: 'xpod-credential-store',
  // Nothing is displayed: the offering publishes no Connect entry at all, which
  // is how the applet already rendered it. The declaration exists to gate
  // recognition, not to advertise a button.
  displayMethods: [],
  registeredMethods: [],
};

/**
 * Program-side dispatch requirement.
 *
 * Some offerings are not a subscription Xpod registers for: the user brings an
 * ordinary API key to a plan whose terms allow it only from a coding agent. This
 * declaration is the program's own statement of which of *Xpod's* entry points
 * may spend that key. It never turns an offering on - the offering is an ordinary
 * API key path - it can only narrow where dispatch may happen.
 *
 * The evidence is a task-layer grant this deployment issued, sealed and keeps for
 * the owner. A caller cannot mint one, and a stored Pod key is not one, so the
 * requirement cannot be satisfied by a request header, a prompt, a model name or
 * a deployment flag. It is checked only on dispatch: listing, discovery and quota
 * keep working, because those read the owner's own metadata instead of starting a
 * generation.
 */
export interface OfferingDispatchDeclaration {
  provider: string;
  offeringId: string;
  /** Deployments in which a dispatch may happen at all. */
  deployments: SubscriptionDeployment[];
  /** Dispatch must present a task-layer grant this deployment issued for the owner. */
  requiresServerExecutionGrant: true;
  /**
   * Truthful program identity the Gateway presents upstream instead of forwarding
   * whatever the caller sent. `client` is the product name, never another vendor's.
   */
  upstreamIdentity?: { client: string };
}

/** What this request can prove about the entry point that produced it. */
export interface OfferingDispatchEvidence {
  /** The request authenticated with a task-layer grant this deployment issued and sealed. */
  serverExecutionGrant: boolean;
}

export type OfferingDispatchBlockCode = 'deployment_unavailable' | 'execution_grant_unverified';

export interface OfferingDispatchDecision {
  status: 'admitted' | 'blocked';
  code: 'admitted' | OfferingDispatchBlockCode;
  reason?: string;
}

const DISPATCH_REASONS: Record<OfferingDispatchBlockCode, string> = {
  deployment_unavailable: '该接入未获准用于当前部署方式。',
  execution_grant_unverified:
    '该接入只允许由本机已授权的编码执行使用；请从 Xpod 的任务或本机 Pi 设备发起，而不是直接用密钥调用。',
};

/**
 * The dispatch requirements this build ships.
 *
 * OpenCode Go is a coding-agent plan with no Xpod program registration: the user's
 * own key stays usable exactly where Xpod itself runs the coding harness on this
 * machine, and nowhere a bare request could spend it.
 */
export const OFFERING_DISPATCH_DECLARATIONS: readonly OfferingDispatchDeclaration[] = [
  {
    provider: 'custom',
    offeringId: 'opencode-go',
    deployments: ['local'],
    requiresServerExecutionGrant: true,
    upstreamIdentity: { client: 'Xpod' },
  },
];

/** The dispatch declaration that applies to an offering, if this build ships one. */
export function offeringDispatchDeclaration(
  provider: string,
  offeringId: string | undefined,
): OfferingDispatchDeclaration | undefined {
  if (!offeringId) return undefined;
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedOffering = offeringId.trim().toLowerCase();
  return OFFERING_DISPATCH_DECLARATIONS.find((declaration) =>
    declaration.provider === normalizedProvider
    && declaration.offeringId === normalizedOffering);
}

/**
 * Decide whether a dispatch may use this offering. `undefined` means the offering
 * has no dispatch requirement and the caller's existing behavior applies.
 */
export function evaluateOfferingDispatch(
  declaration: OfferingDispatchDeclaration,
  input: { deployment: SubscriptionDeployment; evidence?: OfferingDispatchEvidence },
): OfferingDispatchDecision {
  if (!declaration.deployments.includes(input.deployment)) {
    return blockedDispatch('deployment_unavailable');
  }
  if (declaration.requiresServerExecutionGrant && input.evidence?.serverExecutionGrant !== true) {
    return blockedDispatch('execution_grant_unverified');
  }
  return { status: 'admitted', code: 'admitted' };
}

/** One offering's dispatch decision, or undefined when it declares no requirement. */
export function offeringDispatchFor(input: {
  provider: string;
  offeringId?: string;
  deployment: SubscriptionDeployment;
  evidence?: OfferingDispatchEvidence;
}): OfferingDispatchDecision | undefined {
  const declaration = offeringDispatchDeclaration(input.provider, input.offeringId);
  if (!declaration) return undefined;
  return evaluateOfferingDispatch(declaration, {
    deployment: input.deployment,
    ...(input.evidence ? { evidence: input.evidence } : {}),
  });
}

function blockedDispatch(code: OfferingDispatchBlockCode): OfferingDispatchDecision {
  return { status: 'blocked', code, reason: DISPATCH_REASONS[code] };
}

export interface SubscriptionAuthorizationBinding {
  provider: string;
  offeringId: string;
  /**
   * The Xpod integration this offering may present upstream, when the build has
   * one. Absent means no approved registration exists, so nothing may be
   * instantiated for the offering even if a future declaration is granted.
   */
  integrationId?: string;
  admission?: SubscriptionAdmissionDeclaration;
}

/** Xpod integrations supplement the shared offering catalog with runtime capabilities. */
export const SUBSCRIPTION_AUTHORIZATION_BINDINGS: readonly SubscriptionAuthorizationBinding[] = [
  {
    // The offering keeps its declaration and display entries but publishes no
    // registration and no integration: the public CLI client identity this build
    // used to know how to present is not Xpod's, and no approved registration
    // exists to replace it.
    provider: 'openai',
    offeringId: 'official-subscription',
    admission: OPENAI_SUBSCRIPTION_ADMISSION,
  },
  {
    // The direct Claude subscription is retired under P2: the declaration keeps
    // the offering recognizable (its catalog entry and old rows stay visible for
    // management/removal) while refusing every stored device-code or
    // authorization-code session before it can be opened, renewed, discovered or
    // dispatched. No integration id ships, and `registeredMethods` is empty, so
    // no future approval can turn the path back on without an explicit code
    // change.
    provider: 'anthropic',
    offeringId: 'official-subscription',
    admission: ANTHROPIC_SUBSCRIPTION_ADMISSION,
  },
  {
    // Kimi's Token Plan is an existing, independently valid API-key/device path.
    // This branch does not re-adjudicate it: with no declaration the offering
    // keeps its catalog lifecycle and its registered integration, and every
    // admission consumer leaves it alone. Adding a declaration later is how a
    // future review would gate it.
    provider: 'kimi',
    offeringId: 'subscription-key',
    integrationId: 'kimi-code-public',
  },
];

/**
 * Evaluate one offering's declaration for a deployment and workload. The first
 * missing piece of evidence is the reported reason: a registration this build
 * does not have cannot be replaced by a login, so that check comes first.
 */
export function evaluateSubscriptionAdmission(
  declaration: SubscriptionAdmissionDeclaration,
  input: { deployment: SubscriptionDeployment; workload?: SubscriptionWorkload },
): OfferingAdmissionDecision {
  if (!declaration.approval.registration) {
    return unavailable('application_registration_unavailable');
  }
  if (!declaration.approval.granted) {
    return unavailable('inference_grant_unverified');
  }
  if (!declaration.deployments.includes(input.deployment)) {
    return unavailable('deployment_unavailable');
  }
  if (!declaration.workloads.includes(input.workload ?? 'interactive')) {
    return unavailable('workload_unavailable');
  }
  return { status: 'admitted', code: 'admitted' };
}

/** The binding a program-side declaration belongs to, if this offering has one. */
export function subscriptionAuthorizationBinding(
  provider: string,
  offeringId: string | undefined,
): SubscriptionAuthorizationBinding | undefined {
  if (!offeringId) return undefined;
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedOffering = offeringId.trim().toLowerCase();
  return SUBSCRIPTION_AUTHORIZATION_BINDINGS.find((binding) =>
    binding.provider === normalizedProvider
    && binding.offeringId === normalizedOffering);
}

/** The division that ships with a binding's admission declaration, if any. */
export function subscriptionAdmissionDeclaration(
  provider: string,
  offeringId: string | undefined,
): SubscriptionAdmissionDeclaration | undefined {
  return subscriptionAuthorizationBinding(provider, offeringId)?.admission;
}

/** One binding's decision for a deployment/workload, if it declares admission at all. */
export function subscriptionAdmissionFor(input: {
  provider: string;
  offeringId?: string;
  deployment: SubscriptionDeployment;
  workload?: SubscriptionWorkload;
}): OfferingAdmissionDecision | undefined {
  const declaration = subscriptionAdmissionDeclaration(input.provider, input.offeringId);
  if (!declaration) return undefined;
  return evaluateSubscriptionAdmission(declaration, {
    deployment: input.deployment,
    ...(input.workload ? { workload: input.workload } : {}),
  });
}

/**
 * Entries an admitted binding may expose for a deployment.
 *
 * Only explicitly registered methods are returned, and `local-session-import`
 * is additionally limited to a declaration whose token boundary is the host
 * session. Admission alone therefore never widens the surface: a future grant
 * exposes exactly what `registeredMethods` declares and nothing else.
 */
export function admittedSubscriptionMethods(
  binding: SubscriptionAuthorizationBinding,
  deployment: SubscriptionDeployment,
): OfferingAuthorizationMethodId[] {
  const declaration = binding.admission;
  if (!declaration || !binding.integrationId) return [];
  if (evaluateSubscriptionAdmission(declaration, { deployment }).status !== 'admitted') return [];
  return declaration.registeredMethods.filter((id) =>
    id !== 'local-session-import' || declaration.tokenBoundary === 'host-session-import');
}

/**
 * Whether the build's registered integration may be instantiated at all. An
 * integration without approved program evidence is not registered: no adapter,
 * no authorization URL, and no token exchange can be reached for it.
 *
 * Evidence is the actual declaration, never a deployment/build flag: an
 * admitted registration requires an approved application registration, a
 * verified inference grant, and a deployment/workload the declaration covers.
 * The host session is a second, independent boundary: importing another
 * product's token custody is not part of an inference grant.
 */
export function subscriptionIntegrationAdmitted(
  binding: SubscriptionAuthorizationBinding,
): boolean {
  if (!binding.integrationId) return false;
  // A binding without a declaration is an existing, independently valid path
  // (Kimi's Token Plan) this build does not re-adjudicate.
  if (!binding.admission) return true;
  return (['local', 'cloud'] as const).some((deployment) =>
    admittedSubscriptionMethods(binding, deployment).some((id) => id !== 'local-session-import'));
}

/**
 * Whether a host session importer may be registered for this binding.
 *
 * Separate from the inference decision because import adopts another product's
 * token custody rather than Xpod's own granted session. It stays false unless
 * the declaration both names `local-session-import` as registered and sets the
 * boundary to the host session.
 */
export function subscriptionSessionImportAdmitted(
  binding: SubscriptionAuthorizationBinding,
  deployment: SubscriptionDeployment,
): boolean {
  return admittedSubscriptionMethods(binding, deployment).includes('local-session-import');
}

/**
 * The display entries of an offering that ships a declaration.
 *
 * A pending admission marks every declared entry unavailable under the same
 * explicit reason; the entries themselves never imply a registration.
 */
export function subscriptionAuthorizationMethods(
  deployment: SubscriptionDeployment,
  binding?: SubscriptionAuthorizationBinding,
  decision?: OfferingAdmissionDecision,
): OfferingAuthorizationMethod[] {
  if (!binding) return [];
  const declaration = binding.admission;
  // An undeclared binding is an existing independently supported path (Kimi's
  // Token Plan). It keeps its derived device/import entries; only a declaration
  // may narrow the surface or add a browser entry.
  const displayMethods: readonly OfferingAuthorizationMethodId[] = declaration?.displayMethods
    ?? [ 'device-code', 'local-session-import' ];
  if (!displayMethods.length) return [];
  const admission = decision
    ?? (declaration ? evaluateSubscriptionAdmission(declaration, { deployment }) : undefined);
  const admitted = declaration
    ? (admission?.status === 'admitted'
      ? new Set(admittedSubscriptionMethods(binding, deployment))
      : new Set<OfferingAuthorizationMethodId>())
    : new Set(displayMethods);
  // A pending admission makes every entry unavailable under the same explicit
  // reason; the deployment reasons below only refine an admitted offering.
  const pending = admission?.status === 'unavailable' ? admission.reason : undefined;
  const method = (
    id: OfferingAuthorizationMethodId,
    authMode: OfferingAuthorizationMethod['authMode'],
    available: boolean,
    connectMode?: OfferingAuthorizationMethod['connectMode'],
    unavailableReason?: string,
  ): OfferingAuthorizationMethod => ({
    id,
    authMode,
    ...(connectMode ? { connectMode } : {}),
    lifecycle: pending || !available || !admitted.has(id) ? 'unavailable' : 'active',
    ...(pending ? { reason: pending } : available ? {} : { reason: unavailableReason }),
  });
  return displayMethods.map((id) => {
    switch (id) {
      case 'browser-oauth':
        return method(
          id,
          'oauth',
          deployment === 'local',
          'authorizationCodeOAuth',
          '浏览器登录需要本机回调，请在本机 Xpod 中使用。',
        );
      case 'device-code':
        return method(id, 'deviceCode', true, 'deviceCodeOAuth');
      case 'local-session-import':
        return method(
          id,
          'local',
          deployment === 'local'
            && (declaration === undefined || declaration.tokenBoundary === 'host-session-import'),
          undefined,
          '请在运行本机客户端的 Xpod 上导入登录态。',
        );
    }
  });
}

function unavailable(code: Exclude<OfferingAdmissionCode, 'admitted'>): OfferingAdmissionDecision {
  return { status: 'unavailable', code, reason: ADMISSION_REASONS[code] };
}

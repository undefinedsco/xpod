import { createHash } from 'node:crypto';
import {
  addUrl,
  buildThing,
  createAclFromFallbackAcl,
  createThing,
  getResourceAcl,
  getSolidDataset,
  getSolidDatasetWithAcl,
  getThingAll,
  getUrlAll,
  hasFallbackAcl,
  hasResourceAcl,
  saveAclFor,
  saveSolidDatasetAt,
  setAgentDefaultAccess,
  setAgentResourceAccess,
  setThing,
  solidDatasetAsTurtle,
} from '@inrupt/solid-client';
import { getLoggerFor } from 'global-logger-factory';
import { isPodAccessFailure, type PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import type { RoomMemberAccessGrantInput, RoomMemberAccessGrantResult } from '../handlers/MatrixInviteHandler';
import { MatrixError } from './MatrixError';
import { matrixUserIdForWebId } from './MatrixIdentity';
import { canonicalStorageRoot, deriveRoomStorageBinding } from './MatrixRoomDirectory';
import type { MatrixStore, MatrixStoreContext } from './types';

const logger = getLoggerFor('MatrixRoomAccess');

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const ACP = 'http://www.w3.org/ns/solid/acp#';
const ACL = 'http://www.w3.org/ns/auth/acl#';
const ACP_ACCESS_CONTROL_RESOURCE = `${ACP}AccessControlResource`;
const ACP_RESOURCE = `${ACP}resource`;
const ACP_ACCESS_CONTROL_LINK = `${ACP}accessControl`;
const ACP_MEMBER_ACCESS_CONTROL = `${ACP}memberAccessControl`;
const ACP_ACCESS_CONTROL = `${ACP}AccessControl`;
const ACP_APPLY = `${ACP}apply`;
const ACP_POLICY = `${ACP}Policy`;
const ACP_ALLOW = `${ACP}allow`;
const ACP_ANY_OF = `${ACP}anyOf`;
const ACP_MATCHER = `${ACP}Matcher`;
const ACP_AGENT = `${ACP}agent`;

const DEFAULT_TIMEOUT_MS = 15_000;

export type MatrixRoomAccessMechanism = 'wac' | 'acp';

export interface MatrixRoomAccessGrantParams {
  roomId: string;
  storage: string;
  roomContainer: string;
  ownerWebId: string;
  redeemerWebId: string;
  authFetch: typeof fetch;
  timeoutMs?: number;
}

export interface MatrixRoomAccessResult {
  granted: boolean;
  mechanism?: MatrixRoomAccessMechanism;
  controlUri?: string;
  reason?: string;
}

interface Capture {
  readonly url: string;
  etag?: string;
}

interface LoadedControl {
  readonly acp: boolean;
  readonly dataset?: Awaited<ReturnType<typeof getSolidDataset>>;
  readonly etag?: string;
}

function isValidHttpWebId(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function isPodAuthStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function boundedFetch(authFetch: typeof fetch, timeoutMs: number, capture?: Capture): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.toString() : input.url;
    const response = await authFetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (capture && url === capture.url && (init?.method ?? 'GET').toUpperCase() === 'GET'
      && response.ok && capture.etag === undefined) {
      capture.etag = response.headers.get('ETag') ?? undefined;
    }
    return response;
  };
  return wrapped as typeof fetch;
}

function extractAclLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const entry of header.split(/,(?=\s*<)/u)) {
    const match = /^\s*<([^<>]+)>\s*;(.*)$/u.exec(entry);
    if (!match?.[1]) continue;
    const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))(?:\s*;|\s*$)/iu.exec(match[2]);
    const tokens = (rel?.[1] ?? rel?.[2] ?? '').toLowerCase().split(/\s+/u);
    if (tokens.includes('acl')) return match[1];
  }
  return undefined;
}

async function discoverControl(
  container: string,
  authFetch: typeof fetch,
  timeoutMs: number,
): Promise<{ uri: string; exists: boolean } | { error: string }> {
  let head: Response;
  try {
    head = await authFetch(container, {
      method: 'HEAD',
      headers: { Accept: '*/*' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { error: 'container-unreachable' };
  }
  if (head.status !== 200 && head.status !== 404) {
    return { error: 'container-unreachable' };
  }
  const aclHref = extractAclLink(head.headers.get('Link'));
  if (!aclHref) return { error: 'control-undiscoverable' };

  let advertised: URL;
  try {
    advertised = new URL(aclHref, container);
  } catch {
    return { error: 'control-undiscoverable' };
  }
  if (advertised.search || advertised.hash || advertised.username || advertised.password) {
    return { error: 'control-unsafe-uri' };
  }
  const containerUrl = new URL(container);
  if (advertised.origin !== containerUrl.origin || !advertised.pathname.startsWith(containerUrl.pathname)) {
    return { error: 'control-not-own-resource' };
  }

  let current: Response;
  try {
    current = await authFetch(advertised.toString(), {
      headers: { Accept: 'text/turtle' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { error: 'control-undiscoverable' };
  }
  if (current.status !== 404 && !current.ok) {
    return { error: 'control-undiscoverable' };
  }
  return { uri: advertised.toString(), exists: current.ok };
}

function acpControlKey(webId: string): string {
  return `matrixRoom${createHash('sha256').update(webId, 'utf8').digest('hex')}`;
}

function initialAcr(container: string, owner: string, agent: string, key: string): string {
  const iri = (value: string): string => `<${value.replace(/>/gu, '%3E')}>`;
  return [
    '@prefix acp: <http://www.w3.org/ns/solid/acp#>.',
    '@prefix acl: <http://www.w3.org/ns/auth/acl#>.',
    '@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>.',
    '',
    '<#acr> a acp:AccessControlResource;',
    `  acp:resource ${iri(container)};`,
    `  acp:accessControl <#owner>, <#${key}Access>;`,
    `  acp:memberAccessControl <#owner>, <#${key}Access>.`,
    '<#owner> a acp:AccessControl; acp:apply <#ownerPolicy>.',
    '<#ownerPolicy> a acp:Policy;',
    '  acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#ownerMatcher>.',
    `<#ownerMatcher> a acp:Matcher; acp:agent ${iri(owner)}.`,
    `<#${key}Access> a acp:AccessControl; acp:apply <#${key}Policy>.`,
    `<#${key}Policy> a acp:Policy;`,
    `  acp:allow acl:Read, acl:Append, acl:Write; acp:anyOf <#${key}Matcher>.`,
    `<#${key}Matcher> a acp:Matcher; acp:agent ${iri(agent)}.`,
    '',
  ].join('\n');
}

async function loadControl(
  uri: string,
  authFetch: typeof fetch,
  timeoutMs: number,
): Promise<LoadedControl | undefined> {
  const capture: Capture = { url: uri };
  const fetching = boundedFetch(authFetch, timeoutMs, capture);
  try {
    const dataset = await getSolidDataset(uri, { fetch: fetching as never });
    const acp = getThingAll(dataset).some((thing) =>
      getUrlAll(thing, RDF_TYPE).includes(ACP_ACCESS_CONTROL_RESOURCE));
    return { acp, dataset, etag: capture.etag };
  } catch {
    return undefined;
  }
}

async function createAcr(input: {
  controlUri: string;
  container: string;
  owner: string;
  agent: string;
  authFetch: typeof fetch;
  timeoutMs: number;
}): Promise<'created' | 'conflict' | 'failed'> {
  const key = acpControlKey(input.agent);
  try {
    const response = await input.authFetch(input.controlUri, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/turtle', 'If-None-Match': '*' },
      body: initialAcr(input.container, input.owner, input.agent, key),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    if (response.ok) return 'created';
    if (response.status === 412) return 'conflict';
    return 'failed';
  } catch {
    return 'failed';
  }
}

async function grantAcp(input: {
  controlUri: string;
  container: string;
  agent: string;
  authFetch: typeof fetch;
  timeoutMs: number;
  loaded: LoadedControl;
}): Promise<MatrixRoomAccessResult> {
  const acr = input.loaded.dataset;
  if (!acr || !input.loaded.acp) {
    return { granted: false, reason: 'control-mechanism-unknown' };
  }
  const root = getThingAll(acr).find((thing) =>
    getUrlAll(thing, RDF_TYPE).includes(ACP_ACCESS_CONTROL_RESOURCE));
  if (!root) {
    return { granted: false, reason: 'control-mechanism-unknown' };
  }
  // Never mutate an inherited/parent ACR: it must target this exact room container.
  if (!getUrlAll(root, ACP_RESOURCE).includes(input.container)) {
    return { granted: false, reason: 'control-not-own-resource' };
  }

  const key = acpControlKey(input.agent);
  const controlUrl = `${input.controlUri}#${key}Access`;
  const policyUrl = `${input.controlUri}#${key}Policy`;
  const matcherUrl = `${input.controlUri}#${key}Matcher`;

  // Idempotent: skip write when both resource and member links already reference this agent.
  const hasAccessControl = getUrlAll(root, ACP_ACCESS_CONTROL_LINK).includes(controlUrl);
  const hasMemberControl = getUrlAll(root, ACP_MEMBER_ACCESS_CONTROL).includes(controlUrl);
  if (hasAccessControl && hasMemberControl) {
    return { granted: true, mechanism: 'acp', controlUri: input.controlUri };
  }

  let updated = hasAccessControl ? root : addUrl(root, ACP_ACCESS_CONTROL_LINK, controlUrl);
  updated = hasMemberControl ? updated : addUrl(updated, ACP_MEMBER_ACCESS_CONTROL, controlUrl);
  let next = setThing(acr, updated);
  next = setThing(next, buildThing(createThing({ url: controlUrl }))
    .addUrl(RDF_TYPE, ACP_ACCESS_CONTROL)
    .addUrl(ACP_APPLY, policyUrl)
    .build());
  next = setThing(next, buildThing(createThing({ url: policyUrl }))
    .addUrl(RDF_TYPE, ACP_POLICY)
    .addUrl(ACP_ALLOW, `${ACL}Read`)
    .addUrl(ACP_ALLOW, `${ACL}Append`)
    .addUrl(ACP_ALLOW, `${ACL}Write`)
    .addUrl(ACP_ANY_OF, matcherUrl)
    .build());
  next = setThing(next, buildThing(createThing({ url: matcherUrl }))
    .addUrl(RDF_TYPE, ACP_MATCHER)
    .addUrl(ACP_AGENT, input.agent)
    .build());

  if (input.loaded.etag) {
    let turtle: string;
    try {
      turtle = await solidDatasetAsTurtle(next);
    } catch (error) {
      logger.warn(`ACP serialization failed for ${input.controlUri}: ${error instanceof Error ? error.name : typeof error}`);
      return { granted: false, reason: 'grant-failed' };
    }
    try {
      const put = await input.authFetch(input.controlUri, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/turtle', 'If-Match': input.loaded.etag },
        body: turtle,
        signal: AbortSignal.timeout(input.timeoutMs),
      });
      if (put.ok) {
        return { granted: true, mechanism: 'acp', controlUri: input.controlUri };
      }
      return { granted: false, reason: put.status === 412 ? 'control-concurrent-modification' : 'grant-failed' };
    } catch (error) {
      logger.warn(`ACP conditional PUT failed for ${input.controlUri}: ${error instanceof Error ? error.name : typeof error}`);
      return { granted: false, reason: 'grant-failed' };
    }
  }

  try {
    await saveSolidDatasetAt(input.controlUri, next, {
      fetch: boundedFetch(input.authFetch, input.timeoutMs) as never,
    });
    return { granted: true, mechanism: 'acp', controlUri: input.controlUri };
  } catch (error) {
    logger.warn(`ACP saveSolidDatasetAt failed for ${input.controlUri}: ${error instanceof Error ? error.name : typeof error}`);
    return { granted: false, reason: 'grant-failed' };
  }
}

async function grantWac(input: {
  container: string;
  controlUri: string;
  agent: string;
  authFetch: typeof fetch;
  timeoutMs: number;
}): Promise<MatrixRoomAccessResult> {
  const fetching = boundedFetch(input.authFetch, input.timeoutMs);
  let resource;
  try {
    resource = await getSolidDatasetWithAcl(input.container, { fetch: fetching as never });
  } catch {
    return { granted: false, reason: 'control-undiscoverable' };
  }

  let acl: Awaited<ReturnType<typeof createAclFromFallbackAcl>>;
  if (hasResourceAcl(resource)) {
    acl = getResourceAcl(resource) as Awaited<ReturnType<typeof createAclFromFallbackAcl>>;
  } else if (hasFallbackAcl(resource)) {
    acl = createAclFromFallbackAcl(resource as Parameters<typeof createAclFromFallbackAcl>[0]);
  } else {
    return { granted: false, reason: 'control-undiscoverable' };
  }

  // Room-scoped Read/Append/Write on the container and its descendants; Control is never granted.
  const access = { read: true, append: true, write: true, control: false } as const;
  acl = setAgentResourceAccess(acl as never, input.agent, access as never) as typeof acl;
  acl = setAgentDefaultAccess(acl as never, input.agent, access as never) as typeof acl;
  try {
    await saveAclFor(resource as Parameters<typeof saveAclFor>[0], acl as never, {
      fetch: fetching as never,
    });
    return { granted: true, mechanism: 'wac', controlUri: input.controlUri };
  } catch (error) {
    logger.warn(`WAC saveAclFor failed for ${input.controlUri}: ${error instanceof Error ? error.name : typeof error}`);
    return { granted: false, reason: 'grant-failed' };
  }
}

/**
 * Grant a single authenticated member WebID Read/Append/Write access strictly
 * on a canonical Matrix room container and its descendants (WAC or ACP/ACR).
 *
 * Never grants `PublicAgent`, never grants `acl:Control`, never widens to the
 * Pod root, and fails closed when discovery or authorization fails.
 */
export async function grantMatrixRoomContainerAccess(
  params: MatrixRoomAccessGrantParams,
): Promise<MatrixRoomAccessResult> {
  const storage = canonicalStorageRoot(params.storage);
  if (!storage) return { granted: false, reason: 'room-container-invalid' };

  let expectedContainer: string;
  try {
    expectedContainer = deriveRoomStorageBinding(storage, params.roomId).roomContainer;
  } catch {
    return { granted: false, reason: 'room-container-invalid' };
  }
  if (params.roomContainer !== expectedContainer || expectedContainer === storage) {
    return { granted: false, reason: 'room-container-invalid' };
  }
  if (!isValidHttpWebId(params.ownerWebId) || !isValidHttpWebId(params.redeemerWebId)) {
    return { granted: false, reason: 'invalid-webid' };
  }
  if (params.redeemerWebId === params.ownerWebId) {
    return { granted: true };
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const control = await discoverControl(expectedContainer, params.authFetch, timeoutMs);
  if ('error' in control) {
    return { granted: false, reason: control.error };
  }

  if (!control.exists) {
    if (control.uri === `${expectedContainer}.acl`) {
      return grantWac({
        container: expectedContainer,
        controlUri: control.uri,
        agent: params.redeemerWebId,
        authFetch: params.authFetch,
        timeoutMs,
      });
    }
    if (control.uri !== `${expectedContainer}.acr`) {
      return { granted: false, reason: 'control-mechanism-unknown' };
    }
    const created = await createAcr({
      controlUri: control.uri,
      container: expectedContainer,
      owner: params.ownerWebId,
      agent: params.redeemerWebId,
      authFetch: params.authFetch,
      timeoutMs,
    });
    if (created === 'created') {
      return { granted: true, mechanism: 'acp', controlUri: control.uri };
    }
    if (created === 'conflict') {
      const latest = await loadControl(control.uri, params.authFetch, timeoutMs);
      if (!latest) return { granted: false, reason: 'control-undiscoverable' };
      return grantAcp({
        controlUri: control.uri,
        container: expectedContainer,
        agent: params.redeemerWebId,
        authFetch: params.authFetch,
        timeoutMs,
        loaded: latest,
      });
    }
    return { granted: false, reason: 'grant-failed' };
  }

  const loaded = await loadControl(control.uri, params.authFetch, timeoutMs);
  if (!loaded) {
    return { granted: false, reason: 'control-undiscoverable' };
  }
  if (!loaded.acp) {
    return grantWac({
      container: expectedContainer,
      controlUri: control.uri,
      agent: params.redeemerWebId,
      authFetch: params.authFetch,
      timeoutMs,
    });
  }
  return grantAcp({
    controlUri: control.uri,
    container: expectedContainer,
    agent: params.redeemerWebId,
    authFetch: params.authFetch,
    timeoutMs,
    loaded,
  });
}

export interface OwnerRoomMemberAccessGranterOptions {
  podAccess: PodAccessFetchProvider;
  matrixStore: Pick<MatrixStore, 'inviteUser'>;
  serverName?: string;
  grantContainerAccess?: typeof grantMatrixRoomContainerAccess;
}

function serverNameFor(configured: string | undefined, ownerWebId: string): string {
  if (configured) return configured;
  try {
    return new URL(ownerWebId).host || 'localhost';
  } catch {
    return 'localhost';
  }
}

/**
 * Create the owner-authorized `grantRoomMemberAccess` hook wired into
 * `registerMatrixInviteRoutes`.
 *
 * Uses ONLY the room owner's explicit deployment grant (`taskCredential: { ownerGrant: true }`)
 * via `OwnerPodAccess`. If the owner has no usable grant, ACL writing fails, or
 * recording the room invite fails with an auth/missing-grant error, it returns
 * `{ granted: false }` so `MatrixInviteHandler` safely falls back to `pending_acl`.
 */
export function createOwnerRoomMemberAccessGranter(
  options: OwnerRoomMemberAccessGranterOptions,
): (input: RoomMemberAccessGrantInput) => Promise<RoomMemberAccessGrantResult> {
  const grantContainerAccess = options.grantContainerAccess ?? grantMatrixRoomContainerAccess;

  return async (input: RoomMemberAccessGrantInput): Promise<RoomMemberAccessGrantResult> => {
    if (input.redeemerWebId === input.ownerWebId) {
      return { granted: true };
    }

    let ownerFetch: typeof fetch | undefined;
    try {
      ownerFetch = await options.podAccess.getPodFetch(input.ownerWebId, {
        podBaseUrl: input.storage,
        taskCredential: { ownerGrant: true },
      });
    } catch (error) {
      if (error instanceof Error && isPodAccessFailure(error.message)) {
        logger.warn(`Owner grant unavailable for auto_grant invite ${input.inviteId}: ${error.message.split(':')[0]}`);
        return { granted: false };
      }
      throw error;
    }

    if (!ownerFetch) {
      logger.warn(`No owner grant on file for auto_grant invite ${input.inviteId}; falling back to pending_acl`);
      return { granted: false };
    }

    // Write the room invite event and directory reference BEFORE granting container ACL.
    // `inviteUser` runs under the owner's own deployment grant, so the invitee does not
    // need container access yet. If `inviteUser` fails, no ACL is ever granted; if the
    // subsequent ACL grant fails, the invite safely remains in `pending_acl` state.
    const ownerContext: MatrixStoreContext = {
      webId: input.ownerWebId,
      podUrl: input.storage,
      roomStorage: input.storage,
      roomContainer: input.roomContainer,
      auth: {
        type: 'solid',
        webId: input.ownerWebId,
        viaGatewayApiKey: true,
        internalInvocation: true,
        taskCredential: { ownerGrant: true },
      },
    };
    const redeemerMxid = matrixUserIdForWebId(input.redeemerWebId, serverNameFor(options.serverName, input.ownerWebId));
    try {
      await options.matrixStore.inviteUser(input.roomId, redeemerMxid, ownerContext, input.redeemerWebId);
    } catch (error) {
      if (
        (error instanceof MatrixError && isPodAuthStatus(error.status))
        || (error instanceof Error && isPodAccessFailure(error.message))
      ) {
        logger.warn(`Matrix room invite write denied for auto_grant invite ${input.inviteId}; falling back to pending_acl`);
        return { granted: false };
      }
      throw error;
    }

    const aclResult = await grantContainerAccess({
      roomId: input.roomId,
      storage: input.storage,
      roomContainer: input.roomContainer,
      ownerWebId: input.ownerWebId,
      redeemerWebId: input.redeemerWebId,
      authFetch: ownerFetch,
    });
    if (!aclResult.granted) {
      logger.warn(`Room container ACL grant declined for invite ${input.inviteId} (${aclResult.reason ?? 'unknown'}); falling back to pending_acl`);
      return { granted: false };
    }

    return { granted: true };
  };
}

import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import { isRunResourceId } from './store';

export interface RunProjectionScope {
  webId: string;
  podIri: string;
  deviceId: string;
}

export function runExecutionScopeKey(scope: RunProjectionScope): string {
  const webId = new URL(scope.webId);
  if (!['http:', 'https:'].includes(webId.protocol) || webId.username || webId.password ||
      scope.webId !== scope.webId.trim() || !scope.deviceId || scope.deviceId !== scope.deviceId.trim()) {
    throw new Error('Run execution requires a verified user, Pod and execution device');
  }
  return JSON.stringify([scope.webId, normalizeVerifiedPodRoot(scope.podIri), scope.deviceId]);
}

export function assertCanonicalRunId(runId: string): void {
  if (!isRunResourceId(runId)) throw new Error('Invalid Run projection resource id');
  const reference = new URL(runId, 'https://pod.invalid/.data/');
  const [resourcePath, fragment] = runId.split('#');
  if (reference.search || /%2f|%5c/iu.test(reference.pathname) ||
      reference.pathname !== `/.data/${resourcePath}` || reference.hash !== `#${fragment}`) {
    throw new Error('Run projection requires a canonical Pod resource id');
  }
}

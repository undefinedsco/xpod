// Compatibility bridge; canonical runtime implementation belongs to xpod-client.
export { resolveResourceTarget, responseHeaders, responseData, ensureOk, contentTypeForPath, readBodyFile, fetchResource, parseContainedResources, relativeToPodRoot, watchPodResource } from '@undefineds.co/xpod-client';
export type { ResourceTarget, ResourceResponseData, PodWatchChangeEvent, PodWatchSource, WatchPodResourceOptions } from '@undefineds.co/xpod-client';

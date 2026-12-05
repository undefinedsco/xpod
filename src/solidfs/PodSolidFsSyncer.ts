import { PodSolidFsSyncer as Client } from '@undefineds.co/xpod-afs/workcopy/PodSolidFsSyncer';
import { isLineAddressableRdfPath } from '../storage/rdf/RdfContentTypes';
import { contentTypeForPath } from './SolidFsPathUtils';
import { createServerSolidFsPodRequest, type PodSolidFsHttpClientOptions } from './PodSolidFsHttpClient';
export type PodSolidFsSyncerOptions = PodSolidFsHttpClientOptions;

export class PodSolidFsSyncer extends Client {
  public constructor(options: PodSolidFsSyncerOptions = {}) {
    super({ request: createServerSolidFsPodRequest(options) });
  }

  public shouldTrackPath(relativePath: string): boolean {
    const contentType = contentTypeForPath(relativePath);
    return isLineAddressableRdfPath(relativePath) || contentType === 'text/plain' || contentType === 'text/markdown';
  }
}

export { resolvePodResourceUrl } from '@undefineds.co/xpod-afs/workcopy/PodSolidFsSyncer';

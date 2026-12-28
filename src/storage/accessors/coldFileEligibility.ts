import { isRdfDocumentPath, normalizeContentType } from '../rdf/RdfContentTypes';

/**
 * The initial cold tier accepts recognized binary files only. Require both
 * the path and the media type so a binary Content-Type on a source or
 * line-access file cannot move its authority away from the local filesystem.
 */
const binaryMediaTypes = new Map<string, readonly string[]>([
  ['jpg', ['image/jpeg']],
  ['jpeg', ['image/jpeg']],
  ['png', ['image/png']],
  ['gif', ['image/gif']],
  ['webp', ['image/webp']],
  ['mp4', ['video/mp4']],
  ['webm', ['video/webm']],
  ['mp3', ['audio/mpeg']],
  ['pdf', ['application/pdf']],
  ['zip', ['application/zip', 'application/x-zip-compressed']],
  ['gz', ['application/gzip', 'application/x-gzip']],
  ['7z', ['application/x-7z-compressed']],
]);

export function isColdFileEligible(resourceUrl: string, contentType: string | undefined): boolean {
  let pathname: string;
  try {
    const url = new URL(resourceUrl);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  if (pathname.endsWith('/') || isRdfDocumentPath(pathname)) return false;
  const extension = /\.([a-z0-9]+)$/iu.exec(pathname)?.[1].toLowerCase();
  const mediaType = normalizeContentType(contentType);
  return Boolean(extension && mediaType && binaryMediaTypes.get(extension)?.includes(mediaType));
}

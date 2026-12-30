import { S3ColdFileObjects, type ColdFileObjects } from './ColdFileObjects';
import { Client, BucketItemStat } from 'minio';
import { getLoggerFor } from 'global-logger-factory';
import type { DataAccessor } from '@solid/community-server';
import type { Readable } from 'node:stream';
import { DataFactory } from 'n3';
import {
  RepresentationMetadata,
  
  NotFoundHttpError,
  guardStream,
  isContainerIdentifier,
  isContainerPath,
  joinFilePath,
  UnsupportedMediaTypeHttpError,
  CONTENT_TYPE_TERM,
  DC,
  IANA,
  LDP,
  POSIX,
  RDF,
  SOLID_META,
  XSD,
  parseQuads,
  serializeQuads,
  addResourceMetadata,
  updateModifiedDate,
  toLiteral,
  toNamedTerm,
} from '@solid/community-server';
import type { Guarded } from '@solid/community-server';
import type { FileIdentifierMapper, ResourceLink } from '@solid/community-server';
import type { 
  ResourceIdentifier,
  Representation,
  MetadataRecord
} from '@solid/community-server';

/** Bodies up to this size are buffered so a write can be repeated after a dropped connection. */
const RETRYABLE_BODY_BYTES = 16 * 1024 * 1024;
const WRITE_ATTEMPTS = 3;
const NETWORK_ERROR_CODES = new Set([ 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN' ]);

/** A connection-level failure (including Node's multi-address AggregateError), not an S3 answer. */
function isTransientNetworkError(error: unknown): boolean {
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(isTransientNetworkError);
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
}

export class MinioDataAccessor implements DataAccessor {
  protected readonly logger = getLoggerFor(this);
  protected readonly resourceMapper: FileIdentifierMapper;
  private readonly client: Client;
  private readonly bucketName: string;

  public constructor(
    resourceMapper: FileIdentifierMapper,
    accessKey: string,
    secretKey: string,
    endpoint: string,
    bucketName: string,
  ) {
    this.resourceMapper = resourceMapper;

    // Parse endpoint - supports both URL format (http://host:port) and simple format (host:port)
    let endPoint: string;
    let port: number | undefined;
    let useSSL = false;

    if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
      const url = new URL(endpoint);
      endPoint = url.hostname;
      port = url.port ? parseInt(url.port, 10) : undefined;
      useSSL = url.protocol === 'https:';
    } else {
      const parts = endpoint.split(':');
      endPoint = parts[0];
      port = parts[1] ? parseInt(parts[1], 10) : undefined;
    }

    this.client = new Client({
      accessKey,
      secretKey,
      endPoint,
      port,
      useSSL,
    });
    this.bucketName = bucketName;
    this.logger.info(`MinioDataAccessor initialized with endpoint: ${endPoint}:${port} (SSL: ${useSSL})`)
  }

  public coldFileObjects(): ColdFileObjects {
    return new S3ColdFileObjects(this.client, this.bucketName);
  }

  private objectName(url: URL): string {
    return url.pathname.replace(/^\/+/u, '');
  }

  private containerObjectName(url: URL): string {
    return `${this.objectName(url).replace(/\/+$/u, '')}/.container`;
  }

  /**
   * Should throw a NotImplementedHttpError if the DataAccessor does not support storing the given Representation.
   *
   * @param representation - Incoming Representation.
   *
   * @throws BadRequestHttpError
   * If it does not support the incoming data.
   */
  public async canHandle(representation: Representation): Promise<void> {
    if (!representation.binary) {
      throw new UnsupportedMediaTypeHttpError('Only binary data is supported.');
    }
  }

  /**
   * Returns a data stream stored for the given identifier.
   * It can be assumed that the incoming identifier will always correspond to a document.
   *
   * @param identifier - Identifier for which the data is requested.
   */
  public async getData(identifier: ResourceIdentifier): Promise<Guarded<Readable>> {
    const started = Date.now();
    const url = new URL(identifier.path)
    const stream = await this.client.getObject(this.bucketName, this.objectName(url));
    this.logDuration('getData', identifier.path, started);
    return guardStream(stream);
  }

  /**
   * Generate a presigned GET URL for the given resource.
   * @param identifier - Resource identifier.
   * @param expires - URL expiry in seconds (default 3600).
   */
  public async getPresignedUrl(identifier: ResourceIdentifier, expires = 3600): Promise<string> {
    const url = new URL(identifier.path);
    const objectKey = this.objectName(url);
    return this.client.presignedGetObject(this.bucketName, objectKey, expires);
  }

  /**
   * Returns the metadata corresponding to the identifier.
   * If possible, it is suggested to add a `posix:size` triple to the metadata indicating the binary size.
   * This is necessary for range requests.
   *
   * @param identifier - Identifier for which the metadata is requested.
   */
  public async getMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata> {
    const started = Date.now();
    const url = new URL(identifier.path)
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);
    const isDirectory = identifier.path.endsWith('/');
    const objectName = isDirectory ? this.containerObjectName(url) : this.objectName(url);
    let stats: BucketItemStat;
    try {
      stats = await this.client.statObject(this.bucketName, objectName);
    } catch (error) {
      throw new NotFoundHttpError();
    }
    if (!isContainerIdentifier(identifier) && !isDirectory) {
      const metadata = await this.getFileMetadata(link, stats);
      this.logDuration('getMetadata', identifier.path, started);
      return metadata;
    }
    if (isContainerIdentifier(identifier) && isDirectory) {
      const metadata = await this.getDirectoryMetadata(link, stats);
      this.logDuration('getMetadata', identifier.path, started);
      return metadata;
    }
    throw new NotFoundHttpError();
  }

  /**
   * Returns metadata for all resources in the requested container.
   * This should not be all metadata of those resources (but it can be),
   * but instead the main metadata you want to show in situations
   * where all these resources are presented simultaneously.
   * Generally this would be metadata that is present for all of these resources,
   * such as resource type or last modified date.
   *
   * It can be safely assumed that the incoming identifier will always correspond to a container.
   *
   * @param identifier - Identifier of the parent container.
   */
  public async* getChildren(identifier: ResourceIdentifier): AsyncIterableIterator<RepresentationMetadata> {
    const url = new URL(identifier.path)
    const objects = this.client.listObjectsV2(this.bucketName, this.objectName(url));
    for await (const object of objects) {
      const metadata = await this.getMetadata(object);
      yield metadata;
    }
  }

  /**
   * Writes data and metadata for a document.
   * If any data and/or metadata exist for the given identifier, it should be overwritten.
   *
   * @param identifier - Identifier of the resource.
   * @param data - Data to store.
   * @param metadata - Metadata to store.
   */
  public async writeDocument(identifier: ResourceIdentifier, data: Guarded<Readable>, metadata: RepresentationMetadata): Promise<void> {
    const started = Date.now();
    const url = new URL(identifier.path);
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);
    const itemMetadata = this.encodeMetadata(link, metadata);
    try {
      // A stream is consumed by the first attempt; a small declared body is buffered so the
      // idempotent same-key PUT can be repeated if the connection to the object store drops.
      const length = metadata.contentLength;
      const body = length !== undefined && length <= RETRYABLE_BODY_BYTES ? await this.readBody(data) : data;
      await this.putObject(this.objectName(url), body, length, itemMetadata || undefined, identifier.path);
      this.logDuration('writeDocument', identifier.path, started);
    } catch (error) {
      this.logger.error(`Error writing document: ${identifier.path} ${error}`)
      throw error;
    }
  }

  /**
   * Writes metadata for a container.
   * If the container does not exist yet it should be created,
   * if it does its metadata should be overwritten, except for the containment triples.
   *
   * @param identifier - Identifier of the container.
   * @param metadata - Metadata to store.
   */
  public async writeContainer(identifier: ResourceIdentifier, metadata: RepresentationMetadata): Promise<void> {
    const started = Date.now();
    const url = new URL(identifier.path)
    const link = await this.resourceMapper.mapUrlToFilePath(identifier, false);
    await this.putObject(
      this.containerObjectName(url),
      Buffer.from(''),
      metadata.contentLength,
      this.encodeMetadata(link, metadata) || undefined,
      identifier.path,
    );
    this.logDuration('writeContainer', identifier.path, started);
  }

  /** PUT an object, repeating a buffered body after a transient connection failure. */
  private async putObject(
    objectName: string,
    body: Buffer | Readable,
    size: number | undefined,
    itemMetadata: object | undefined,
    path: string,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.client.putObject(this.bucketName, objectName, body, size, itemMetadata);
        return;
      } catch (error) {
        if (!Buffer.isBuffer(body) || attempt >= WRITE_ATTEMPTS || !isTransientNetworkError(error)) {
          throw error;
        }
        this.logger.warn(`Retrying object write after a connection failure (attempt ${attempt}): ${path}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
  }

  private async readBody(data: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of data) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Writes metadata for a resource.
   * It can safely be assumed that the subject resource already exists.
   *
   * @param identifier - Identifier of the subject resource.
   * @param metadata - Metadata to store.
   */
  public async writeMetadata(identifier: ResourceIdentifier, metadata: RepresentationMetadata): Promise<void> {
    throw new Error('Minio does not support writing metadata for a resource.');
  }

  /**
   * Deletes the resource and its corresponding metadata.
   *
   * Solid, §5.4: "When a contained resource is deleted, the server MUST also remove the corresponding containment
   * triple, which has the effect of removing the deleted resource from the containing container."
   * https://solid.github.io/specification/protocol#deleting-resources
   *
   * @param identifier - Resource to delete.
   */
  public async deleteResource(identifier: ResourceIdentifier): Promise<void> {
    const link = new URL(identifier.path);
    const key = isContainerIdentifier(identifier) ? this.containerObjectName(link) : this.objectName(link);
    await this.client.removeObject(this.bucketName, key);
  }

  /**
   * Reads and generates all metadata relevant for the given file,
   * ingesting it into a RepresentationMetadata object.
   *
   * @param link - Path related metadata.
   * @param stats - Stats object of the corresponding file.
   */
  private async getFileMetadata(link: ResourceLink, stats: BucketItemStat): Promise<RepresentationMetadata> {
    const metadata = await this.getBaseMetadata(link, stats, false);
      // If the resource is using an unsupported contentType, the original contentType was written to the metadata file.
      // As a result, we should only set the contentType derived from the file path,
      // when no previous metadata entry for contentType is present.
    if (typeof metadata.contentType === 'undefined') {
      metadata.set(CONTENT_TYPE_TERM, link.contentType);
    }
    return metadata;
  }

  /**
   * Reads and generates all metadata relevant for the given directory,
   * ingesting it into a RepresentationMetadata object.
   *
   * @param link - Path related metadata.
   * @param stats - Stats object of the corresponding directory.
   */
  private async getDirectoryMetadata(link: ResourceLink, stats: BucketItemStat): Promise<RepresentationMetadata> {
    return this.getBaseMetadata(link, stats, true);
  }
  
  /**
   * Generates metadata relevant for any resources stored by this accessor.
   *
   * @param link - Path related metadata.
   * @param stats - Stats objects of the corresponding directory.
   * @param isContainer - If the path points to a container (directory) or not.
   */
  private async getBaseMetadata(link: ResourceLink, stats: BucketItemStat, isContainer: boolean): Promise<RepresentationMetadata> {
    const metadata = this.decodeMetadata(link, stats.metaData);
    addResourceMetadata(metadata, isContainer);
    this.addPosixMetadata(metadata, stats, isContainer);
    return metadata;
  }
  
  /**
   * Helper function to add file system related metadata.
   *
   * @param metadata - metadata object to add to
   * @param stats - Stats of the file/directory corresponding to the resource.
   */
  private addPosixMetadata(metadata: RepresentationMetadata, stats: BucketItemStat, isDirectory: boolean): void {
    updateModifiedDate(metadata, stats.lastModified);
    metadata.add(
      POSIX.terms.mtime,
      toLiteral(Math.floor(stats.lastModified.getTime() / 1000), XSD.terms.integer),
      SOLID_META.terms.ResponseMetadata,
    );
    if (!isDirectory) {
      metadata.add(
        POSIX.terms.size,
        toLiteral(stats.size, XSD.terms.integer),
        SOLID_META.terms.ResponseMetadata,
      );
    }
  }

  /**
   * encode the metadata of the resource to string.
   *
   * @param link - Path related metadata of the resource.
   * @param metadata - Metadata to write.
   *
   * @returns string of metadata.
   */
  protected encodeMetadata(link: ResourceLink, metadata: RepresentationMetadata): object | null {
    // These are stored by file system conventions
    metadata.remove(RDF.terms.type, LDP.terms.Resource);
    metadata.remove(RDF.terms.type, LDP.terms.Container);
    metadata.remove(RDF.terms.type, LDP.terms.BasicContainer);
    metadata.removeAll(DC.terms.modified);
    // When writing metadata for a document, only remove the content-type when dealing with a supported media type.
    // A media type is supported if the FileIdentifierMapper can correctly store it.
    // This allows restoring the appropriate content-type on data read (see getFileMetadata).
    if (isContainerPath(link.filePath) || typeof metadata.contentType !== 'undefined') {
      metadata.removeAll(CONTENT_TYPE_TERM);
    }
    const contentTypeObject = metadata.contentTypeObject
    if (contentTypeObject === undefined
      || Object.keys(contentTypeObject.parameters).length === 0) {
      return null;
    }
    // Write metadata to file if there are quads remaining
    return contentTypeObject.parameters;
  }

  protected decodeMetadata(link: ResourceLink, metadata: MetadataRecord): RepresentationMetadata {
    return new RepresentationMetadata(link.identifier, metadata);
  }

  private logDuration(
    operation: string,
    identifierPath: string,
    started: number,
    slowThresholdMs = 100,
    warnThresholdMs = 1000,
  ): void {
    const elapsedMs = Date.now() - started;
    if (elapsedMs < slowThresholdMs) {
      return;
    }

    const message = `[timing] MinioDataAccessor.${operation} path=${identifierPath} took=${elapsedMs}ms`;
    if (elapsedMs >= warnThresholdMs) {
      this.logger.warn(message);
      return;
    }

    this.logger.info(message);
  }
}

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ColdDiskMountUnavailableError } from './ColdDiskMount';
import { DriveUnavailable, GoogleDriveObjects, googleDriveToken } from './GoogleDriveObjects';
import { ColdDiskObjects } from './ColdDiskObjects';
import type { ColdFileObjects } from './ColdFileObjects';
import { isColdFileEligible } from './coldFileEligibility';
import type { HierarchyLockingResourceStore } from '../HierarchyLockingResourceStore';
import { getLoggerFor } from 'global-logger-factory';
import arrayifyStream from 'arrayify-stream';
import { DataFactory, Parser, Writer, termToId } from 'n3';
import jsonld from 'jsonld';
import { rdfParser } from 'rdf-parse';
import type { Quad, Term } from '@rdfjs/types';
import {
  isContainerIdentifier,
  RepresentationMetadata,
  INTERNAL_QUADS,
  FoundHttpError,
  HttpError,
  ConflictHttpError,
  PreconditionFailedHttpError,
  HH,
  DC,
  NotFoundHttpError,
  POSIX,
  SOLID_META,
  XSD,
  toLiteral,
  guardStream,
  addResourceMetadata,
  updateModifiedDate,
} from '@solid/community-server';
import type {
  Representation,
  ResourceIdentifier,
  Guarded,
  DataAccessor,
  FileIdentifierMapper,
} from '@solid/community-server';
import { UnsupportedSparqlQueryError } from '../rdf/RdfSparqlBoundary';
import {
  isLineAddressableRdfPath,
  isRdfDocumentContentType,
  isRdfDocumentPath,
  normalizeContentType,
  rdfContentTypeForPath,
} from '../rdf/RdfContentTypes';
import { createRdfEntityTextChunks } from '../rdf/RdfTextProjection';
import { serializeRdfXml } from '../rdf/RdfXmlSerializer';
import { rdfAccessGraphAllowed, type RdfAccessScope } from '../rdf/RdfAccessScope';
import type {
  RdfPreparedUpdateDelta,
  RdfSourceInput,
  RdfTextChunkInput,
  RdfTextSourceInput,
  RdfTermRewriteInput,
  RdfTermRewriteResult,
  RdfVectorChunkInput,
  RdfVectorSourceInput,
} from '../rdf/types';
import { metadataRequestContext } from '../MetadataRequestContext';
import { isDirectDataRead } from '../ResourceReadContext';
import { getStorageVersion, storageVersionReadContext } from '../StorageVersion';
import { ResourceWriteLock } from '../ResourceWriteLock';
import { BoundedReadCache, estimateQuadBytes, type ReadCacheOptions, type ReadCacheStats } from './ReadCache';
import type { SparqlVoidOptions } from '../sparql/SubgraphQueryEngine';
import type { SolidFsChange, SolidFsManifest } from '../../solidfs/types';
import type { RdfSearchReconciliationIntentSink } from '../../search/RdfSearchIntentSink';

export interface LocalRdfDocument {
  data: Guarded<Readable>;
  metadata: RepresentationMetadata;
}

export interface LocalRdfReadableAccessor {
  getLocalRdfDocument(identifier: ResourceIdentifier): Promise<LocalRdfDocument>;
}

export interface LocalRdfIndexAccessor {
  syncLocalRdfDocument(
    identifier: ResourceIdentifier,
    data?: Guarded<Readable>,
    contentType?: string,
    options?: LocalRdfSyncOptions,
  ): Promise<void>;
  deleteLocalRdfIndex(identifier: ResourceIdentifier): Promise<void>;
  moveLocalRdfIndex?(
    previousIdentifier: ResourceIdentifier,
    nextIdentifier: ResourceIdentifier,
    options?: LocalRdfMoveOptions,
  ): Promise<number>;
  rewriteTerms?(input: RdfTermRewriteInput): Promise<RdfTermRewriteResult> | RdfTermRewriteResult;
}

export interface LocalRdfSyncOptions {
  source?: string;
  workspace?: string;
  localPath?: string;
  sourceVersion?: string;
  /** Physical input path, used to avoid copying an authority file onto itself. */
  sourcePath?: string;
}

export interface LocalRdfMoveOptions extends LocalRdfSyncOptions {
  previousSource?: string;
}

export interface SourceScopedStructuredRdfAccessor {
  writeRdfSourceDocument(
    identifier: ResourceIdentifier,
    quads: Quad[],
    metadata: RepresentationMetadata,
    source: RdfSourceInput,
  ): Promise<void>;
  deleteRdfSourceDocument(identifier: ResourceIdentifier): Promise<void>;
  moveRdfSourceDocument?(oldSource: string, next: RdfSourceInput): Promise<number>;
  indexTextSource?(source: RdfTextSourceInput, text: string, chunks?: RdfTextChunkInput[]): Promise<void>;
  moveTextSource?(oldSource: string, next: RdfTextSourceInput): Promise<number>;
  deleteTextSource?(source: string): Promise<number>;
  indexVectorSource?(source: RdfVectorSourceInput, chunks: RdfVectorChunkInput[]): Promise<void>;
  moveVectorSource?(oldSource: string, next: RdfVectorSourceInput): Promise<number>;
  deleteVectorSource?(source: string): Promise<number>;
}

export type { LocalRdfAuthorityJournalOperation, LocalRdfAuthorityJournal } from '../../solidfs/types';
import type { LocalRdfAuthorityJournalOperation, LocalRdfAuthorityJournal } from '../../solidfs/types';

interface LocalRdfAuthorityPatch {
  identifier: ResourceIdentifier;
  previousQuads: Quad[];
  previousExists: boolean;
  nextQuads: Quad[];
}

interface LocalRdfAuthorityJournalPatch {
  patch: LocalRdfAuthorityPatch;
  operation: LocalRdfAuthorityJournalOperation;
}

interface LocalRdfAuthorityJournalPatchDraft {
  change: SolidFsChange;
  workspace: SolidFsManifest;
  txId?: string;
}

const localBody = DataFactory.namedNode('urn:undefineds:xpod:storage:local-body');
const coldBodyVersion = DataFactory.namedNode('urn:undefineds:xpod:storage:cold-body-version');

/**
 * MixDataAccessor - Routes data to appropriate storage based on content type
 * 
 * - RDF data (internal/quads) -> structuredDataAccessor (Solid RDF engine by default)
 * - RDF file mirrors (.ttl/.jsonld) -> rdfFileDataAccessor (local FileSystem)
 * - Other data (binary, text, etc.) -> unstructuredDataAccessor (FileSystem, Minio, etc.)
 * 
 * This uses composition instead of inheritance, allowing any DataAccessor
 * to be used as the RDF storage backend.
 */
export class MixDataAccessor implements DataAccessor, LocalRdfIndexAccessor {
  protected readonly logger = getLoggerFor(this);
  
  private readonly structuredDataAccessor: DataAccessor;
  private readonly unstructuredDataAccessor: DataAccessor;
  private readonly rdfFileDataAccessor: DataAccessor;
  private readonly rdfFileMapper?: FileIdentifierMapper;
  private readonly localRdfAuthorityJournal?: LocalRdfAuthorityJournal;
  private readonly presignedRedirectEnabled: boolean;
  private readonly mirrorContainersToUnstructured: boolean;
  private readonly textSearchIndexingEnabled: boolean;
  private readonly coldFiles?: ColdFileObjects;
  private readonly coldBackend: 'disk' | 's3' | 'gdrive';
  private readonly rdfSearchIntentSink?: RdfSearchReconciliationIntentSink;
  private readonly localRdfMirrorCreations = new Map<string, Promise<void>>();
  private readonly writeLock = new ResourceWriteLock();
  private readCache?: BoundedReadCache;

  constructor(
    structuredDataAccessor: DataAccessor,
    unstructuredDataAccessor: DataAccessor,
    presignedRedirectEnabled = false,
    mirrorContainersToUnstructured = true,
    rdfFileDataAccessor: DataAccessor = unstructuredDataAccessor,
    textSearchIndexingEnabled = false,
    rdfFileMapper?: FileIdentifierMapper,
    localRdfAuthorityJournal?: LocalRdfAuthorityJournal,
    rdfSearchIntentSink?: RdfSearchReconciliationIntentSink,
    readCacheEnabled = false,
    coldDiskPath = process.env.XPOD_COLD_DISK_MOUNT,
  ) {
    const objectSource = unstructuredDataAccessor as DataAccessor & { coldFileObjects?: () => ColdFileObjects };
    const credentials = process.env.XPOD_GOOGLE_DRIVE_CREDENTIALS;
    if (coldDiskPath && credentials) throw new Error('Configure only one cold storage destination');
    const destinations = [
      { id: 'disk', enabled: coldDiskPath, open: () => new ColdDiskObjects(coldDiskPath!) },
      { id: 'gdrive', enabled: credentials, open: () => new GoogleDriveObjects(googleDriveToken(credentials!)) },
      { id: 's3', enabled: true, open: () => objectSource.coldFileObjects?.() },
    ] as const;
    const destination = destinations.find(entry => entry.enabled)!;
    this.coldBackend = destination.id;
    this.coldFiles = destination.open();
    this.structuredDataAccessor = structuredDataAccessor;
    this.unstructuredDataAccessor = unstructuredDataAccessor;
    this.rdfFileDataAccessor = rdfFileDataAccessor;
    this.rdfFileMapper = rdfFileMapper;
    this.localRdfAuthorityJournal = localRdfAuthorityJournal;
    this.presignedRedirectEnabled = presignedRedirectEnabled;
    this.mirrorContainersToUnstructured = mirrorContainersToUnstructured;
    this.textSearchIndexingEnabled = textSearchIndexingEnabled;
    this.rdfSearchIntentSink = rdfSearchIntentSink;
    this.readCache = readCacheEnabled ? new BoundedReadCache() : undefined;
  }

  public configureReadCache(options: ReadCacheOptions | false): void {
    this.readCache = options === false ? undefined : new BoundedReadCache(options);
  }

  public getReadCacheStats(): ReadCacheStats | undefined {
    return this.readCache?.getStats();
  }

  public invalidateReadCache(identifier: ResourceIdentifier): void {
    this.invalidateMetadataCache(identifier);
  }

  /**
   * This accessor supports all types of data.
   */
  public async canHandle(representation: Representation): Promise<void> {
    return void 0;
  }

  /**
   * Checks if the given representation is unstructured (non-RDF).
   */
  private isUnstructured(metadata: RepresentationMetadata): boolean {
    return metadata.contentType !== INTERNAL_QUADS;
  }

  public async getData(identifier: ResourceIdentifier): Promise<Guarded<Readable>> {
    const metadata = await this.getMetadata(identifier);
    const coldVersion = metadata.get(coldBodyVersion)?.value;
    if (coldVersion) {
      const cold = this.requireColdFiles();
      const version = this.coldObjectVersion(coldVersion);
      if (this.presignedRedirectEnabled && !isDirectDataRead() && cold.getPresignedUrl) {
        throw new FoundHttpError(await cold.getPresignedUrl(identifier.path, version, 60));
      }
      return guardStream(await this.withColdStorageStatus(() => cold.get(identifier.path, version)));
    }
    if (this.isUnstructured(metadata)) {
      if (metadata.get(localBody)) return this.rdfFileDataAccessor.getData(identifier);
      // When presigned redirect is enabled and the unstructured accessor supports it,
      // generate a presigned URL and throw FoundHttpError to trigger a 302 redirect.
      if (this.presignedRedirectEnabled && !isDirectDataRead()) {
        const accessor = this.unstructuredDataAccessor as { getPresignedUrl?: (id: ResourceIdentifier, expires?: number) => Promise<string> };
        if (typeof accessor.getPresignedUrl === 'function') {
          const presignedUrl = await accessor.getPresignedUrl(identifier);
          this.logger.debug(`Presigned redirect: ${identifier.path}`);
          throw new FoundHttpError(presignedUrl);
        }
      }
      return await this.unstructuredDataAccessor.getData(identifier);
    }
    if (this.readCache) {
      const cachedQuads = this.readCache.getQuads(identifier.path);
      if (cachedQuads) {
        return guardStream(Readable.from(cachedQuads));
      }
      const epoch = this.readCache.captureEpoch(identifier.path);
      const stream = await this.structuredDataAccessor.getData(identifier);
      return await this.readAndCacheQuads(identifier.path, stream, this.readCache, epoch);
    }
    return await this.structuredDataAccessor.getData(identifier);
  }

  /**
   * Read the local RDF file mirror used by SolidFS/local-first HTTP reads.
   *
   * `getData()` intentionally keeps returning the structured quad stream for
   * CSS internals. This method is the explicit file-content path for callers
   * that need a real Turtle/JSON-LD byte stream.
   */
  public async getLocalRdfDocument(identifier: ResourceIdentifier): Promise<LocalRdfDocument> {
    if (isContainerIdentifier(identifier)) {
      throw new NotFoundHttpError();
    }

    if (this.isByLineRdfIdentifier(identifier)) {
      let sourceMetadata = new RepresentationMetadata(identifier);
      if (storageVersionReadContext.getStore()) {
        try {
          sourceMetadata = await this.getMetadata(identifier);
        } catch (error) {
          if (!NotFoundHttpError.isInstance(error)) throw error;
          // A file awaiting indexing remains readable, but cannot supply a storage revision.
        }
      }
      const document = await this.openLocalRdfFile(identifier, sourceMetadata);
      if (document) {
        return document;
      }
    }

    const metadata = await this.getMetadata(identifier);
    if (!this.isLocalMirroredRdf(identifier, metadata)) {
      throw new NotFoundHttpError();
    }

    const document = await this.openLocalRdfFile(identifier, metadata);
    if (document) {
      return document;
    }

    await this.createLocalRdfMirror(identifier);

    return {
      data: await this.rdfFileDataAccessor.getData(identifier),
      metadata: await this.getLocalRdfMetadata(identifier, metadata),
    };
  }

  public async getMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata> {
    const cache = metadataRequestContext.getStore()?.metadataCache;
    const cacheKey = identifier.path;
    const cached = cache?.get(cacheKey);
    if (cached) {
      if (cached.kind === 'miss') {
        throw new NotFoundHttpError();
      }
      return new RepresentationMetadata(cached.metadata);
    }

    if (this.readCache) {
      const sharedCached = this.readCache.getMetadata(cacheKey);
      if (sharedCached && (!storageVersionReadContext.getStore() || getStorageVersion(sharedCached))) {
        cache?.set(cacheKey, { kind: 'hit', metadata: new RepresentationMetadata(sharedCached) });
        return sharedCached;
      }
    }

    const metadataEpoch = this.readCache?.captureEpoch(cacheKey);
    try {
      const metadata = await this.structuredDataAccessor.getMetadata(identifier);

      if (!metadata.contentType) {
        metadata.contentType = INTERNAL_QUADS;
      }

      this.readCache?.setMetadata(cacheKey, metadata, metadataEpoch);
      cache?.set(cacheKey, { kind: 'hit', metadata: new RepresentationMetadata(metadata) });
      return new RepresentationMetadata(metadata);
    } catch (error) {
      if (NotFoundHttpError.isInstance(error)) {
        cache?.set(cacheKey, { kind: 'miss' });
      }
      throw error;
    }
  }

  public async* getChildren(identifier: ResourceIdentifier): AsyncIterableIterator<RepresentationMetadata> {
    // Children metadata is stored in the structured accessor
    yield* this.structuredDataAccessor.getChildren(identifier);
  }

  public async writeContainer(
    identifier: ResourceIdentifier,
    metadata: RepresentationMetadata,
  ): Promise<void> {
    await this.writeLock.withLock(identifier.path, async () => {
      if (this.mirrorContainersToUnstructured && this.isUnstructured(metadata)) {
        await this.unstructuredDataAccessor.writeContainer(identifier, metadata);
      }
      await this.structuredDataAccessor.writeContainer(identifier, metadata);
      this.invalidateMetadataCache(identifier);
    });
  }

  public async writeDocument(
    identifier: ResourceIdentifier,
    data: Guarded<Readable>,
    metadata: RepresentationMetadata,
  ): Promise<void> {
    await this.writeLock.withLock(identifier.path, async () => {
      const hasPlacement = Boolean(metadata.get(coldBodyVersion) || metadata.get(localBody));
      const nextMetadata = hasPlacement ? new RepresentationMetadata(metadata) : metadata;
      if (hasPlacement) {
        nextMetadata.removeAll(coldBodyVersion);
        nextMetadata.removeAll(localBody);
      }
      const previous = await this.readExistingMetadata(identifier);
      const coldVersion = previous?.get(coldBodyVersion)?.value;
      const eligible = this.isUnstructured(nextMetadata) && isColdFileEligible(identifier.path, nextMetadata.contentType);
      if (this.coldFiles && eligible && (!previous || coldVersion)) {
        await this.withColdStorageStatus(() => this.writeColdDocument(identifier, data, nextMetadata, coldVersion));
        return;
      }
      if (coldVersion) {
        throw new ConflictHttpError('Change the storage placement before replacing a cold file with a different resource type');
      }
      if (this.isUnstructured(nextMetadata)) {
        const local = previous?.get(localBody)
          || (!previous && this.coldFiles && this.unstructuredDataAccessor !== this.rdfFileDataAccessor);
        const targetMetadata = local
          ? (nextMetadata === metadata ? new RepresentationMetadata(nextMetadata) : nextMetadata)
          : nextMetadata;
        if (local) targetMetadata.set(localBody, DataFactory.literal('true'));
        await this.writeUnstructuredDocument(
          identifier, data, targetMetadata, local ? this.rdfFileDataAccessor : this.unstructuredDataAccessor,
        );
        this.invalidateMetadataCache(identifier);
        return;
      }
      await this.writeRdfDocument(identifier, data, nextMetadata);
      this.invalidateMetadataCache(identifier);
    });
  }

  public async writeMetadata(identifier: ResourceIdentifier, metadata: RepresentationMetadata): Promise<void> {
    await this.writeLock.withLock(identifier.path, async () => {
      const previous = await this.readExistingMetadata(identifier);
      for (const predicate of [coldBodyVersion, localBody]) {
        metadata.removeAll(predicate);
        const value = previous?.get(predicate);
        if (value?.termType === 'Literal') metadata.set(predicate, value);
      }
      // Metadata always goes to structured storage
      await this.structuredDataAccessor.writeMetadata(identifier, metadata);
      this.invalidateMetadataCache(identifier);
    });
  }

  /** Sweep graph-only provisioning facts after resource/source lifecycle deletion. */
  public async deletePodRdfGraphs(identifier: ResourceIdentifier): Promise<void> {
    const accessor = this.structuredDataAccessor as DataAccessor & {
      deletePodRdfGraphs?: (root: ResourceIdentifier) => Promise<void>;
    };
    if (!accessor.deletePodRdfGraphs) {
      throw new Error('Structured accessor does not support Pod-scoped graph cleanup');
    }
    await this.writeLock.withLock(identifier.path, async () => {
      await accessor.deletePodRdfGraphs!(identifier);
      this.readCache?.invalidatePrefix(identifier.path);
      this.invalidateMetadataCache(identifier);
    });
  }

  public async deleteResource(identifier: ResourceIdentifier): Promise<void> {
    await this.writeLock.withLock(identifier.path, async () => {
      const metadata = await this.getMetadata(identifier);

      const version = metadata.get(coldBodyVersion)?.value;
      if (version) {
        const coldFiles = this.requireColdFiles();
        const objectVersion = this.coldObjectVersion(version);
        await this.structuredDataAccessor.deleteResource(identifier);
        this.invalidateReadCache(identifier);
        await coldFiles.delete(identifier.path, objectVersion).catch((error: unknown) => {
          this.logger.error(`Unable to reclaim deleted cold body for ${identifier.path}: ${error}`);
        });
        return;
      }

      // RDF by-line resources are mirrored to local file storage so shell tools
      // can operate on real files; remove that mirror together with the index.
      if (this.isLocalMirroredRdf(identifier, metadata)) {
        await this.deleteRdfFileResourceIfPresent(identifier);
        // Blob writes may have created a separate object-store container marker,
        // even though the container's authoritative metadata is RDF.
        if (isContainerIdentifier(identifier) && this.unstructuredDataAccessor !== this.rdfFileDataAccessor) {
          await this.deleteUnstructuredResourceIfPresent(identifier);
        }
        await this.deleteSearchIndexes(identifier);
      } else if (this.isUnstructured(metadata)) {
        if (metadata.get(localBody)) await this.deleteRdfFileResourceIfPresent(identifier);
        else await this.deleteUnstructuredResourceIfPresent(identifier);
        await this.deleteSearchIndexes(identifier);
      }

      // Always delete from structured storage (contains metadata)
      await this.structuredDataAccessor.deleteResource(identifier);
      this.invalidateMetadataCache(identifier);
    });
  }

  /** Whether this document can commit a direct native source-file update. */
  public supportsSparqlUpdate(identifier: ResourceIdentifier): boolean {
    return this.isByLineRdfIdentifier(identifier);
  }

  /**
   * Execute SPARQL UPDATE.
   *
   * Native QLever prepares an exact graph delta. The accessor validates its
   * write scope, patches the local RDF authority files, and rebuilds the index.
   */
  public async executeSparqlUpdate(
    query: string,
    baseIri?: string,
    accessScope?: RdfAccessScope,
    options?: SparqlVoidOptions,
  ): Promise<void> {
    if (!baseIri) {
      throw new UnsupportedSparqlQueryError(
        'Pod SPARQL UPDATE requires a server-owned base IRI',
        { code: 'rdf.sparql.update_authority_required' },
      );
    }
    await this.writeLock.withLock(baseIri, async () => {
      const prepared = await this.prepareRdfSparqlUpdate(query, baseIri, accessScope, options);
      const extraLockKeys = prepared.graphs
        .map((graph) => graph.sourceUri)
        .filter((uri) => uri !== baseIri);
      const runUpdate = async (): Promise<ResourceIdentifier[]> => {
        const writtenIdentifiers = await this.executePreparedRdfSparqlUpdate(
          prepared,
          baseIri,
          accessScope,
        );
        for (const writtenIdentifier of writtenIdentifiers) {
          this.invalidateMetadataCache(writtenIdentifier);
        }
        this.invalidateMetadataCache({ path: baseIri });
        return writtenIdentifiers;
      };
      if (extraLockKeys.length > 0) {
        await this.writeLock.withLocks(extraLockKeys, runUpdate);
      } else {
        await runUpdate();
      }
    });
  }

  private async prepareRdfSparqlUpdate(
    query: string,
    baseIri: string,
    accessScope?: RdfAccessScope,
    options?: SparqlVoidOptions,
  ): Promise<RdfPreparedUpdateDelta> {
    const accessor = this.structuredDataAccessor as {
      prepareSparqlUpdate?: (
        query: string,
        baseIri: string,
        accessScope?: RdfAccessScope,
        options?: { timeoutMs?: number; signal?: AbortSignal },
      ) => Promise<RdfPreparedUpdateDelta | undefined>;
    };
    if (typeof accessor.prepareSparqlUpdate !== 'function') {
      throw new UnsupportedSparqlQueryError(
        'Prepared-delta support is required for Pod SPARQL UPDATE',
        {
          code: 'rdf.sparql.update_authority_required',
          capability: 'sparql.update.authority',
        },
      );
    }
    const prepareOptions = options
      ? {
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.signal ? { signal: options.signal } : {}),
        }
      : undefined;
    const prepared = await accessor.prepareSparqlUpdate(query, baseIri, accessScope, prepareOptions);
    if (!prepared) {
      throw new UnsupportedSparqlQueryError(
        'The Pod update authority did not return a prepared delta',
        {
          code: 'rdf.sparql.update_authority_required',
          capability: 'sparql.update.authority',
        },
      );
    }
    return prepared;
  }

  private async executePreparedRdfSparqlUpdate(
    delta: RdfPreparedUpdateDelta,
    baseIri: string,
    accessScope?: RdfAccessScope,
  ): Promise<ResourceIdentifier[]> {
    const patches: LocalRdfAuthorityPatch[] = [];
    for (const graphDelta of delta.graphs) {
      if (graphDelta.graphIri !== graphDelta.sourceUri) {
        throw new UnsupportedSparqlQueryError(
          'Native prepared update v1 requires the graph IRI to equal its local RDF source URI',
        );
      }
      const serverOwnedBase = accessScope?.basePath ?? this.parentContainer({ path: baseIri }).path;
      if (!graphDelta.graphIri.startsWith(serverOwnedBase)) {
        throw new UnsupportedSparqlQueryError(
          'Native prepared update cannot write outside the server-owned Pod scope',
        );
      }
      if (accessScope && !rdfAccessGraphAllowed(graphDelta.graphIri, accessScope)) {
        throw new UnsupportedSparqlQueryError(
          'Native prepared update cannot write an RDF graph denied by the current access scope',
        );
      }
      const identifier = { path: graphDelta.sourceUri };
      if (!this.isByLineRdfIdentifier(identifier)) {
        throw new UnsupportedSparqlQueryError('Native prepared update only supports by-line local RDF graph documents');
      }
      const previous = await this.readLocalRdfState(identifier);
      const graph = DataFactory.namedNode(graphDelta.graphIri);
      const previousQuads = previous.text.length > 0
        ? await this.parseLocalRdf(identifier, previous.text, this.localRdfContentType(identifier))
          .then((items) => items.map((item) => this.toGraphQuad(item, graph)))
        : [];
      const next = new Map(previousQuads.map((item) => [this.quadKey(item), item]));
      for (const item of graphDelta.deletes) {
        this.assertPreparedDeltaQuadGraph(item, graphDelta.graphIri);
        next.delete(this.quadKey(item));
      }
      for (const item of graphDelta.inserts) {
        this.assertPreparedDeltaQuadGraph(item, graphDelta.graphIri);
        next.set(this.quadKey(item), item);
      }
      patches.push({
        identifier,
        previousQuads,
        previousExists: previous.existed,
        nextQuads: [...next.values()],
      });
    }
    await this.writeLocalRdfAuthorityPatches(patches);
    return patches.map((patch) => patch.identifier);
  }

  private assertPreparedDeltaQuadGraph(quad: Quad, graphIri: string): void {
    if (quad.graph.termType !== 'NamedNode' || quad.graph.value !== graphIri) {
      throw new UnsupportedSparqlQueryError(
        'Native prepared update contains a quad outside its declared writable graph',
      );
    }
  }

  private async readLocalRdfState(identifier: ResourceIdentifier): Promise<{ text: string; existed: boolean }> {
    try {
      return {
        text: await this.readStreamText(await this.rdfFileDataAccessor.getData(identifier)),
        existed: true,
      };
    } catch (error) {
      if (NotFoundHttpError.isInstance(error)) {
        await this.refreshLocalRdfMirror(identifier);
        try {
          return {
            text: await this.readStreamText(await this.rdfFileDataAccessor.getData(identifier)),
            existed: true,
          };
        } catch (retryError) {
          if (NotFoundHttpError.isInstance(retryError)) {
            return { text: '', existed: false };
          }
          throw retryError;
        }
      }
      throw error;
    }
  }

  private async writeLocalRdfAuthority(identifier: ResourceIdentifier, quads: Quad[]): Promise<void> {
    await this.ensureRdfFileParentContainers(identifier);
    await this.rdfFileDataAccessor.writeDocument(
      identifier,
      guardStream(Readable.from([ await this.serializeQuadsForLocalFile(identifier, quads) ])),
      this.createLocalRdfMetadata(identifier, new RepresentationMetadata(identifier)),
    );
  }

  private async writeLocalRdfAuthorityPatches(patches: LocalRdfAuthorityPatch[]): Promise<void> {
    const applied: LocalRdfAuthorityPatch[] = [];
    const journalPatches: LocalRdfAuthorityJournalPatch[] = [];
    const journalDrafts = await this.prepareLocalRdfAuthorityJournalPatches(patches);
    try {
      for (let index = 0; index < patches.length; index += 1) {
        const patch = patches[index];
        const authorityQuads = patch.nextQuads.map((quad) => this.toDefaultGraphQuad(quad));
        await this.writeLocalRdfAuthority(patch.identifier, authorityQuads);
        applied.push(patch);
        const operation = await this.recordLocalRdfAuthorityJournalPatch(journalDrafts[index]);
        if (operation) {
          journalPatches.push({ patch, operation });
        }
      }

      for (const patch of applied) {
        const authorityQuads = patch.nextQuads.map((quad) => this.toDefaultGraphQuad(quad));
        await this.writeStructuredRdfIndex(patch.identifier, authorityQuads, new RepresentationMetadata(patch.identifier));
        await this.syncTextSearchIndex(
          patch.identifier,
          await this.serializeQuadsForLocalFile(patch.identifier, authorityQuads),
          {},
          authorityQuads,
        );
      }

      for (const journalPatch of journalPatches) {
        await this.localRdfAuthorityJournal?.markDone(journalPatch.operation.id);
      }
    } catch (error) {
      await this.markLocalRdfAuthorityJournalFailure(journalPatches, error);
      const rollbackFailures = await this.rollbackLocalRdfAuthorityPatches(applied);
      if (rollbackFailures.length === 0) {
        await this.markLocalRdfAuthorityRollbackComplete(journalPatches, error);
      }
      throw error;
    }
  }

  private async prepareLocalRdfAuthorityJournalPatches(
    patches: Pick<LocalRdfAuthorityPatch, 'identifier' | 'previousExists'>[],
  ): Promise<LocalRdfAuthorityJournalPatchDraft[]> {
    if (!this.localRdfAuthorityJournal || !this.rdfFileMapper || patches.length === 0) {
      return [];
    }

    const mapped = await Promise.all(patches.map(async (patch) => ({
      patch,
      link: await this.rdfFileMapper!.mapUrlToFilePath(patch.identifier, false, this.localRdfContentType(patch.identifier)),
    })));
    const workspace = this.localRdfPatchWorkspace(
      mapped.map(({ patch }) => patch.identifier.path),
      mapped.map(({ link }) => link.filePath),
    );
    const txId = localRdfPatchTxId(workspace, mapped.map(({ patch, link }) => ({
      path: this.localRdfPatchRelativePath(patch.identifier.path, workspace.workspace, link.filePath, workspace.cwd),
      resource: patch.identifier.path,
      sourcePath: link.filePath,
      type: patch.previousExists ? 'updated' : 'created',
    })));

    return mapped.map(({ patch, link }): LocalRdfAuthorityJournalPatchDraft => ({
      workspace,
      txId,
      change: {
        path: this.localRdfPatchRelativePath(patch.identifier.path, workspace.workspace, link.filePath, workspace.cwd),
        resource: patch.identifier.path,
        source: 'filesystem',
        sourcePath: link.filePath,
        contentType: this.localRdfContentType(patch.identifier),
        projection: 'direct',
        type: patch.previousExists ? 'updated' : 'created',
      },
    }));
  }

  private async recordLocalRdfAuthorityJournalPatch(
    draft: LocalRdfAuthorityJournalPatchDraft | undefined,
  ): Promise<LocalRdfAuthorityJournalOperation | undefined> {
    if (!draft || !this.localRdfAuthorityJournal) {
      return undefined;
    }
    return this.localRdfAuthorityJournal.recordLocalCommitted(draft.change, draft.workspace, draft.txId);
  }

  private async markLocalRdfAuthorityJournalFailure(
    journalPatches: LocalRdfAuthorityJournalPatch[],
    error: unknown,
  ): Promise<void> {
    if (!this.localRdfAuthorityJournal || journalPatches.length === 0) {
      return;
    }
    const message = `Local RDF authority patch did not complete; rollback/reconcile required: ${error instanceof Error ? error.message : String(error)}`;
    for (const journalPatch of journalPatches) {
      try {
        await this.localRdfAuthorityJournal.markRetryableFailure(journalPatch.operation.id, error);
        await this.localRdfAuthorityJournal.markReconcileRequired(journalPatch.operation.id, message);
      } catch (journalError) {
        this.logger.warn(`Failed to update local RDF authority journal for ${journalPatch.patch.identifier.path}: ${journalError instanceof Error ? journalError.message : String(journalError)}`);
      }
    }
  }

  private async markLocalRdfAuthorityRollbackComplete(
    journalPatches: LocalRdfAuthorityJournalPatch[],
    error: unknown,
  ): Promise<void> {
    if (!this.localRdfAuthorityJournal || journalPatches.length === 0) {
      return;
    }
    const message = `Local RDF authority patch failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`;
    for (const journalPatch of journalPatches) {
      try {
        await this.localRdfAuthorityJournal.markFailedPermanent(journalPatch.operation.id, message);
      } catch (journalError) {
        this.logger.warn(`Failed to finalize rolled-back local RDF authority journal for ${journalPatch.patch.identifier.path}: ${journalError instanceof Error ? journalError.message : String(journalError)}`);
      }
    }
  }

  private localRdfPatchWorkspace(
    resourcePaths: string[],
    filePaths: string[],
  ): SolidFsManifest {
    const workspace = commonHttpContainer(resourcePaths) ?? this.parentContainer({ path: resourcePaths[0] }).path;
    const cwd = commonDirectory(filePaths);
    return {
      workspace,
      cwd,
      projection: 'direct',
      entries: [],
    };
  }

  private localRdfPatchRelativePath(
    identifierPath: string,
    workspace: string,
    filePath: string,
    cwd: string,
  ): string {
    const relative = this.relativePathFromWorkspace(identifierPath, workspace)
      ?? path.relative(cwd, filePath).split(path.sep).join('/');
    return relative && relative.length > 0 ? relative : path.basename(filePath);
  }

  private async rollbackLocalRdfAuthorityPatches(patches: LocalRdfAuthorityPatch[]): Promise<string[]> {
    const failures: string[] = [];
    for (const patch of patches.slice().reverse()) {
      try {
        if (patch.previousExists) {
          const authorityQuads = patch.previousQuads.map((quad) => this.toDefaultGraphQuad(quad));
          await this.writeLocalRdfAuthority(patch.identifier, authorityQuads);
          await this.writeStructuredRdfIndex(patch.identifier, authorityQuads, new RepresentationMetadata(patch.identifier));
          await this.syncTextSearchIndex(
            patch.identifier,
            await this.serializeQuadsForLocalFile(patch.identifier, authorityQuads),
            {},
            authorityQuads,
          );
        } else {
          await this.deleteRdfFileResourceIfPresent(patch.identifier);
          await this.deleteLocalRdfIndex(patch.identifier);
          await this.deleteSearchIndexes(patch.identifier);
        }
        this.invalidateMetadataCache(patch.identifier);
      } catch (rollbackError) {
        failures.push(`${patch.identifier.path}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    if (failures.length > 0) {
      this.logger.warn(`Failed to fully roll back local RDF authority patch: ${failures.join('; ')}`);
    }
    return failures;
  }

  private toDefaultGraphQuad(quad: Quad): Quad {
    return DataFactory.quad(quad.subject, quad.predicate, quad.object);
  }

  private toGraphQuad(quad: Quad, graph: Term): Quad {
    return DataFactory.quad(quad.subject, quad.predicate, quad.object, graph as any) as Quad;
  }

  private quadKey(quad: Quad): string {
    return [quad.graph, quad.subject, quad.predicate, quad.object]
      .map((term) => termToId(term as any))
      .join('\u001f');
  }

  /**
   * Rebuild the structured RDF index from an already-written local RDF file.
   *
   * SolidFS uses this after tools edit `.ttl`/`.jsonld` files directly. The
   * local file remains the content authority; the structured accessor is only
   * refreshed as query/index state.
   */
  public async syncLocalRdfDocument(
    identifier: ResourceIdentifier,
    data?: Guarded<Readable>,
    contentType?: string,
    options?: LocalRdfSyncOptions,
  ): Promise<void> {
    // CSS maps Turtle files such as profile/card$.ttl to extensionless URLs.
    // Recovery already supplies the authority file's RDF content type.
    if (!isRdfDocumentContentType(contentType) && !this.isRdfDocumentIdentifier(identifier)) {
      throw new Error(`Cannot sync non RDF document into RDF index: ${identifier.path}`);
    }

    await this.writeLock.withLock(identifier.path, async () => {
      const source = data ?? await this.rdfFileDataAccessor.getData(identifier);
      const localContentType = contentType ?? this.localRdfContentType(identifier);
      const text = await this.readStreamText(source);
      const targetPath = data && options?.sourcePath && this.rdfFileMapper
        ? (await this.rdfFileMapper.mapUrlToFilePath(identifier, false, localContentType)).filePath
        : undefined;
      const readsAuthority = targetPath && path.resolve(targetPath) === path.resolve(options!.sourcePath!);
      if (data && !readsAuthority) {
        await this.ensureRdfFileParentContainers(identifier);
        const localMetadata = this.createLocalRdfMetadata(identifier, new RepresentationMetadata(identifier));
        localMetadata.contentType = localContentType;
        await this.rdfFileDataAccessor.writeDocument(
          identifier,
          guardStream(Readable.from([ text ])),
          localMetadata,
        );
      }
      const quads = await this.parseLocalRdf(identifier, text, localContentType);
      let metadata: RepresentationMetadata;
      try {
        metadata = await this.structuredDataAccessor.getMetadata(identifier);
      } catch (error) {
        if (!NotFoundHttpError.isInstance(error)) throw error;
        metadata = new RepresentationMetadata(identifier);
      }
      const fileMetadata = await this.getExistingLocalRdfMetadata(identifier);
      const modified = fileMetadata.get(DC.terms.modified)?.value;
      const modifiedAt = modified ? new Date(modified) : undefined;
      await this.writeStructuredRdfIndex(identifier, quads, metadata, {
        ...options,
        contentType: localContentType,
        ...(modifiedAt && Number.isFinite(modifiedAt.getTime()) ? { modifiedAt } : {}),
      });
      await this.syncTextSearchIndex(identifier, text, {
        ...options,
        contentType: localContentType,
      }, quads);
      this.invalidateMetadataCache(identifier);
    });
  }

  public async deleteLocalRdfIndex(identifier: ResourceIdentifier): Promise<void> {
    await this.writeLock.withLock(identifier.path, async () => {
      try {
        const sourceScopedAccessor = this.sourceScopedStructuredAccessor();
        if (sourceScopedAccessor) {
          await sourceScopedAccessor.deleteRdfSourceDocument(identifier);
        } else {
          await this.structuredDataAccessor.deleteResource(identifier);
        }
        await this.deleteSearchIndexes(identifier);
        this.invalidateMetadataCache(identifier);
      } catch (error) {
        if (!NotFoundHttpError.isInstance(error)) {
          throw error;
        }
      }
    });
  }

  public async moveLocalRdfIndex(
    previousIdentifier: ResourceIdentifier,
    nextIdentifier: ResourceIdentifier,
    options: LocalRdfMoveOptions = {},
  ): Promise<number> {
    return this.writeLock.withLocks([previousIdentifier.path, nextIdentifier.path], async () => {
      const sourceScopedAccessor = this.sourceScopedStructuredAccessor();
      if (!sourceScopedAccessor?.moveRdfSourceDocument) {
        return 0;
      }

      const moved = await sourceScopedAccessor.moveRdfSourceDocument(
        options.previousSource ?? previousIdentifier.path,
        this.rdfSourceInput(nextIdentifier, options),
      );
      if (moved > 0) {
        await this.moveSearchIndexes(previousIdentifier, nextIdentifier, options, sourceScopedAccessor);
        this.invalidateMetadataCache(previousIdentifier);
        this.invalidateMetadataCache(nextIdentifier);
      }
      return moved;
    });
  }

  private async writeRdfDocument(
    identifier: ResourceIdentifier,
    data: Guarded<Readable>,
    metadata: RepresentationMetadata,
  ): Promise<void> {
    const quads = await arrayifyStream<Quad>(data);
    const structuredMetadata = new RepresentationMetadata(metadata);
    addResourceMetadata(structuredMetadata, false);
    updateModifiedDate(structuredMetadata);
    await this.ensureRdfFileParentContainers(identifier);
    const text = await this.serializeQuadsForLocalFile(identifier, quads);
    let journalDraft: LocalRdfAuthorityJournalPatchDraft | undefined;
    if (this.localRdfAuthorityJournal && this.rdfFileMapper) {
      let previousExists = false;
      try {
        await this.structuredDataAccessor.getMetadata(identifier);
        previousExists = true;
      } catch (error) {
        if (!NotFoundHttpError.isInstance(error)) throw error;
      }
      [journalDraft] = await this.prepareLocalRdfAuthorityJournalPatches([{ identifier, previousExists }]);
    }

    await this.rdfFileDataAccessor.writeDocument(
      identifier,
      guardStream(Readable.from([ text ])),
      this.createLocalRdfMetadata(identifier, metadata),
    );

    let operation: LocalRdfAuthorityJournalOperation | undefined;
    try {
      operation = await this.recordLocalRdfAuthorityJournalPatch(journalDraft);
      if (operation && !operation.afterHash?.endsWith(`:${createHash('sha256').update(text).digest('hex')}`)) {
        throw new Error('Local RDF authority changed before its index write');
      }
      await this.writeStructuredRdfIndex(identifier, quads, structuredMetadata);
      await this.syncTextSearchIndex(identifier, text, {}, quads);
      if (operation) await this.localRdfAuthorityJournal!.markDone(operation.id);
    } catch (error) {
      if (this.localRdfAuthorityJournal) {
        // The authority is durable even if journal insertion failed. Bootstrap can
        // discover it without a receipt; never delete committed data in this case.
        if (operation) {
          try {
            await this.localRdfAuthorityJournal.markRetryableFailure(operation.id, error);
          } catch (journalError) {
            this.logger.error(`Failed to record RDF authority recovery failure: ${String(journalError)}`);
          }
        }
      } else {
        await this.deleteRdfFileResourceIfPresent(identifier);
        await this.deleteSearchIndexes(identifier);
      }
      throw error;
    }
  }

  private async writeStructuredRdfIndex(
    identifier: ResourceIdentifier,
    quads: Quad[],
    metadata: RepresentationMetadata,
    options: LocalRdfSyncOptions & { contentType?: string; modifiedAt?: Date } = {},
  ): Promise<void> {
    const structuredMetadata = new RepresentationMetadata(metadata);
    addResourceMetadata(structuredMetadata, false);
    updateModifiedDate(structuredMetadata, options.modifiedAt);
    const sourceScopedAccessor = this.sourceScopedStructuredAccessor();
    if (sourceScopedAccessor) {
      await sourceScopedAccessor.writeRdfSourceDocument(
        identifier,
        quads,
        structuredMetadata,
        this.rdfSourceInput(identifier, options),
      );
      return;
    }

    await this.structuredDataAccessor.writeDocument(identifier, guardStream(Readable.from(quads)), structuredMetadata);
  }

  /** Open the local RDF file, or return undefined when it does not exist yet. */
  private async openLocalRdfFile(
    identifier: ResourceIdentifier,
    sourceMetadata: RepresentationMetadata,
  ): Promise<LocalRdfDocument | undefined> {
    let document: LocalRdfDocument | undefined;
    try {
      const metadata = await this.getLocalRdfMetadata(identifier, sourceMetadata);
      document = { data: await this.rdfFileDataAccessor.getData(identifier), metadata };
    } catch (error) {
      if (!NotFoundHttpError.isInstance(error)) {
        throw error;
      }
    }

    const creation = this.localRdfMirrorCreations.get(identifier.path);
    if (!creation) {
      return document;
    }
    // Another first read is still writing this file: what was opened here can be empty or partial.
    document?.data.destroy();
    // The first read reports its own failure; this one then retries the creation itself.
    await creation.catch(() => undefined);
    return this.openLocalRdfFile(identifier, sourceMetadata);
  }

  /**
   * Create a missing mirror once for all concurrent first reads. Reads only share a read lock, and the
   * file is not written atomically, so a second writer would truncate it under a reader. For an ACR that
   * reads as a document without policies and denies the Pod owner.
   */
  private async createLocalRdfMirror(identifier: ResourceIdentifier): Promise<void> {
    let creation = this.localRdfMirrorCreations.get(identifier.path);
    if (!creation) {
      creation = this.refreshMissingLocalRdfMirror(identifier)
        .finally(() => this.localRdfMirrorCreations.delete(identifier.path));
      this.localRdfMirrorCreations.set(identifier.path, creation);
    }
    await creation;
  }

  private async refreshMissingLocalRdfMirror(identifier: ResourceIdentifier): Promise<void> {
    try {
      // An earlier creation can have finished after this read found no file.
      (await this.rdfFileDataAccessor.getData(identifier)).destroy();
      return;
    } catch (error) {
      if (!NotFoundHttpError.isInstance(error)) {
        throw error;
      }
    }
    await this.refreshLocalRdfMirror(identifier);
  }

  private async refreshLocalRdfMirror(identifier: ResourceIdentifier): Promise<void> {
    let metadata: RepresentationMetadata;
    let quads: Quad[];
    try {
      metadata = await this.structuredDataAccessor.getMetadata(identifier);
      if (!this.isLocalMirroredRdf(identifier, metadata)) {
        return;
      }
      quads = await arrayifyStream<Quad>(await this.structuredDataAccessor.getData(identifier));
    } catch (error) {
      if (NotFoundHttpError.isInstance(error)) {
        await this.deleteRdfFileResourceIfPresent(identifier);
        return;
      }
      throw error;
    }

    await this.ensureRdfFileParentContainers(identifier);
    const text = await this.serializeQuadsForLocalFile(identifier, quads);
    await this.rdfFileDataAccessor.writeDocument(
      identifier,
      guardStream(Readable.from([ text ])),
      this.createLocalRdfMetadata(identifier, metadata),
    );
    await this.syncTextSearchIndex(identifier, text, {}, quads);
  }

  private async getLocalRdfMetadata(
    identifier: ResourceIdentifier,
    sourceMetadata: RepresentationMetadata,
  ): Promise<RepresentationMetadata> {
    let metadata: RepresentationMetadata;
    try {
      metadata = await this.getExistingLocalRdfMetadata(identifier);
    } catch (error) {
      if (!NotFoundHttpError.isInstance(error)) {
        throw error;
      }
      metadata = this.createLocalRdfMetadata(identifier, sourceMetadata);
    }
    // File bytes/content type remain file-owned; conditional versions always come from
    // the structured metadata read under the same resource lock, never a stale sidecar.
    metadata.removeAll(HH.terms.etag);
    const revision = getStorageVersion(sourceMetadata);
    if (revision) metadata.set(HH.terms.etag, DataFactory.literal(revision));
    return metadata;
  }

  private async getExistingLocalRdfMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata> {
    try {
      const metadata = await this.rdfFileDataAccessor.getMetadata(identifier);
      metadata.contentType = this.localRdfContentType(identifier);
      return metadata;
    } catch (error) {
      if (NotFoundHttpError.isInstance(error)) {
        throw error;
      }
      this.logger.warn(`Ignoring unreadable local RDF metadata for ${identifier.path}: ${error instanceof Error ? error.message : String(error)}`);
      return this.createLocalRdfMetadata(identifier, new RepresentationMetadata(identifier));
    }
  }

  private createLocalRdfMetadata(
    identifier: ResourceIdentifier,
    metadata: RepresentationMetadata,
  ): RepresentationMetadata {
    const localMetadata = new RepresentationMetadata(metadata);
    const graphScopedQuads = localMetadata.quads()
      .filter((quad) => quad.graph.termType !== 'DefaultGraph');
    localMetadata.removeQuads(graphScopedQuads);
    localMetadata.contentType = this.localRdfContentType(identifier);
    return localMetadata;
  }

  private localRdfContentType(identifier: ResourceIdentifier): string {
    return rdfContentTypeForPath(identifier.path) ?? 'text/turtle';
  }

  private sourceScopedStructuredAccessor(): SourceScopedStructuredRdfAccessor | undefined {
    const accessor = this.structuredDataAccessor as Partial<SourceScopedStructuredRdfAccessor>;
    if (
      typeof accessor.writeRdfSourceDocument === 'function'
      && typeof accessor.deleteRdfSourceDocument === 'function'
    ) {
      return accessor as SourceScopedStructuredRdfAccessor;
    }
    return undefined;
  }

  private async syncTextSearchIndex(
    identifier: ResourceIdentifier,
    text: string,
    options: LocalRdfSyncOptions & { contentType?: string } = {},
    quads?: Quad[],
  ): Promise<void> {
    if (!this.textSearchIndexingEnabled || !this.isByLineRdfIdentifier(identifier)) {
      return;
    }
    const accessor = this.sourceScopedStructuredAccessor();
    if (!accessor?.indexTextSource) {
      return;
    }
    await this.deleteVectorIndexIfPresent(accessor, identifier);
    const source = this.rdfTextSourceInput(identifier, text, options);
    await accessor.indexTextSource(
      source,
      text,
      quads ? createRdfEntityTextChunks(source, quads) : undefined,
    );
    await this.rdfSearchIntentSink?.recordTextCommitted(source);
  }

  private async syncUnstructuredTextSearchIndex(
    identifier: ResourceIdentifier,
    text: string,
    metadata: RepresentationMetadata,
  ): Promise<void> {
    if (!this.textSearchIndexingEnabled || !this.isSearchableUnstructuredText(identifier, metadata)) {
      return;
    }
    const accessor = this.sourceScopedStructuredAccessor();
    if (!accessor?.indexTextSource) {
      return;
    }
    await this.deleteVectorIndexIfPresent(accessor, identifier);
    const source = this.rdfTextSourceInput(identifier, text, { contentType: metadata.contentType });
    await accessor.indexTextSource(
      source,
      text,
    );
    await this.rdfSearchIntentSink?.recordTextCommitted(source);
  }

  private async deleteSearchIndexes(identifier: ResourceIdentifier): Promise<void> {
    if (!this.textSearchIndexingEnabled) {
      return;
    }
    const accessor = this.sourceScopedStructuredAccessor();
    await accessor?.deleteTextSource?.(identifier.path);
    if (accessor) {
      await this.deleteVectorIndexIfPresent(accessor, identifier);
    }
    await this.rdfSearchIntentSink?.recordSourceDeleted(identifier.path);
  }

  private async moveSearchIndexes(
    previousIdentifier: ResourceIdentifier,
    nextIdentifier: ResourceIdentifier,
    options: LocalRdfMoveOptions,
    accessor: SourceScopedStructuredRdfAccessor,
  ): Promise<void> {
    if (!this.textSearchIndexingEnabled || !this.isByLineRdfIdentifier(nextIdentifier)) {
      return;
    }
    const previousSource = options.previousSource ?? previousIdentifier.path;
    const nextSource = this.rdfSourceInput(nextIdentifier, options);
    let movedText = 0;
    if (accessor.moveTextSource) {
      movedText = await accessor.moveTextSource(previousSource, nextSource);
    }
    await this.moveVectorIndexIfPresent(accessor, previousSource, nextSource);
    if (movedText > 0) {
      await this.rdfSearchIntentSink?.recordTextCommitted(nextSource);
    }
  }

  private async moveVectorIndexIfPresent(
    accessor: SourceScopedStructuredRdfAccessor,
    previousSource: string,
    nextSource: RdfVectorSourceInput,
  ): Promise<number> {
    try {
      return await accessor.moveVectorSource?.(previousSource, nextSource) ?? 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/vector index is not configured/i.test(message)) {
        throw error;
      }
      return 0;
    }
  }

  private async deleteVectorIndexIfPresent(
    accessor: SourceScopedStructuredRdfAccessor,
    identifier: ResourceIdentifier,
  ): Promise<void> {
    try {
      await accessor.deleteVectorSource?.(identifier.path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/vector index is not configured/i.test(message)) {
        throw error;
      }
    }
  }

  private rdfSourceInput(
    identifier: ResourceIdentifier,
    options: LocalRdfSyncOptions & { contentType?: string },
  ): RdfSourceInput {
    const workspace = options.workspace ?? this.parentContainer(identifier).path;
    return {
      source: options.source ?? identifier.path,
      workspace,
      localPath: options.localPath ?? this.relativePathFromWorkspace(identifier.path, workspace),
      contentType: options.contentType ?? this.localRdfContentType(identifier),
      sourceVersion: options.sourceVersion,
    };
  }

  private rdfTextSourceInput(
    identifier: ResourceIdentifier,
    text: string,
    options: LocalRdfSyncOptions & { contentType?: string },
  ): RdfTextSourceInput {
    return {
      ...this.rdfSourceInput(identifier, options),
      sourceHash: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    };
  }

  private relativePathFromWorkspace(identifierPath: string, workspaceValue: string): string | undefined {
    try {
      const resource = new URL(identifierPath);
      const workspace = new URL(workspaceValue.endsWith('/') ? workspaceValue : `${workspaceValue}/`);
      if (resource.origin !== workspace.origin || !resource.pathname.startsWith(workspace.pathname)) {
        return undefined;
      }
      return decodeURIComponent(resource.pathname.slice(workspace.pathname.length));
    } catch {
      return undefined;
    }
  }

  private isByLineRdfIdentifier(identifier: ResourceIdentifier): boolean {
    return isLineAddressableRdfPath(identifier.path);
  }

  private isRdfDocumentIdentifier(identifier: ResourceIdentifier): boolean {
    return isRdfDocumentPath(identifier.path);
  }

  private isSearchableUnstructuredText(
    identifier: ResourceIdentifier,
    metadata: RepresentationMetadata,
  ): boolean {
    const contentType = normalizeContentType(metadata.contentType);
    if (contentType === 'text/plain' || contentType === 'text/markdown' || contentType === 'text/x-markdown') {
      return true;
    }
    const pathname = (() => {
      try {
        return new URL(identifier.path).pathname;
      } catch {
        return identifier.path;
      }
    })().toLowerCase();
    return pathname.endsWith('.md') || pathname.endsWith('.markdown') || pathname.endsWith('.mdown');
  }

  private isLocalMirroredRdf(
    identifier: ResourceIdentifier,
    metadata: RepresentationMetadata,
  ): boolean {
    return metadata.contentType === INTERNAL_QUADS || this.isRdfDocumentIdentifier(identifier);
  }

  private async serializeQuadsForLocalFile(identifier: ResourceIdentifier, quads: Quad[]): Promise<string> {
    if (this.localRdfContentType(identifier) === 'application/ld+json') {
      const nquads = await this.serializeNQuads(quads);
      const document = await jsonld.fromRDF(nquads, { format: 'application/n-quads' });
      return `${JSON.stringify(document, null, 2)}\n`;
    }

    if (this.localRdfContentType(identifier) === 'application/rdf+xml') {
      return serializeRdfXml(quads);
    }

    const writer = new Writer({ format: this.localRdfContentType(identifier) });
    return writer.quadsToString(quads);
  }

  private async serializeNQuads(quads: Quad[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const writer = new Writer({ format: 'application/n-quads' });
      writer.addQuads(quads);
      writer.end((error, result) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(result);
      });
    });
  }

  private async parseLocalRdf(
    identifier: ResourceIdentifier,
    text: string,
    contentType: string,
  ): Promise<Quad[]> {
    if (contentType === 'application/ld+json') {
      const nquads = await jsonld.toRDF(JSON.parse(text), {
        base: identifier.path,
        format: 'application/n-quads',
      }) as string;
      return new Parser({ format: 'application/n-quads', baseIRI: identifier.path }).parse(nquads);
    }

    if (contentType === 'application/rdf+xml') {
      return arrayifyStream<Quad>(rdfParser.parse(Readable.from([ text ]), {
        contentType,
        baseIRI: identifier.path,
      }) as any);
    }

    return new Parser({ format: contentType, baseIRI: identifier.path }).parse(text);
  }

  private async readStreamText(data: Guarded<Readable>): Promise<string> {
    const chunks = await arrayifyStream(data as any);
    return chunks
      .map((chunk: Buffer | Uint8Array | string) => typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      .join('');
  }

  /** Internal maintenance operation. The caller must supply the active Pod store. */
  public async migrateToColdStorage(
    store: Pick<HierarchyLockingResourceStore, 'withMutationLocks'>,
    identifier: ResourceIdentifier,
    expectedVersion: string,
  ): Promise<void> {
    await this.withColdStorageStatus(() => store.withMutationLocks(identifier, async () =>
      this.writeLock.withLock(identifier.path, async () => {
        const metadata = await this.structuredDataAccessor.getMetadata(identifier);
        if (getStorageVersion(metadata) !== expectedVersion) {
          throw new PreconditionFailedHttpError('Resource changed before cold storage migration');
        }
        if (metadata.get(coldBodyVersion)) return;
        if (!this.isUnstructured(metadata) || !isColdFileEligible(identifier.path, metadata.contentType)) {
          throw new ConflictHttpError('Resource is not eligible for cold storage');
        }
        const cold = this.requireColdFiles();
        const source = metadata.get(localBody) ? this.rdfFileDataAccessor : this.unstructuredDataAccessor;
        const original = await source.getData(identifier);
        const hash = createHash('sha256');
        const measured = new Transform({
          transform(chunk: Buffer, _encoding, callback): void {
            hash.update(chunk);
            callback(null, chunk);
          },
        });
        const version = await this.uploadColdBody(cold, identifier.path, original, measured);
        try {
          const copied = await cold.get(identifier.path, version);
          const copiedHash = createHash('sha256');
          for await (const chunk of copied) copiedHash.update(chunk);
          if (hash.digest('hex') !== copiedHash.digest('hex')) {
            throw new Error('Cold storage copy verification failed');
          }
        } catch (error) {
          await cold.delete(identifier.path, version).catch((cleanupError: unknown) => {
            this.logger.error(`Unable to reclaim unverified copy for ${identifier.path}: ${cleanupError}`);
          });
          throw error;
        }
        const next = new RepresentationMetadata(metadata);
        next.removeAll(localBody);
        next.set(coldBodyVersion, DataFactory.literal(`${this.coldBackend}:${version}`));
        await this.structuredDataAccessor.writeMetadata(identifier, next);
        this.invalidateReadCache(identifier);
        await source.deleteResource(identifier).catch((error: unknown) => {
          this.logger.error(`Unable to reclaim migrated body for ${identifier.path}: ${error}`);
        });
      }),
    ));
  }

  private async uploadColdBody(
    backend: ColdFileObjects,
    resource: string,
    source: Readable,
    measured: Transform,
  ): Promise<string> {
    const pumping = pipeline(source, measured);
    const uploading = backend.put(resource, measured).catch((error: unknown) => {
      measured.destroy();
      throw error;
    });
    const [upload, transfer] = await Promise.allSettled([uploading, pumping]);
    if (upload.status === 'rejected') throw upload.reason;
    if (transfer.status === 'rejected') {
      await backend.delete(resource, upload.value).catch((error: unknown) => {
        this.logger.error(`Unable to reclaim incomplete cold body for ${resource}: ${error}`);
      });
      throw transfer.reason;
    }
    return upload.value;
  }

  private async withColdStorageStatus<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ColdDiskMountUnavailableError || error instanceof DriveUnavailable) {
        throw new HttpError(503, 'ServiceUnavailableHttpError', error.message, { cause: error });
      }
      throw error;
    }
  }

  private coldObjectVersion(pointer: string): string {
    const prefix = `${this.coldBackend}:`;
    if (!pointer.startsWith(prefix)) {
      throw new HttpError(503, 'ServiceUnavailableHttpError', 'The configured cold storage backend differs from the authoritative backend');
    }
    return pointer.slice(prefix.length);
  }

  private requireColdFiles(): ColdFileObjects {
    if (!this.coldFiles) throw new HttpError(503, 'ServiceUnavailableHttpError', 'The authoritative cold storage backend is unavailable');
    return this.coldFiles;
  }

  private async readExistingMetadata(identifier: ResourceIdentifier): Promise<RepresentationMetadata | undefined> {
    try {
      return await this.structuredDataAccessor.getMetadata(identifier);
    } catch (error) {
      if (NotFoundHttpError.isInstance(error)) return undefined;
      throw error;
    }
  }

  private async writeColdDocument(
    identifier: ResourceIdentifier,
    data: Guarded<Readable>,
    metadata: RepresentationMetadata,
    previousVersion?: string,
  ): Promise<void> {
    const coldFiles = this.requireColdFiles();
    const priorObject = previousVersion && this.coldObjectVersion(previousVersion);
    let size = 0;
    const measured = new Transform({
      transform(chunk: Buffer, _encoding, callback): void {
        size += chunk.length;
        callback(null, chunk);
      },
    });
    const version = await this.uploadColdBody(coldFiles, identifier.path, data, measured);
    const next = new RepresentationMetadata(metadata);
    next.set(coldBodyVersion, DataFactory.literal(`${this.coldBackend}:${version}`));
    next.set(POSIX.terms.size, toLiteral(size, XSD.terms.integer), SOLID_META.terms.ResponseMetadata);
    await this.structuredDataAccessor.writeMetadata(identifier, next);
    this.invalidateReadCache(identifier);
    if (priorObject) {
      await coldFiles.delete(identifier.path, priorObject).catch((error: unknown) => {
        this.logger.error(`Unable to reclaim replaced cold body for ${identifier.path}: ${error}`);
      });
    }
  }

  /**
   * Write unstructured document: store data in unstructured accessor,
   * then save metadata in structured accessor.
   */
  private async writeUnstructuredDocument(
    identifier: ResourceIdentifier,
    data: Guarded<Readable>,
    metadata: RepresentationMetadata,
    bodyAccessor: DataAccessor,
  ): Promise<void> {
    const indexableText = this.textSearchIndexingEnabled && this.isSearchableUnstructuredText(identifier, metadata)
      ? await this.readStreamText(data)
      : undefined;
    const writeData = indexableText === undefined ? data : guardStream(Readable.from([ indexableText ]));

    // Write the actual data to unstructured storage
    if (metadata.get(localBody)) await this.ensureParentContainers(identifier, bodyAccessor);
    await bodyAccessor.writeDocument(identifier, writeData, metadata);
    
    let updatedMetadata: RepresentationMetadata;
    if (typeof metadata.contentLength === 'number') {
      updatedMetadata = new RepresentationMetadata(metadata);
      updatedMetadata.add(
        POSIX.terms.size,
        toLiteral(metadata.contentLength, XSD.terms.integer),
        SOLID_META.terms.ResponseMetadata,
      );
    } else {
      updatedMetadata = await bodyAccessor.getMetadata(identifier);

      if (metadata.get(localBody)) updatedMetadata.set(localBody, DataFactory.literal('true'));
      const removing: Quad[] = [];
      for (const quad of updatedMetadata.quads()) {
        if (!/^http/.test(quad.predicate.value) && !quad.predicate.equals(localBody)) {
          removing.push(quad);
        }
      }
      updatedMetadata.removeQuads(removing);
    }
    
    // Save metadata to structured storage
    try {
      await this.structuredDataAccessor.writeMetadata(identifier, updatedMetadata);
      if (indexableText !== undefined) {
        await this.syncUnstructuredTextSearchIndex(identifier, indexableText, updatedMetadata);
      }
    } catch (error) {
      this.logger.error(`Error writing metadata for ${identifier.path}: ${error}`);
      // Rollback: delete the unstructured data
      await bodyAccessor.deleteResource(identifier);
      if (indexableText !== undefined) {
        await this.deleteSearchIndexes(identifier);
      }
      throw error;
    }
  }

  private async deleteUnstructuredResourceIfPresent(identifier: ResourceIdentifier): Promise<void> {
    try {
      await this.unstructuredDataAccessor.deleteResource(identifier);
    } catch (error: any) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && !NotFoundHttpError.isInstance(error)) {
        throw error;
      }
    }
  }

  private async deleteRdfFileResourceIfPresent(identifier: ResourceIdentifier): Promise<void> {
    try {
      await this.rdfFileDataAccessor.deleteResource(identifier);
    } catch (error: any) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' && !NotFoundHttpError.isInstance(error)) {
        throw error;
      }
    }
  }

  private async ensureUnstructuredParentContainers(identifier: ResourceIdentifier): Promise<void> {
    await this.ensureParentContainers(identifier, this.unstructuredDataAccessor);
  }

  private async ensureRdfFileParentContainers(identifier: ResourceIdentifier): Promise<void> {
    await this.ensureParentContainers(identifier, this.rdfFileDataAccessor);
  }

  private async ensureParentContainers(identifier: ResourceIdentifier, accessor: DataAccessor): Promise<void> {
    const containers: ResourceIdentifier[] = [];
    let current = this.parentContainer(identifier);

    while (!this.sameIdentifier(current, identifier)) {
      containers.push(current);
      const next = this.parentContainer(current);
      if (this.sameIdentifier(next, current)) {
        break;
      }
      current = next;
    }

    for (const container of containers.reverse()) {
      await this.writeContainerIfMissing(accessor, container);
    }
  }

  private async writeContainerIfMissing(accessor: DataAccessor, identifier: ResourceIdentifier): Promise<void> {
    try {
      await accessor.getMetadata(identifier);
      return;
    } catch (error) {
      if (!NotFoundHttpError.isInstance(error)) {
        throw error;
      }
    }

    await accessor.writeContainer(identifier, new RepresentationMetadata(identifier));
  }

  private sameIdentifier(left: ResourceIdentifier, right: ResourceIdentifier): boolean {
    return left.path === right.path;
  }

  private parentContainer(identifier: ResourceIdentifier): ResourceIdentifier {
    try {
      const url = new URL(identifier.path);
      if (url.pathname === '/' || url.pathname === '') {
        return { path: url.href.endsWith('/') ? url.href : `${url.href}/` };
      }
      const segments = url.pathname.replace(/\/+$/u, '').split('/');
      segments.pop();
      url.pathname = `${segments.join('/') || '/'}`.replace(/\/?$/u, '/');
      url.search = '';
      url.hash = '';
      return { path: url.href };
    } catch {
      const trimmed = identifier.path.replace(/\/+$/u, '');
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex < 0) {
        return identifier;
      }
      return { path: `${trimmed.slice(0, slashIndex + 1)}` };
    }
  }

  private async readAndCacheQuads(
    pathKey: string,
    stream: Guarded<Readable>,
    cache: BoundedReadCache,
    expectedEpoch: number,
  ): Promise<Guarded<Readable>> {
    const iterator = stream[Symbol.asyncIterator]();
    const collected: Quad[] = [];
    let bytes = 64;
    let oversized = false;

    while (true) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
      const quad = next.value as Quad;
      collected.push(quad);
      bytes += estimateQuadBytes(quad);
      if (collected.length > cache.maxEntryQuads || bytes > cache.maxEntryBytes) {
        oversized = true;
        break;
      }
    }

    if (!oversized) {
      cache.setQuads(pathKey, collected, bytes, expectedEpoch);
      return guardStream(Readable.from(collected.slice()));
    }

    // Record bypass without truncating the response stream.
    cache.setQuads(pathKey, collected, bytes, expectedEpoch);
    const passthrough = (async function* () {
      for (const quad of collected) {
        yield quad;
      }
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          break;
        }
        yield next.value;
      }
    })();
    return guardStream(Readable.from(passthrough));
  }

  private invalidateMetadataCache(identifier: ResourceIdentifier): void {
    const parent = this.parentContainer(identifier);
    this.readCache?.invalidate(identifier.path, parent.path);

    const cache = metadataRequestContext.getStore()?.metadataCache;
    if (!cache) {
      return;
    }

    const exact = identifier.path;
    const trimmed = exact.endsWith('/') ? exact.replace(/\/+$/u, '') : exact;
    const withSlash = exact.endsWith('/') ? exact : `${exact}/`;
    cache.delete(exact);
    cache.delete(trimmed);
    cache.delete(withSlash);
  }
}

function localRdfPatchTxId(
  manifest: SolidFsManifest,
  changes: Array<Pick<SolidFsChange, 'path' | 'resource' | 'sourcePath' | 'type'>>,
): string | undefined {
  if (changes.length <= 1) {
    return undefined;
  }

  const digest = createHash('sha256')
    .update(JSON.stringify({
      workspace: manifest.workspace,
      projection: manifest.projection,
      cwd: manifest.cwd,
      changes,
      nonce: randomUUID(),
    }))
    .digest('hex')
    .slice(0, 32);
  return `solidfs_tx_${digest}`;
}

function commonHttpContainer(resourcePaths: string[]): string | undefined {
  const urls: URL[] = [];
  for (const resourcePath of resourcePaths) {
    try {
      const url = new URL(resourcePath);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return undefined;
      }
      url.hash = '';
      url.search = '';
      urls.push(url);
    } catch {
      return undefined;
    }
  }
  if (urls.length === 0) {
    return undefined;
  }
  const origin = urls[0].origin;
  if (!urls.every((url) => url.origin === origin)) {
    return undefined;
  }

  const parentSegments = urls.map((url) => {
    const parts = url.pathname.replace(/\/+$/u, '').split('/').filter(Boolean);
    parts.pop();
    return parts;
  });
  const common: string[] = [];
  const first = parentSegments[0];
  for (let index = 0; index < first.length; index += 1) {
    const value = first[index];
    if (!parentSegments.every((segments) => segments[index] === value)) {
      break;
    }
    common.push(value);
  }

  const workspace = new URL(urls[0].href);
  workspace.pathname = `/${common.join('/')}${common.length > 0 ? '/' : ''}`;
  workspace.hash = '';
  workspace.search = '';
  return workspace.href;
}

function commonDirectory(filePaths: string[]): string {
  if (filePaths.length === 0) {
    return process.cwd();
  }
  const directories = filePaths.map((filePath) => path.resolve(path.dirname(filePath)).split(path.sep));
  const first = directories[0];
  const common: string[] = [];
  for (let index = 0; index < first.length; index += 1) {
    const value = first[index];
    if (!directories.every((segments) => segments[index] === value)) {
      break;
    }
    common.push(value);
  }
  const joined = common.join(path.sep);
  return joined.length > 0 ? joined : path.parse(path.resolve(filePaths[0])).root;
}

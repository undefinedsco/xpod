import {
  BadRequestHttpError, HH, PreconditionFailedHttpError, PutOperationHandler, RepresentationMetadata, ResponseDescription,
  type AuxiliaryStrategy, type ETagHandler, type OperationHandlerInput,
  type ResourceStore,
} from '@solid/community-server';
import { DataFactory } from 'n3';
import type { MixDataAccessor } from '../storage/accessors/MixDataAccessor';
import type { HierarchyLockingResourceStore } from '../storage/HierarchyLockingResourceStore';
import { STORAGE_ETAG_PATTERN, storageVersionReceipts } from '../storage/StorageVersion';

/** Preserves CSS PUT handling and returns this mutation's receipt, never a later HEAD. */
export class StoragePutOperationHandler extends PutOperationHandler {
  public constructor(
    store: ResourceStore,
    metadataStrategy: AuxiliaryStrategy,
    private readonly eTagHandler: ETagHandler,
    private readonly coldMigrationAccessor?: MixDataAccessor,
    private readonly coldMigrationStore?: HierarchyLockingResourceStore,
  ) {
    super(store, metadataStrategy);
  }

  public override async handle(input: OperationHandlerInput): Promise<ResponseDescription> {
    return storageVersionReceipts.run(new Map(), async () => {
      const operation = input.operation;
      let response: ResponseDescription;
      if (operation.body.metadata.contentType === 'application/vnd.xpod.cold-migration') {
        const tags = operation.conditions?.matchesETag;
        const version = tags?.length === 1 ? STORAGE_ETAG_PATTERN.exec(tags[0])?.[1] : undefined;
        for await (const chunk of operation.body.data) {
          if (chunk.length) throw new BadRequestHttpError('Cold migration requires an empty request body');
        }
        if (!version) throw new PreconditionFailedHttpError('Cold migration requires one strong Xpod If-Match ETag');
        if (operation.conditions?.notMatchesETag || operation.conditions?.modifiedSince || operation.conditions?.unmodifiedSince) {
          throw new BadRequestHttpError('Cold migration only accepts If-Match');
        }
        if (!this.coldMigrationAccessor || !this.coldMigrationStore) {
          throw new BadRequestHttpError('Cold migration is unavailable');
        }
        await this.coldMigrationAccessor.migrateToColdStorage(this.coldMigrationStore, operation.target, version);
        response = new ResponseDescription(204);
      } else {
        response = await super.handle(input);
      }
      const receipt = storageVersionReceipts.getStore()!.get(input.operation.target.path);
      const etag = receipt && this.eTagHandler.getETag(receipt);
      if (etag) {
        response.metadata ??= new RepresentationMetadata(input.operation.target);
        response.metadata.set(HH.terms.etag, DataFactory.literal(etag));
      }
      return response;
    });
  }
}

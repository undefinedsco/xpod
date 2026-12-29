import { PERMISSIONS } from '@solidlab/policy-engine';
import {
  ModesExtractor,
  type AccessMap,
  type IdentifierStrategy,
  type Operation,
  type ResourceSet,
} from '@solid/community-server';

/**
 * Drop-in replacement for CSS `IntermediateCreateExtractor` that guards against
 * calling `strategy.getParentContainer(key)` when `key` is already a root container.
 *
 * When a root container's metadata is missing (404), CSS adds the root container
 * to `requestedModes` with `Create` permission and then visits it again on the
 * next iteration of `distinctKeys()`. Without this guard, `BaseIdentifierStrategy`
 * throws HTTP 500 (`Cannot obtain the parent of ... because it is a root container.`).
 */
export class SafeIntermediateCreateExtractor extends ModesExtractor {
  private readonly resourceSet: ResourceSet;
  private readonly strategy: IdentifierStrategy;
  private readonly source: ModesExtractor;

  public constructor(resourceSet: ResourceSet, strategy: IdentifierStrategy, source: ModesExtractor) {
    super();
    this.resourceSet = resourceSet;
    this.strategy = strategy;
    this.source = source;
  }

  public override async canHandle(input: Operation): Promise<void> {
    return this.source.canHandle(input);
  }

  public override async handle(input: Operation): Promise<AccessMap> {
    const requestedModes = await this.source.handle(input);

    for (const key of requestedModes.distinctKeys()) {
      if (requestedModes.hasEntry(key, PERMISSIONS.Create)) {
        if (this.strategy.isRootContainer(key)) {
          continue;
        }
        // Add the `create` mode if the parent does not exist yet
        const parent = this.strategy.getParentContainer(key);
        if (!await this.resourceSet.hasResource(parent)) {
          // It is not completely clear at this point which permissions need to be available
          // on intermediate containers to create them,
          // so we stick with `create` for now.
          requestedModes.add(parent, PERMISSIONS.Create);
        }
      }
    }

    return requestedModes;
  }
}

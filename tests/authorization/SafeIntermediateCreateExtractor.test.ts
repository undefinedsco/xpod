import { describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@solidlab/policy-engine';
import {
  BaseIdentifierStrategy,
  IdentifierSetMultiMap,
  type AccessMap,
  type ModesExtractor,
  type Operation,
  type ResourceIdentifier,
  type ResourceSet,
} from '@solid/community-server';
import { SafeIntermediateCreateExtractor } from '../../src/authorization/SafeIntermediateCreateExtractor';

class TestPodIdentifierStrategy extends BaseIdentifierStrategy {
  private readonly root: string;

  public constructor(root: string) {
    super();
    this.root = root;
  }

  public override supportsIdentifier(identifier: ResourceIdentifier): boolean {
    return identifier.path.startsWith(this.root);
  }

  public override isRootContainer(identifier: ResourceIdentifier): boolean {
    return identifier.path === this.root;
  }
}

function createOperation(path: string, method = 'PUT'): Operation {
  return {
    method,
    target: { path },
    preferences: {},
    body: {} as Operation['body'],
  };
}

function createSource(modes: AccessMap): ModesExtractor {
  return {
    canHandle: vi.fn(async() => undefined),
    handle: vi.fn(async() => modes),
  } as unknown as ModesExtractor;
}

describe('SafeIntermediateCreateExtractor', () => {
  const root = 'https://pod.example/alice/';
  const dataContainer = 'https://pod.example/alice/.data/';
  const workerContainer = 'https://pod.example/alice/.data/worker/';
  const target = 'https://pod.example/alice/.data/worker/w1.ttl';

  it('skips getParentContainer when the root container is missing (404)', async() => {
    const strategy = new TestPodIdentifierStrategy(root);
    const getParentSpy = vi.spyOn(strategy, 'getParentContainer');
    const resourceSet: ResourceSet = {
      hasResource: vi.fn(async() => false),
    };
    const initialModes = new IdentifierSetMultiMap([[{ path: target }, PERMISSIONS.Create]]) as AccessMap;
    const extractor = new SafeIntermediateCreateExtractor(resourceSet, strategy, createSource(initialModes));

    const result = await extractor.handle(createOperation(target));

    expect(result.hasEntry({ path: target }, PERMISSIONS.Create)).toBe(true);
    expect(result.hasEntry({ path: workerContainer }, PERMISSIONS.Create)).toBe(true);
    expect(result.hasEntry({ path: dataContainer }, PERMISSIONS.Create)).toBe(true);
    expect(result.hasEntry({ path: root }, PERMISSIONS.Create)).toBe(true);
    expect(Array.from(result.distinctKeys(), (id: ResourceIdentifier) => id.path)).toEqual([
      target,
      workerContainer,
      dataContainer,
      root,
    ]);
    expect(getParentSpy).not.toHaveBeenCalledWith({ path: root });
  });

  it('does not throw when creating the missing root container directly', async() => {
    const strategy = new TestPodIdentifierStrategy(root);
    const getParentSpy = vi.spyOn(strategy, 'getParentContainer');
    const resourceSet: ResourceSet = {
      hasResource: vi.fn(async() => false),
    };
    const initialModes = new IdentifierSetMultiMap([[{ path: root }, PERMISSIONS.Create]]) as AccessMap;
    const extractor = new SafeIntermediateCreateExtractor(resourceSet, strategy, createSource(initialModes));

    const result = await extractor.handle(createOperation(root));

    expect(result.hasEntry({ path: root }, PERMISSIONS.Create)).toBe(true);
    expect(Array.from(result.distinctKeys(), (id: ResourceIdentifier) => id.path)).toEqual([ root ]);
    expect(getParentSpy).not.toHaveBeenCalled();
  });

  it('preserves normal non-root intermediate container derivation when the root exists', async() => {
    const strategy = new TestPodIdentifierStrategy(root);
    const existing = new Set([ root ]);
    const resourceSet: ResourceSet = {
      hasResource: vi.fn(async(identifier) => existing.has(identifier.path)),
    };
    const initialModes = new IdentifierSetMultiMap([[{ path: target }, PERMISSIONS.Create]]) as AccessMap;
    const extractor = new SafeIntermediateCreateExtractor(resourceSet, strategy, createSource(initialModes));

    const result = await extractor.handle(createOperation(target));

    expect(Array.from(result.distinctKeys(), (id: ResourceIdentifier) => id.path)).toEqual([
      target,
      workerContainer,
      dataContainer,
    ]);
    expect(result.hasEntry({ path: root }, PERMISSIONS.Create)).toBe(false);
  });

  it('leaves non-Create permissions unchanged without checking parents', async() => {
    const strategy = new TestPodIdentifierStrategy(root);
    const getParentSpy = vi.spyOn(strategy, 'getParentContainer');
    const resourceSet: ResourceSet = {
      hasResource: vi.fn(async() => false),
    };
    const initialModes = new IdentifierSetMultiMap([[{ path: target }, PERMISSIONS.Read]]) as AccessMap;
    const extractor = new SafeIntermediateCreateExtractor(resourceSet, strategy, createSource(initialModes));

    const result = await extractor.handle(createOperation(target, 'GET'));

    expect(Array.from(result.distinctKeys(), (id: ResourceIdentifier) => id.path)).toEqual([ target ]);
    expect(result.hasEntry({ path: target }, PERMISSIONS.Read)).toBe(true);
    expect(getParentSpy).not.toHaveBeenCalled();
  });

  it('delegates canHandle to the source extractor', async() => {
    const strategy = new TestPodIdentifierStrategy(root);
    const resourceSet: ResourceSet = {
      hasResource: vi.fn(async() => true),
    };
    const source = createSource(new IdentifierSetMultiMap() as AccessMap);
    const operation = createOperation(target);
    const extractor = new SafeIntermediateCreateExtractor(resourceSet, strategy, source);

    await extractor.canHandle(operation);

    expect(source.canHandle).toHaveBeenCalledWith(operation);
  });
});

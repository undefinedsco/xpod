import fs from 'node:fs';
import path from 'node:path';
import { ComponentsManager } from 'componentsjs';
import { DataFactory } from 'rdf-data-factory';
import { afterAll, describe, expect, it } from 'vitest';
import { createCssChildRuntimeConfig } from '../../src/runtime/css-process';

const MODES_EXTRACTOR = 'urn:solid-server:default:ModesExtractor';
const testDataRoot = path.resolve('.test-data/safe-intermediate-create-extractor');

afterAll(() => {
  fs.rmSync(testDataRoot, { recursive: true, force: true });
});

describe('CSS ModesExtractor is replaced by SafeIntermediateCreateExtractor', () => {
  it('instantiates SafeIntermediateCreateExtractor inside ModesExtractor in the local profile', async() => {
    const runtimeRoot = path.join(testDataRoot, 'local');
    const dataRoot = path.join(runtimeRoot, 'data');
    const identityDbPath = path.join(runtimeRoot, 'identity.sqlite');
    const rdfIndexPath = path.join(runtimeRoot, 'rdf-index.sqlite');
    fs.mkdirSync(dataRoot, { recursive: true });
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve('config/local.json'),
      runtimeRoot,
      authMode: 'acp',
      externalOidcIssuer: 'https://idp.example/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);

    const modesExtractor = await manager.instantiate<{
      source?: { constructor?: { name?: string }; resourceSet?: unknown; strategy?: unknown; source?: unknown };
    }>(MODES_EXTRACTOR, {
      variables: {
        'urn:solid-server:default:variable:baseUrl': 'http://localhost:3000/',
        'urn:solid-server:default:variable:rootFilePath': dataRoot,
        'urn:solid-server:default:variable:identityDbUrl': `sqlite:${identityDbPath}`,
        'urn:solid-server:default:variable:rdfIndexPath': rdfIndexPath,
        'urn:solid-server:default:variable:sparqlEndpoint': `sqlite:${rdfIndexPath}`,
        'urn:solid-server:default:variable:oidcIssuer': 'https://idp.example/',
        'urn:solid-server:default:variable:edition': 'local',
        'urn:solid-server:default:variable:nodeId': 'test-node',
      },
    });
    expect(modesExtractor).toBeDefined();
    expect(modesExtractor.source?.constructor?.name).toBe('SafeIntermediateCreateExtractor');
    expect(modesExtractor.source?.resourceSet).toBeDefined();
    expect(modesExtractor.source?.strategy).toBeDefined();
    expect(modesExtractor.source?.source).toBeDefined();
  }, 60_000);

  it.each([
    [ 'local', 'config/local.json' ],
    [ 'cloud', 'config/cloud.json' ],
  ])('wires SafeIntermediateCreateExtractor in the %s profile', async(name, configPath) => {
    const runtimeRoot = path.join(testDataRoot, `profile-${name}`);
    fs.mkdirSync(runtimeRoot, { recursive: true });
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve(configPath),
      runtimeRoot,
      authMode: 'acp',
      externalOidcIssuer: 'https://idp.example/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);

    expect(manager.configRegistry.getInstantiatedResource(new DataFactory().namedNode(MODES_EXTRACTOR))).toBeDefined();
    const base = JSON.parse(fs.readFileSync(path.resolve('config/xpod.base.json'), 'utf8'));
    const override = base['@graph'].find((node: Record<string, any>) => node.overrideInstance?.['@id'] === MODES_EXTRACTOR);
    expect(override?.overrideParameters?.['@type']).toBe('CachedHandler');
    expect(override?.overrideParameters?.source?.['@type']).toBe('SafeIntermediateCreateExtractor');
    expect(override?.overrideParameters?.source?.intermediateCreateResourceSet?.['@id']).toBe('urn:solid-server:default:CachedResourceSet');
    expect(override?.overrideParameters?.source?.intermediateCreateStrategy?.['@id']).toBe('urn:solid-server:default:IdentifierStrategy');
    expect(override?.overrideParameters?.source?.intermediateCreateSource?.['@id']).toBe('urn:solid-server:default:HttpModesExtractor');
  }, 60_000);
});

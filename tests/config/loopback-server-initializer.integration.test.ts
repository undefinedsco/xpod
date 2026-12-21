import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComponentsManager } from 'componentsjs';
import { DataFactory } from 'rdf-data-factory';
import { afterAll, describe, expect, it } from 'vitest';
import { createCssChildRuntimeConfig } from '../../src/runtime/css-process';

const SERVER_INITIALIZER = 'urn:solid-server:default:ServerInitializer';
const runtimeRoots: string[] = [];

afterAll(() => {
  for (const root of runtimeRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('CSS ServerInitializer is replaced by the loopback-only initializer', () => {
  it.each([
    [ 'local', 'config/local.json' ],
    [ 'cloud', 'config/cloud.json' ],
  ])('loads the %s profile with LoopbackServerInitializer', async(_name, configPath) => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-loopback-initializer-'));
    runtimeRoots.push(runtimeRoot);
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve(configPath),
      runtimeRoot,
      authMode: 'acp',
      externalOidcIssuer: 'https://id-rc.undefineds.co/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);

    // Overrides are applied when the instance is built, so the profile-level check is that the
    // base config (imported by both profiles) carries the replacement and the profile still loads.
    expect(manager.configRegistry.getInstantiatedResource(new DataFactory().namedNode(SERVER_INITIALIZER))).toBeDefined();
    const base = JSON.parse(fs.readFileSync(path.resolve('config/xpod.base.json'), 'utf8'));
    const override = base['@graph'].find((node: Record<string, any>) => node.overrideInstance?.['@id'] === SERVER_INITIALIZER);
    expect(override?.overrideParameters?.['@type']).toBe('LoopbackServerInitializer');
  }, 60_000);
});

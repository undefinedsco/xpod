import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComponentsManager } from 'componentsjs';
import { DataFactory } from 'rdf-data-factory';
import { afterAll, describe, expect, it } from 'vitest';
import { createCssChildRuntimeConfig } from '../../src/runtime/css-process';

const ERROR_HANDLER = 'urn:solid-server:default:ErrorHandler';
const runtimeRoots: string[] = [];

afterAll(() => {
  for (const root of runtimeRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('CSS ErrorHandler is wrapped by LoggingErrorHandler', () => {
  it.each([
    [ 'local', 'config/local.json' ],
    [ 'cloud', 'config/cloud.json' ],
  ])('loads the %s profile with LoggingErrorHandler override', async (_name, configPath) => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-logging-error-handler-'));
    runtimeRoots.push(runtimeRoot);
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve(configPath),
      runtimeRoot,
      authMode: 'acp',
      externalOidcIssuer: 'https://id.example/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);

    expect(manager.configRegistry.getInstantiatedResource(new DataFactory().namedNode(ERROR_HANDLER))).toBeDefined();
    const base = JSON.parse(fs.readFileSync(path.resolve('config/xpod.base.json'), 'utf8'));
    const override = base['@graph'].find((node: Record<string, any>) => node.overrideInstance?.['@id'] === ERROR_HANDLER);
    expect(override?.overrideParameters?.['@type']).toBe('LoggingErrorHandler');
    expect(override?.overrideParameters?.loggingErrorSource?.['@type']).toBe('SafeErrorHandler');
  }, 60_000);
});

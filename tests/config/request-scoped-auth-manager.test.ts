import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComponentsManager } from 'componentsjs';
import { afterAll, describe, expect, it } from 'vitest';
import { createCssChildRuntimeConfig } from '../../src/runtime/css-process';

const AUTH_MANAGER = 'urn:solidlab:policy-engine:AuthorizationManager';
const OVERRIDE_INSTANCE = 'https://linkedsoftwaredependencies.org/vocabularies/object-oriented#overrideInstance';
const OVERRIDE_PARAMETERS = 'https://linkedsoftwaredependencies.org/vocabularies/object-oriented#overrideParameters';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const CLASS_BASE = 'https://linkedsoftwaredependencies.org/bundles/npm/@undefineds.co/xpod/^0.0.0/dist/authorization/RequestScopedAuthorizationManager.jsonld#RequestScopedAuthorizationManager';

const runtimeRoots: string[] = [];

afterAll(() => {
  for (const root of runtimeRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('RequestScopedAuthorizationManager override', () => {
  it.each([
    [ 'local', 'config/local.json', 'acp' ],
    [ 'cloud', 'config/cloud.json', 'acp' ],
    [ 'local', 'config/local.json', 'acl' ],
    [ 'cloud', 'config/cloud.json', 'acl' ],
  ] as const)('wires exact parameter IRIs in %s (%s)', async (_name, configPath, authMode) => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-request-scoped-auth-'));
    runtimeRoots.push(runtimeRoot);
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve(configPath),
      runtimeRoot,
      authMode,
      externalOidcIssuer: 'https://id.example/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);

    const resources = (manager as unknown as {
      objectLoader: { resources: Record<string, { property?: Record<string, any>; properties?: Record<string, any[]> }> };
    }).objectLoader.resources;
    const override = Object.values(resources).find((resource) => resource.property?.[OVERRIDE_INSTANCE]?.value === AUTH_MANAGER);
    expect(override).toBeDefined();
    const params = override!.property![OVERRIDE_PARAMETERS] as { properties: Record<string, Array<{ value: string }>> };
    expect(params.properties[RDF_TYPE]?.map((term) => term.value)).toEqual([ CLASS_BASE ]);
    expect(params.properties[`${CLASS_BASE}_identifierStrategy`]?.map((term) => term.value)).toEqual([ 'urn:solid-server:default:IdentifierStrategy' ]);
    expect(params.properties[`${CLASS_BASE}_authStrategy`]?.map((term) => term.value)).toEqual([ 'urn:solid-server:default:AuthStrategy' ]);
    expect(params.properties[`${CLASS_BASE}_store`]?.map((term) => term.value)).toEqual([ 'urn:solid-server:default:ResourceStore' ]);
  }, 60_000);

  it('does not attach AuthorizationManager override in allow-all mode', async () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-request-scoped-auth-'));
    runtimeRoots.push(runtimeRoot);
    const runtimeConfig = createCssChildRuntimeConfig({
      configPath: path.resolve('config/local.json'),
      runtimeRoot,
      authMode: 'allow-all',
      externalOidcIssuer: 'https://id.example/',
    });
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(),
      logLevel: 'error',
      typeChecking: false,
    });
    await manager.configRegistry.register(runtimeConfig.configPath);
    const resources = (manager as unknown as {
      objectLoader: { resources: Record<string, { property?: Record<string, any> }> };
    }).objectLoader.resources;
    expect(Object.values(resources).find((resource) => resource.property?.[OVERRIDE_INSTANCE]?.value === AUTH_MANAGER)).toBeUndefined();
  }, 60_000);
});

import { describe, expect, it } from 'vitest';
import { createApiContainer, type ApiContainerConfig } from '../../../src/api/container';
import { CLOUD_EXECUTION_DEVICE_ID } from '../../../src/api/runs/CloudExecutionDevice';
import { CloudComputeMeter } from '../../../src/api/runs/CloudComputeMeter';

function config(edition: 'cloud' | 'local'): ApiContainerConfig {
  return {
    edition, port: 3001, host: '127.0.0.1', authMode: 'acp', databaseUrl: 'sqlite::memory:',
    corsOrigins: ['*'], cssTokenEndpoint: 'http://localhost/.oidc/token', rdfIndexPath: ':memory:',
    ...(edition === 'cloud' ? { sparqlEndpoint: 'postgres://user:pass@localhost:5432/xpod' } : {}),
  };
}

describe('hosted execution device registration', () => {
  it('registers the hosted device through InstalledTaskDevices and meters Cloud Runs', async () => {
    const container = createApiContainer(config('cloud'));
    try {
      const device = container.resolve('cloudExecutionDevice');
      expect(device?.deviceId).toBe(CLOUD_EXECUTION_DEVICE_ID);
      expect(container.resolve('installedTaskDevices')).toBeTruthy();
      expect(container.resolve('managedDeviceTaskService')).toBeTruthy();
      const backend = container.resolve('runExecutionBackend') as unknown as { runtimeDriver: unknown };
      expect(backend.runtimeDriver).toBeInstanceOf(CloudComputeMeter);
    } finally {
      await container.dispose();
    }
  });

  it('keeps Local editions without a hosted device or Cloud metering', async () => {
    const container = createApiContainer(config('local'));
    try {
      expect(container.resolve('cloudExecutionDevice')).toBeUndefined();
      const backend = container.resolve('runExecutionBackend') as unknown as { runtimeDriver: unknown };
      expect(backend.runtimeDriver).not.toBeInstanceOf(CloudComputeMeter);
    } finally {
      await container.dispose();
    }
  });
});

import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

/** Base error for cold storage backends that cannot serve an operation right now (mapped to HTTP 503). */
export class ColdStorageUnavailableError extends Error {}

/** Immutable bodies. Pod metadata determines which version is visible. */
export interface ColdFileObjects {
  put(resource: string, body: Readable): Promise<string>;
  get(resource: string, version: string): Promise<Readable>;
  getPresignedUrl?(resource: string, version: string, expires: number): Promise<string>;
  delete(resource: string, version: string): Promise<void>;
}

export interface ColdFileObjectSource {
  coldFileObjects?: () => ColdFileObjects;
}

export function coldFileObjectKey(resource: string, version: string): string {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(version)) {
    throw new Error('Invalid cold storage version');
  }
  return `${createHash('sha256').update(resource).digest('hex')}-${version}`;
}

interface S3ObjectClient {
  putObject(bucket: string, key: string, stream: Readable): Promise<unknown>;
  getObject(bucket: string, key: string): Promise<Readable>;
  presignedGetObject(bucket: string, key: string, expires: number): Promise<string>;
  removeObject(bucket: string, key: string): Promise<void>;
}

export class S3ColdFileObjects implements ColdFileObjects {
  public constructor(private readonly client: S3ObjectClient, private readonly bucket: string) {}

  public async put(resource: string, body: Readable): Promise<string> {
    const version = randomUUID();
    await this.client.putObject(this.bucket, this.key(resource, version), body);
    return version;
  }

  public async get(resource: string, version: string): Promise<Readable> {
    return this.client.getObject(this.bucket, this.key(resource, version));
  }

  public async delete(resource: string, version: string): Promise<void> {
    await this.client.removeObject(this.bucket, this.key(resource, version));
  }

  public async getPresignedUrl(resource: string, version: string, expires: number): Promise<string> {
    return this.client.presignedGetObject(this.bucket, this.key(resource, version), expires);
  }

  private key(resource: string, version: string): string {
    return `_xpod/cold-files/v1/${coldFileObjectKey(resource, version)}`;
  }
}

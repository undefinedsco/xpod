import { expect, test } from 'bun:test';
import { mkdir, readFile, readdir, rmdir } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { ColdDiskObjects } from '../../src/storage/accessors/ColdDiskObjects';

const resource = 'https://pod.example/alice/photos/photo.png';
const mountedPath = process.env.XPOD_TEST_COLD_DISK_MOUNT;

test('rejects a directory which is not a dedicated cold mount', async () => {
  await expect(new ColdDiskObjects('/').put(resource, Readable.from(['file']))).rejects.toThrow();
});

if (mountedPath) test('mounted disk keeps committed versions through failed writes', async () => {
  const mount = mountedPath;
  const objects = new ColdDiskObjects(mount);
  const unmounted = `${mount}/unmounted-${process.pid}`;
  await mkdir(unmounted);
  try {
    const fallback = new ColdDiskObjects(unmounted);
    await expect(fallback.put(resource, Readable.from(['file']))).rejects.toThrow('mount is unavailable');
    expect(await readdir(unmounted)).toEqual([]);
  } finally {
    await rmdir(unmounted);
  }
  const initialFiles = await readdir(mount);
  const oldVersion = await objects.put(resource, Readable.from(['old']));
  let newVersion: string | undefined;
  try {
    const failedBody = Readable.from((async function*(): AsyncGenerator<string> {
      yield 'partial';
      throw new Error('interrupted upload');
    })());
    await expect(objects.put(resource, failedBody)).rejects.toThrow('interrupted upload');
    expect((await readdir(mount)).some((entry) => entry.startsWith('.pending-'))).toBe(false);
    const oldContents = await text(await objects.get(resource, oldVersion));
    expect(oldContents).toBe('old');

    newVersion = await objects.put(resource, Readable.from(['new']));
    const newContents = await text(await objects.get(resource, newVersion));
    expect(newContents).toBe('new');
    await expect(objects.get('https://pod.example/bob/photos/photo.png', oldVersion)).rejects.toThrow();
    const files = (await readdir(mount)).filter((file) => !initialFiles.includes(file));
    expect(files).toHaveLength(2);
    const contents = await Promise.all(files.map((file) => readFile(`${mount}/${file}`, 'utf8')));
    expect(contents.sort()).toEqual(['new', 'old']);
  } finally {
    await objects.delete(resource, oldVersion);
    if (newVersion) await objects.delete(resource, newVersion);
  }
  expect((await readdir(mount)).sort()).toEqual(initialFiles.sort());
});

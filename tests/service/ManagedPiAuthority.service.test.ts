import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { ManagedRunPodBindings, openManagedRunPodAuthority } from '../../src/api/runs/ManagedRunPodBindings';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const owner = 'https://id.example.test/owner#me';
const other = 'https://id.example.test/other#me';
const cloudPod = 'https://pod.example.test/owner/';
const secondPod = 'https://pod.example.test/second/';
const directory = path.resolve('.test-data/managed-run-authority');

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  await mkdir(directory, { recursive: true });
  return await mkdtemp(path.join(directory, 'bindings-'));
}

const authorityKey = (deviceId: string, cloud = 'https://cloud.example.test', origin = 'https://mini.example.test') =>
  JSON.stringify([deviceId, cloud, origin]);

it('admits only a fresh snapshot and keeps the exact committed binding usable without a Cloud deadline', async () => {
  const root = await scratch();
  const db = getSqliteRuntime().openDatabase(path.join(root, 'bindings.sqlite'));
  let now = 1_800_000_000_000;
  const cache = new ManagedRunPodBindings(db, 'fixture-device', () => now);
  try {
    // Nothing has been confirmed yet: an empty table is not an approval.
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, cloudPod)).toBeUndefined();

    cache.update([{ id: 'pairing-one', webId: owner, podIri: cloudPod }]);
    expect(cache.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
    // Exact owner and exact Pod only, for both questions.
    expect(cache.resolveAdmission(other, cloudPod)).toBeUndefined();
    expect(cache.resolveAdmission(owner, secondPod)).toBeUndefined();
    expect(cache.resolveKnown(other, cloudPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, secondPod)).toBeUndefined();
    // Absent selected Pod never falls back to the owner's only binding.
    expect(cache.resolveAdmission(owner, undefined)).toBeUndefined();
    expect(cache.resolveKnown(owner, undefined)).toBeUndefined();

    // New work stops being admitted as soon as the snapshot is stale, while the
    // exact binding this installation already committed under stays known.
    now += 60_000;
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);

    // Cloud silence is not revocation: an arbitrarily long outage must not drop an
    // already committed exact binding. Recovery is gated by the recorded enrollment
    // and the active exact grant at each consumer, not by a wall-clock deadline.
    now += 15 * 60_000;
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    now += 24 * 60 * 60_000;
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    // ... and it still never admits anything by itself.
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();

    // A backwards clock cannot make an old snapshot current, but it also cannot
    // erase the persisted binding or turn it into an admission.
    now -= 25 * 60 * 60_000;
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    now += 25 * 60 * 60_000;

    // A fresh confirmed snapshot re-admits that exact scope only.
    cache.update([{ id: 'pairing-two', webId: owner, podIri: secondPod }]);
    expect(cache.resolveAdmission(owner, secondPod)).toBe(secondPod);
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();

    // An authoritative snapshot without the binding removes both questions: Cloud
    // does not have to rely on a timer to revoke an installation's ownership.
    cache.update([]);
    expect(cache.resolveAdmission(owner, secondPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, cloudPod)).toBeUndefined();
    expect(cache.resolveKnown(owner, secondPod)).toBeUndefined();

    // The next confirmation restores admission (and the known row) again.
    cache.update([{ id: 'pairing-three', webId: owner, podIri: cloudPod }]);
    expect(cache.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('never restores admission from persisted rows while keeping an already committed binding after a restart', async () => {
  const root = await scratch();
  const settings = {
    storageRoot: root, deviceId: 'fixture-device',
    cloudApiEndpoint: 'https://cloud.example.test', origin: 'https://mini.example.test',
    local: async () => undefined,
  };
  let authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>> | undefined;
  try {
    authority = await openManagedRunPodAuthority(settings);
  } finally {
    await authority?.close();
  }
  // A fresh database with no record is not an approval either.
  authority = await openManagedRunPodAuthority(settings);
  try {
    expect(await authority.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(await authority.resolveKnown(owner, cloudPod)).toBeUndefined();
    authority.update([{ id: 'pairing-one', webId: owner, podIri: cloudPod }]);
    expect(await authority.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
  } finally {
    await authority.close();
  }

  const db = getSqliteRuntime().openDatabase(path.join(root, 'managed-native-runs', 'pod-bindings.sqlite'));
  try {
    const restarted = new ManagedRunPodBindings(db, authorityKey(settings.deviceId));
    // A restart proves what this installation used to own, not what Cloud confirms now.
    expect(restarted.resolveAdmission(owner, cloudPod)).toBeUndefined();
    expect(restarted.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(restarted.resolveKnown(other, cloudPod)).toBeUndefined();
    // A different deployment or installation cannot read this device's binding.
    expect(new ManagedRunPodBindings(db, authorityKey('other-device')).resolveKnown(owner, cloudPod)).toBeUndefined();
    expect(new ManagedRunPodBindings(db, authorityKey(settings.deviceId, 'https://other-cloud.example.test'))
      .resolveKnown(owner, cloudPod)).toBeUndefined();
    expect(new ManagedRunPodBindings(db, authorityKey(settings.deviceId, settings.cloudApiEndpoint,
      'https://other-mini.example.test')).resolveKnown(owner, cloudPod)).toBeUndefined();

    // Delayed availability: the accepted attempt may only be reachable long after
    // the previous process stopped, and that is exactly what must keep working.
    const muchLater = new ManagedRunPodBindings(db, authorityKey(settings.deviceId),
      () => Date.now() + 16 * 60_000);
    expect(muchLater.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(muchLater.resolveAdmission(owner, cloudPod)).toBeUndefined();

    // Only a fresh confirmed snapshot (re)opens new work.
    restarted.update([{ id: 'pairing-one', webId: owner, podIri: cloudPod }]);
    expect(restarted.resolveAdmission(owner, cloudPod)).toBe(cloudPod);
    // An explicit removal in that same snapshot closes recovery as well.
    restarted.update([]);
    expect(restarted.resolveKnown(owner, cloudPod)).toBeUndefined();
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves an existing database written by the previous snapshot schema', async () => {
  const root = await scratch();
  const file = path.join(root, 'pod-bindings.sqlite');
  const legacy = getSqliteRuntime().openDatabase(file);
  try {
    // The exact schema shipped by the earlier candidate, including its snapshot
    // table. Opening it must not fail or discard the confirmed binding rows.
    legacy.exec(`
      CREATE TABLE managed_run_pod_bindings (
        authority TEXT NOT NULL, pairing_id TEXT NOT NULL, web_id TEXT NOT NULL, pod_iri TEXT NOT NULL,
        PRIMARY KEY (authority, web_id, pod_iri)
      );
      CREATE TABLE managed_run_pod_snapshot (
        authority TEXT PRIMARY KEY, refreshed_at INTEGER NOT NULL
      );
    `);
    legacy.prepare('INSERT INTO managed_run_pod_bindings VALUES (?, ?, ?, ?)')
      .run(authorityKey('fixture-device'), 'legacy-pairing', owner, cloudPod);
    legacy.prepare('INSERT INTO managed_run_pod_snapshot VALUES (?, ?)')
      .run(authorityKey('fixture-device'), 1_800_000_000_000);
  } finally {
    legacy.close();
  }
  const db = getSqliteRuntime().openDatabase(file);
  try {
    const cache = new ManagedRunPodBindings(db, authorityKey('fixture-device'));
    // The old row still identifies the exact owner/Pod this installation committed
    // under, and the old snapshot time cannot resurrect new-work admission.
    expect(cache.resolveKnown(owner, cloudPod)).toBe(cloudPod);
    expect(cache.resolveAdmission(owner, cloudPod)).toBeUndefined();
    // The previous table is left in place rather than rewritten or dropped.
    expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_run_pod_snapshot'`).get())
      .toBeDefined();
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps one live writer per installation authority', async () => {
  const root = await scratch();
  const settings = {
    storageRoot: root, deviceId: 'fixture-device',
    cloudApiEndpoint: 'https://cloud.example.test', origin: 'https://mini.example.test',
    local: async () => undefined,
  };
  const authority = await openManagedRunPodAuthority(settings);
  try {
    await expect(openManagedRunPodAuthority(settings)).rejects.toThrow(/owned by another writer/u);
  } finally {
    await authority.close();
    // Closing twice is safe: the runtime and its host may both stop the authority.
    await authority.close();
    await rm(root, { recursive: true, force: true });
  }
});

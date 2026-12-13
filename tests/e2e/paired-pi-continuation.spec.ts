import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Route } from '@playwright/test';

/**
 * A Pi continuation opened from its Pod link carries no device route: the Pod
 * metadata only names the target device, thread, workspace and runner. The
 * browser must therefore discover exactly one verified provider for that
 * device and let that provider prove its exact accepted predecessor before the
 * private body leaves the origin. Any failure keeps the text in the browser.
 */
test('sends a paired Pi continuation only after the discovered device proves its predecessor', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const base = path.resolve('.test-data/paired-pi-continuation');
  await mkdir(base, { recursive: true });
  const fixture = await mkdtemp(path.join(base, 'browser-'));
  const miniOrigin = 'https://paired-mini.example';
  const pairingId = 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b71';
  const deviceId = 'paired-mini';
  const runId = 'chat/default/2026/11/26/runs.ttl#paired_original';
  const privateInput = 'Private paired Pi continuation input';
  const deviceCatalog = { deviceId, continuesPi: true, executors: [] };
  let bundle: Buffer;
  let origin = '';
  let podIri = '';
  let localCatalogDuplicate = false;
  let checkStatus = 204;
  let dispatchStatus = 200;
  let checks = 0;
  const checkedBodies: unknown[] = [];
  const pending: Record<string, unknown>[] = [];
  const dispatches: Record<string, unknown>[] = [];
  const continuation = () => ({ continuation: {
    runId, targetDeviceId: deviceId,
    projection: { thread: `${podIri}.data/chat/default/index.ttl#thread_original`, workspace: podIri, runner: 'pi:pi' },
  } });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/fixture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(bundle);
      return;
    }
    if (url.pathname === '/api/tasks/execution') {
      const pod = String(request.headers['x-xpod-pod-url'] ?? '');
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ execution: localCatalogDuplicate && pod ? { ...deviceCatalog, piWorkspace: pod } : {} }));
      return;
    }
    if (url.pathname === '/v1/runs/device-pairings') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ candidates: [], pairings: [
        { id: pairingId, deviceId, confirmed: true, origin: miniOrigin },
      ] }));
      return;
    }
    if (url.pathname === `/v1/runs/${encodeURIComponent(runId)}/continuation`) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(continuation()));
      return;
    }
    if (url.pathname === '/v1/runs/pending') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      pending.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === '/v1/runs/dispatch') {
      // The origin must never dispatch a paired continuation to itself.
      response.writeHead(418).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/fixture.js"></script>');
  });
  const remoteRoute = async (route: Route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': new URL(origin).origin,
      'access-control-allow-headers': 'X-Xpod-Pod-Url, Content-Type, Authorization',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/tasks/execution') {
      await route.fulfill({ status: 200, headers, json: {
        execution: { ...deviceCatalog, piWorkspace: podIri },
      } });
      return;
    }
    if (pathname === '/v1/runs/continuation-check') {
      checks += 1;
      checkedBodies.push(request.postDataJSON());
      await route.fulfill({ status: checkStatus, headers, body: '' });
      return;
    }
    if (pathname === '/v1/runs/dispatch') {
      const input = request.postDataJSON() as Record<string, unknown>;
      dispatches.push(input);
      await route.fulfill({ status: dispatchStatus, headers, json: dispatchStatus === 200 ? {
        requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId, attemptId: 'paired-pi-attempt',
      } : {} });
      return;
    }
    await route.fulfill({ status: 404, headers, body: '' });
  };
  try {
    const entry = path.join(fixture, 'fixture.tsx');
    await writeFile(entry, `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DeviceRunComposer } from ${JSON.stringify(path.resolve('ui/src/pages/tasks/DeviceRunComposer.tsx'))};
import { withRequestPodAuthorization } from ${JSON.stringify(path.resolve('ui/src/auth/session-request-credential.ts'))};
const podIri = new URL('/owner/', location.href).href;
const webId = new URL('profile/card#me', podIri).href;
const fixtureFetch = (input, init) => fetch(input, init);
const requestPodAuthorization = async () => 'Bearer fixture-only';
const runtime = { webId, currentPod: { podUrl: podIri, webId }, transportFetch: fixtureFetch, requestPodAuthorization,
  fetch: withRequestPodAuthorization(fixtureFetch, requestPodAuthorization, fixtureFetch, location.origin) };
document.documentElement.dataset.fixture = 'loaded';
createRoot(document.querySelector('#root')).render(
  <DeviceRunComposer runtime={runtime} podIri={podIri} webId={webId}
    continuationRunId={new URLSearchParams(location.search).get('continue') ?? undefined} />,
);
`);
    const output = path.join(fixture, 'fixture.js');
    await promisify(execFile)('bun', ['build', entry, '--target=browser', '--format=esm', '--outfile', output]);
    bundle = await readFile(output);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not listen');
    origin = `http://127.0.0.1:${address.port}/`;
    podIri = `${origin}owner/`;
    const link = `${origin}?continue=${encodeURIComponent(runId)}`;
    const browserErrors: string[] = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    await page.route(`${miniOrigin}/**`, remoteRoute);
    const script = page.waitForResponse(response => new URL(response.url()).pathname === '/fixture.js', { timeout: 8_000 });
    expect((await page.goto(link))?.ok()).toBe(true);
    expect((await script).ok()).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-fixture', 'loaded');
    await expect(page.getByText('在 paired-mini 继续 Pi 会话')).toBeVisible();
    await expect(page.getByText('执行设备 paired-mini', { exact: true })).toBeVisible();
    await expect(page.getByText('等待原设备')).toHaveCount(0);
    expect(checks).toBe(0);

    const stored = () => page.evaluate(() => new Promise<{
      body?: string; attemptId?: string; locateDevice?: string; pairing?: { id: string; origin: string };
    }[]>((resolve, reject) => {
      const request = indexedDB.open('xpod-device-runs', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const values = db.transaction('runs').objectStore('runs').getAll();
        values.onsuccess = () => resolve(values.result);
        values.onerror = () => reject(values.error);
        db.close();
      };
    }));
    const dispatch = async () => {
      await page.getByLabel('任务内容').fill(privateInput);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };

    // The provider answers that this exact predecessor is not established here.
    checkStatus = 404;
    await dispatch();
    await expect.poll(() => checks).toBe(1);
    await expect(page.getByLabel('浏览器送达记录')).toContainText('待送达');
    expect(dispatches).toEqual([]);
    expect(pending).toHaveLength(1);
    expect(pending[0]).not.toHaveProperty('body');
    expect(pending[0]).not.toHaveProperty('pairing');
    expect(pending[0]).toMatchObject({ targetDeviceId: deviceId, projection: { continueFrom: runId, runner: 'pi:pi' } });
    expect(checkedBodies[0]).toEqual(pending[0]);
    expect(JSON.stringify(checkedBodies[0])).not.toContain(privateInput);
    expect((await stored()).map(row => row.body)).toEqual([privateInput]);

    // A local catalog claiming the same device id makes the route ambiguous.
    checkStatus = 204;
    localCatalogDuplicate = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(400);
    expect(checks).toBe(1);
    expect(dispatches).toEqual([]);
    expect((await stored()).map(row => row.body)).toEqual([privateInput]);

    localCatalogDuplicate = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => dispatches.length).toBe(1);
    await expect.poll(async () => (await stored())[0]?.attemptId).toBe('paired-pi-attempt');
    expect(checks).toBe(2);
    expect(checkedBodies[1]).toEqual(pending[0]);
    expect(dispatches[0]).toEqual({ ...pending[0], body: privateInput });
    const [settled] = await stored() as { body?: string; attemptId?: string; locateDevice?: string;
      pairing?: { id: string; origin: string } }[];
    expect(settled).toMatchObject({ attemptId: 'paired-pi-attempt' });
    expect(settled).not.toHaveProperty('body');
    // The verified route is pinned in this browser only; the Pod record stays bodyless and routeless.
    expect(settled).not.toHaveProperty('locateDevice');
    expect(settled.pairing).toEqual({ id: pairingId, origin: miniOrigin });
    expect(pending[0]).not.toHaveProperty('pairing');
    const privateStorage = await page.evaluate(() => Object.values(localStorage).join('\n') + Object.values(sessionStorage).join('\n'));
    expect(privateStorage).not.toContain(privateInput);
    await expect(page.getByLabel('浏览器送达记录')).toContainText('设备已接收');
    expect(browserErrors).toEqual([]);

    // A fresh browser must repeat the proof instead of trusting a stored route.
    const independent = await browser.newContext();
    await independent.route(`${miniOrigin}/**`, remoteRoute);
    try {
      const second = await independent.newPage();
      dispatches.length = 0;
      await second.goto(link);
      await expect(second.getByText('在 paired-mini 继续 Pi 会话')).toBeVisible();
      // The route is pinned, yet the receipt is lost: the body stays local.
      dispatchStatus = 502;
      await second.getByLabel('任务内容').fill(privateInput);
      await second.getByRole('button', { name: '发送', exact: true }).click();
      await expect.poll(() => dispatches.length).toBe(1);
      await expect(second.getByLabel('浏览器送达记录')).toContainText('待送达');
      const pinned = () => second.evaluate(() => new Promise<{ body?: string; pairing?: unknown }[]>((resolve, reject) => {
        const request = indexedDB.open('xpod-device-runs', 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const values = db.transaction('runs').objectStore('runs').getAll();
          values.onsuccess = () => resolve(values.result);
          values.onerror = () => reject(values.error);
          db.close();
        };
      }));
      expect((await pinned()).map(row => [row.body, row.pairing !== undefined])).toEqual([[privateInput, true]]);

      // Once the recorded grant is revoked, the pinned route must not be retried
      // blindly, and the text must never fall back to another candidate.
      checkStatus = 404;
      dispatchStatus = 200;
      await second.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => checks).toBe(4);
      await second.waitForTimeout(300);
      expect(dispatches).toHaveLength(1);
      await expect(second.getByLabel('浏览器送达记录')).toContainText('待送达');
      expect((await pinned()).map(row => row.body)).toEqual([privateInput]);
    } finally {
      await independent.close();
    }
  } finally {
    if (server.listening) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    await rm(fixture, { recursive: true, force: true });
  }
});

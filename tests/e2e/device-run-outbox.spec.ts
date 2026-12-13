import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Route } from '@playwright/test';

test('keeps the private browser input across reload and clears it only on the matched device receipt', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const base = path.resolve('.test-data/browser-run-outbox');
  await mkdir(base, { recursive: true });
  const fixture = await mkdtemp(path.join(base, 'browser-'));
  let device: string | undefined = 'mini';
  let continuesPi = true;
  let loseReply = true;
  let wrongReceipt = false;
  let discoveryRequests = 0;
  let podReachable = true;
  let podRequestsWaiting = 0;
  let pairingsEnabled = false;
  let activePairing: { id: string; deviceId: string; confirmed: boolean; origin?: string } | undefined;
  let foreignPairingReads = 0;
  const executionReadPods: string[] = [];
  const foreignRemoteAttempts: { pathname: string; pod: string }[] = [];
  const originalPairingId = 'd045ef09-77b0-4fe4-8e13-363e6ab1ea63';
  const miniOrigin = 'https://registered-mini.example';
  const pairedDeliveries: Record<string, unknown>[] = [];
  const checkedContinuations: Record<string, unknown>[] = [];
  const localContinuationChecks: Record<string, unknown>[] = [];
  const continuationAuthorization: { runId: string; usedGatewayCredential: boolean }[] = [];
  let nativeSessionAvailable = true;
  let dropNativeReply = false;
  const schedules: unknown[] = [];
  const pairingRequests: Record<string, unknown>[] = [];
  const metadata: Record<string, unknown>[] = [];
  const deliveries: Record<string, unknown>[] = [];
  const accepted = new Set<unknown>();
  const savedReports = new Map<string, { id: string; summary: string }>();
  let reportWrites = 0;
  let deliverable: Buffer | undefined;
  let deliverableWrites = 0;
  let loseReportReadback = true;
  let bundle: Buffer;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/fixture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(bundle);
      return;
    }
    // Shared across independent browser contexts. The Pod integration suite
    // exercises the same report operations against the actual RDF store.
    if (url.pathname === '/owner/reports/selected.md') {
      if (request.method === 'PUT') {
        deliverableWrites++;
        if (request.headers['if-none-match'] !== '*') return void response.writeHead(428).end();
        if (deliverable) return void response.writeHead(412).end();
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        deliverable = Buffer.concat(chunks);
        response.writeHead(201).end();
      } else {
        response.writeHead(deliverable ? 200 : 404).end(deliverable);
      }
      return;
    }
    if (url.pathname === '/fixture/owner/reports') {
      if (request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const row = JSON.parse(Buffer.concat(chunks).toString()) as { id: string; summary: string };
        reportWrites++;
        savedReports.set(row.id, row);
        response.writeHead(204).end();
        return;
      }
      if (url.searchParams.has('confirm') && loseReportReadback) {
        loseReportReadback = false;
        response.writeHead(503).end();
        return;
      }
      const id = url.searchParams.get('id');
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(id ? savedReports.get(id) ?? null : [...savedReports.values()]));
      return;
    }
    if (pairingsEnabled && url.pathname === '/v1/runs/device-pairings') {
      // RunDevicePairingHandler derives this list from the authenticated WebID
      // and the verified owner Pod; a request for any other Pod root sees none
      // of the owner's pairings or registered-device candidates.
      const requestedPod = request.headers['x-xpod-pod-url'];
      if (requestedPod !== `http://${request.headers.host}/owner/`) {
        foreignPairingReads++;
        if (request.method === 'POST') {
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'Select an owned Pod with a Solid session' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ pairings: [], candidates: [] }));
        return;
      }
      if (request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const input = JSON.parse(Buffer.concat(chunks).toString());
        pairingRequests.push(input);
        activePairing = { id: originalPairingId, deviceId: input.deviceId, confirmed: false };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ pairings: activePairing ? [activePairing] : [],
        candidates: activePairing ? [] : [{ deviceId: 'managed-mini', label: 'Mini' }] }));
      return;
    }
    if (url.pathname === '/api/tasks/execution') {
      discoveryRequests += 1;
      executionReadPods.push(String(request.headers['x-xpod-pod-url'] ?? ''));
      response.writeHead(device ? 200 : 503, { 'Content-Type': 'application/json' });
      const pod = request.headers['x-xpod-pod-url'];
      response.end(JSON.stringify(device && pod ? { execution: {
        deviceId: device, piWorkspace: pod, continuesPi, executors: [],
      } } : {}));
      return;
    }
    const continuation = /^\/v1\/runs\/([^/]+)\/continuation$/u.exec(url.pathname);
    if (continuation) {
      const run = metadata.find(item => item.runId === decodeURIComponent(continuation[1]));
      const pod = request.headers['x-xpod-pod-url'];
      if (!run || pod !== `http://${request.headers.host}/owner/`) {
        response.writeHead(403).end();
        return;
      }
      const usedGatewayCredential = request.headers.authorization === 'Bearer fixture-only';
      continuationAuthorization.push({ runId: String(run.runId), usedGatewayCredential });
      if (!usedGatewayCredential) {
        response.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'service_access_missing' }));
        return;
      }
      const { thread, workspace, runner } = run.projection as { thread: string; workspace: string; runner: string };
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ continuation: {
        runId: run.runId, targetDeviceId: run.targetDeviceId, projection: { thread, workspace, runner },
      } }));
      return;
    }
    if (url.pathname === '/v1/runs/continuation-check') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString());
      expect(input).not.toHaveProperty('body');
      localContinuationChecks.push(input);
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === '/v1/runs/pending' || url.pathname === '/v1/runs/dispatch') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname.endsWith('/pending')) {
        if (!podReachable) {
          podRequestsWaiting += 1;
          response.on('close', () => { podRequestsWaiting -= 1; });
          return;
        }
        metadata.push(input);
        response.writeHead(204).end();
      } else {
        deliveries.push(input);
        accepted.add(input.requestId);
        const unavailable = loseReply;
        loseReply = false;
        response.writeHead(unavailable ? 502 : 200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          requestId: input.requestId, runId: input.runId,
          targetDeviceId: wrongReceipt ? 'another-device' : 'mini', attemptId: 'committed-attempt',
        }));
      }
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/fixture.js"></script>');
  });
  try {
    const entry = path.join(fixture, 'fixture.tsx');
    await writeFile(entry, `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DeviceRunComposer } from ${JSON.stringify(path.resolve('ui/src/pages/tasks/DeviceRunComposer.tsx'))};
import { withRequestPodAuthorization } from ${JSON.stringify(path.resolve('ui/src/auth/session-request-credential.ts'))};
const account = new URLSearchParams(location.search).get('account') === 'other' ? 'other' : 'owner';
const podIri = new URL('/' + account + '/', location.href).href;
const webId = new URL('profile/card#me', podIri).href;
const continuationRunId = new URLSearchParams(location.search).get('continue') ?? undefined;
const fixtureFetch = (input, init) => fetch(input, init);
const requestPodAuthorization = async () => 'Bearer fixture-only';
const reportsUrl = '/fixture/' + account + '/reports';
async function readReports(id, confirm = false) {
  const url = new URL(reportsUrl, location.href);
  if (id) url.searchParams.set('id', id);
  if (confirm) url.searchParams.set('confirm', '1');
  const response = await fetch(url);
  if (!response.ok) throw new Error('Fixture readback unavailable');
  return response.json();
}
const database = {
  resolveRowIri: (_, row) => new URL(row.id, new URL('.data/', podIri)).href,
  findByResource: (_, id) => readReports(id),
  findById: (_, id) => readReports(id, true),
  insert: () => ({ values: row => ({ async execute() {
    const response = await fetch(reportsUrl, { method: 'POST', body: JSON.stringify(row) });
    if (!response.ok) throw new Error('Fixture insert failed');
  } }) }),
  select: () => ({ from: () => ({ where: () => readReports() }) }),
};
const runtime = { webId, currentPod: { podUrl: podIri, webId, database }, transportFetch: fixtureFetch, requestPodAuthorization,
  fetch: withRequestPodAuthorization(fixtureFetch, requestPodAuthorization, fixtureFetch, location.origin) };
document.documentElement.dataset.fixture = 'loaded';
createRoot(document.querySelector('#root')).render(
  <DeviceRunComposer runtime={runtime} podIri={podIri} webId={webId} continuationRunId={continuationRunId} />,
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
    const origin = `http://127.0.0.1:${address.port}/`;
    const browserErrors: string[] = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('requestfailed', request => browserErrors.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
    page.on('console', message => { if (message.type() === 'error') browserErrors.push(message.text()); });
    const script = page.waitForResponse(response => new URL(response.url()).pathname === '/fixture.js', { timeout: 8_000 });
    expect((await page.goto(origin))?.ok()).toBe(true);
    expect((await script).ok()).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-fixture', 'loaded');
    expect(await page.evaluate(() => [window.isSecureContext, typeof crypto.randomUUID, typeof indexedDB])).toEqual([true, 'function', 'object']);
    await expect.poll(async () => ({
      requested: discoveryRequests > 0,
      errors: browserErrors,
      text: await page.locator('body').innerText(),
    })).toEqual({ requested: true, errors: [], text: '发送到执行设备' });
    await expect(page.getByRole('button', { name: '发送到执行设备' })).toBeVisible();
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await page.getByLabel('工作区和执行器').selectOption({ label: `${origin}owner/ · Pi` });
    const privateInput = 'Private input retained until this exact receipt';
    await page.getByLabel('任务内容').fill(privateInput);
    device = undefined;
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByLabel('浏览器送达记录')).toContainText('待送达 · Pod 已有记录');
    expect(metadata).toHaveLength(1);
    expect(metadata[0]).toMatchObject({ projection: { runner: 'pi:pi', workspace: `${origin}owner/` } });
    expect(metadata[0]).not.toHaveProperty('body');
    expect(deliveries).toHaveLength(0);

    const storedInputs = () => page.evaluate(() => new Promise<string[]>((resolve, reject) => {
      const request = indexedDB.open('xpod-device-runs', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('runs');
        const values = transaction.objectStore('runs').getAll();
        values.onsuccess = () => resolve(values.result.flatMap(value => typeof value.body === 'string' ? [value.body] : []));
        values.onerror = () => reject(values.error);
        transaction.oncomplete = () => db.close();
      };
    }));
    await page.reload();
    await page.getByRole('button', { name: '待送达 1' }).click();
    expect(await storedInputs()).toEqual([privateInput]);

    const before = discoveryRequests;
    device = 'replacement';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => discoveryRequests).toBeGreaterThan(before);
    await expect(page.getByText('执行设备 replacement')).toBeVisible();
    expect(deliveries).toHaveLength(0);

    device = 'mini';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => deliveries.length).toBe(1);
    expect(await storedInputs()).toEqual([privateInput]);

    wrongReceipt = true;
    await page.getByRole('button', { name: '重试送达' }).click();
    await expect.poll(() => deliveries.length).toBe(2);
    await expect(page.getByLabel('浏览器送达记录')).toContainText('待送达');
    expect(await storedInputs()).toEqual([privateInput]);

    wrongReceipt = false;
    await page.getByRole('button', { name: '重试送达' }).click();
    await expect(page.getByLabel('浏览器送达记录')).toContainText('设备已接收');
    expect(await storedInputs()).toEqual([]);
    expect(deliveries).toHaveLength(3);
    expect(accepted.size).toBe(1);
    expect(deliveries).toEqual(Array(3).fill({ ...metadata[0], body: privateInput }));

    podReachable = false;
    continuesPi = false;
    await page.getByRole('button', { name: '继续此会话' }).click();
    await expect(page.getByText('在 mini 继续 Pi 会话')).toBeVisible();
    const followup = 'Next turn during a stalled Pod write';
    await page.getByLabel('任务内容').fill(followup);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => podRequestsWaiting).toBe(1);
    expect(await storedInputs()).toEqual([followup]);
    expect(deliveries).toHaveLength(3);

    continuesPi = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByLabel('浏览器送达记录')).toContainText('设备已接收 · Pod 待同步', { timeout: 12_000 });
    expect(podRequestsWaiting).toBe(1);
    expect(await storedInputs()).toEqual([]);
    expect(accepted.size).toBe(2);
    expect(deliveries).toHaveLength(4);
    expect(deliveries[3]).toMatchObject({
      body: followup, targetDeviceId: 'mini',
      projection: { thread: (metadata[0].projection as { thread: string }).thread, continueFrom: metadata[0].runId },
    });
    expect(deliveries[3].projection).not.toHaveProperty('createThread');
    expect(metadata).toHaveLength(1);

    podReachable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => metadata.length, { timeout: 10_000 }).toBe(2);
    expect(deliveries).toHaveLength(4);
    expect(metadata[1]).not.toHaveProperty('body');

    await page.goto(new URL('?account=other', origin).href);
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await expect(page.getByLabel('浏览器送达记录')).toHaveCount(0);

    // A second browser origin represents mini, whose route is supplied by Cloud.
    let pairedCatalogReads = 0;
    const routeMini = async (route: Route) => {
      const request = route.request();
      const headers = {
        'access-control-allow-origin': new URL(origin).origin,
        'access-control-allow-headers': 'X-Xpod-Pod-Url, Content-Type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      };
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const pod = request.headers()['x-xpod-pod-url'];
      if (pod !== `${origin}owner/`) {
        // The real mini only admits the owner Pod binding it confirmed. A foreign
        // Pod must be refused here rather than silently served the owner's route.
        foreignRemoteAttempts.push({ pathname: new URL(request.url()).pathname, pod: String(pod) });
        await route.fulfill({ status: 403, headers, body: '' });
        return;
      }
      expect(pod).toBe(`${origin}owner/`);
      expect(request.headers().authorization).not.toBe('Bearer fixture-only');
      if (new URL(request.url()).pathname === '/api/tasks/execution') {
        pairedCatalogReads += 1;
        await route.fulfill({ status: 200, headers, json: { execution: {
          deviceId: 'managed-mini', acceptsManagedSchedules: true, workspaces: [{ runner: 'acp:claude', workspace: `${origin}owner/project/` }],
          executors: [{ runner: 'acp:claude', label: 'Claude Code', sessionRestore: 'load' }],
        } } });
        return;
      }
      if (new URL(request.url()).pathname === '/api/tasks') {
        schedules.push(request.postDataJSON());
        await route.fulfill({ status: 200, headers, json: { task: { id: 'paired-test-task' } } });
        return;
      }
      if (new URL(request.url()).pathname === '/v1/runs/continuation-check') {
        const input = request.postDataJSON();
        expect(input).not.toHaveProperty('body');
        checkedContinuations.push(input);
        await route.fulfill({ status: nativeSessionAvailable ? 204 : 404, headers });
        return;
      }
      expect(new URL(request.url()).pathname).toBe('/v1/runs/dispatch');
      const input = request.postDataJSON();
      pairedDeliveries.push(input);
      const accepted = pairedDeliveries.length > 1 && !dropNativeReply;
      dropNativeReply = false;
      await route.fulfill({ status: accepted ? 200 : 502, headers, json: accepted ? {
        requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId, attemptId: 'paired-attempt',
      } : {} });
    };
    await page.route(`${miniOrigin}/**`, routeMini);
    pairingsEnabled = true;
    device = undefined;
    await page.goto(origin);
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await page.getByRole('combobox', { name: '已注册设备', exact: true }).selectOption('managed-mini', { timeout: 8_000 });
    await page.getByRole('button', { name: '请求配对' }).click();
    await expect(page.getByLabel('设备配对')).toContainText('待设备确认');
    expect(pairingRequests).toEqual([{ deviceId: 'managed-mini' }]);
    expect(pairedCatalogReads).toBe(0);
    activePairing = { id: originalPairingId, deviceId: 'managed-mini', confirmed: true, origin: miniOrigin };
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByLabel('设备配对')).toContainText('已配对');
    await page.getByLabel('工作区和执行器').selectOption({ label: `managed-mini · ${origin}owner/project/ · Claude Code` }, { timeout: 8_000 });
    const pairedInput = 'Private input bound to the original mini pairing';
    await page.getByLabel('任务内容').fill(pairedInput);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => pairedDeliveries.length).toBe(1);
    await expect.poll(() => metadata.length).toBe(3);
    expect(deliveries).toHaveLength(4);
    expect(metadata[2]).not.toHaveProperty('body');
    expect(metadata[2]).not.toHaveProperty('pairing');
    expect(await storedInputs()).toEqual([pairedInput]);
    const reads = pairedCatalogReads;
    activePairing = { ...activePairing, id: 'd045ef09-77b0-4fe4-8e13-363e6ab1ea64' };
    await page.reload();
    await page.getByRole('button', { name: '待送达 1' }).click();
    await expect.poll(() => pairedCatalogReads).toBeGreaterThan(reads);
    expect(pairedDeliveries).toHaveLength(1);
    expect(await storedInputs()).toEqual([pairedInput]);

    activePairing = { ...activePairing, id: originalPairingId };
    await page.getByRole('button', { name: '重试送达' }).click();
    await expect.poll(storedInputs).toEqual([]);
    expect(pairedDeliveries).toEqual(Array(2).fill({ ...metadata[2], body: pairedInput }));

    await page.getByRole('combobox', { name: '工作区和执行器', exact: true }).selectOption({
      label: `managed-mini · ${origin}owner/project/ · Claude Code`,
    }, { timeout: 8_000 });
    await page.getByRole('combobox', { name: '触发方式' }).selectOption('interval');
    await page.getByLabel('间隔分钟').fill('5');
    await page.getByLabel('任务内容').fill('Scheduled instruction for the selected mini');
    await page.getByRole('button', { name: '创建任务', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('任务已创建');
    expect(schedules).toEqual([{
      prompt: 'Scheduled instruction for the selected mini', kind: 'interval', intervalSeconds: 300,
      deviceId: 'managed-mini', runner: 'acp:claude', workspace: `${origin}owner/project/`,
    }]);
    expect(metadata).toHaveLength(3);
    expect(await storedInputs()).toEqual([]);

    const nativeSource = pairedDeliveries[0];
    const nativeRow = page.getByLabel('浏览器送达记录').locator('li').filter({ hasText: String(nativeSource.runId) });
    await nativeRow.getByRole('button', { name: '继续此会话' }).click();
    await expect(page.getByText('在 managed-mini 继续 ACP 会话')).toBeVisible();
    await page.getByLabel('任务内容').fill('Private ACP continuation');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => pairedDeliveries.length).toBe(3);
    expect(pairedDeliveries[2]).toMatchObject({
      body: 'Private ACP continuation', targetDeviceId: 'managed-mini',
      projection: { thread: (nativeSource.projection as { thread: string }).thread, continueFrom: nativeSource.runId },
    });
    await expect.poll(() => metadata.length).toBe(4);
    expect(metadata[3]).not.toHaveProperty('body');
    expect(checkedContinuations).toHaveLength(1);

    const links = await page.getByRole('link', { name: '续作链接' }).evaluateAll(anchors =>
      anchors.map(anchor => (anchor as HTMLAnchorElement).href));
    const link = new URL(links.find(href => new URL(href).searchParams.get('continue') === metadata[0].runId)!);
    const independent = await browser.newContext();
    await independent.route(`${miniOrigin}/**`, routeMini);
    try {
      const second = await independent.newPage();
      const otherPod = new URL(link);
      otherPod.searchParams.set('account', 'other');
      const otherPodReads = executionReadPods.filter(pod => pod === `${origin}other/`).length;
      const foreignReadsBefore = foreignPairingReads;
      await second.goto(otherPod.href);
      await expect(second.getByRole('alert')).toContainText('请确认已选中原任务的 Pod');
      await expect(second.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
      // The other Pod still performs its own-origin reads, but Cloud returns no
      // owner pairing for that Pod scope, so the owner's mini catalogue and
      // submit route are never reached from it.
      await expect.poll(() => executionReadPods.filter(pod => pod === `${origin}other/`).length)
        .toBeGreaterThan(otherPodReads);
      await expect.poll(() => foreignPairingReads).toBeGreaterThan(foreignReadsBefore);
      expect(foreignRemoteAttempts).toEqual([]);
      const otherDialog = second.getByRole('dialog');
      await expect(otherDialog).not.toContainText('已配对');
      await expect(otherDialog).not.toContainText(`${origin}owner/project/`);
      await expect(otherDialog.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
      expect(pairedDeliveries).toHaveLength(3);

      device = 'replacement';
      await second.clock.install();
      await second.goto(link.href);
      await expect(second.getByText('在 mini 继续 Pi 会话')).toBeVisible();
      await expect(second.getByText('等待原设备')).toBeVisible();
      await expect(second.getByLabel('设备配对')).toContainText('已配对');
      await expect(second.getByLabel('浏览器送达记录')).toHaveCount(0);

      // Only the periodic discovery can see the device return. No send, reload,
      // visibility change or online event should be needed to update the dialog.
      device = 'mini';
      await second.clock.fastForward(15_000);
      await expect(second.getByText('等待原设备')).toHaveCount(0);
      expect(deliveries).toHaveLength(4);
      expect(pairedDeliveries).toHaveLength(3);
      expect(metadata).toHaveLength(4);

      device = 'replacement';
      await second.clock.fastForward(15_000);
      await expect(second.getByText('等待原设备')).toBeVisible();
      const ownInput = 'Only the next message from the second browser';
      await second.getByLabel('任务内容').fill(ownInput);
      await second.getByRole('button', { name: '发送', exact: true }).click();
      await expect(second.getByLabel('浏览器送达记录')).toContainText('待送达 · Pod 已有记录');
      expect(deliveries).toHaveLength(4);
      expect(metadata).toHaveLength(5);
      expect(metadata[4]).not.toHaveProperty('body');

      device = 'mini';
      await second.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(second.getByLabel('浏览器送达记录')).toContainText('设备已接收');
      // A Pi continuation discovered from its Pod link proves the exact local
      // predecessor bodylessly before releasing the text, exactly as the paired
      // route does; the receiver still performs its final admission.
      expect(localContinuationChecks).toHaveLength(1);
      expect(localContinuationChecks[0]).toMatchObject({
        targetDeviceId: 'mini', projection: { continueFrom: metadata[0].runId, runner: 'pi:pi' },
      });
      expect(deliveries).toHaveLength(5);
      expect(deliveries[4]).toMatchObject({
        body: ownInput, targetDeviceId: 'mini',
        projection: { thread: (metadata[0].projection as { thread: string }).thread, continueFrom: metadata[0].runId },
      });

      const nativeLink = links.find(href => new URL(href).searchParams.get('continue') === nativeSource.runId)!;
      nativeSessionAvailable = false;
      await second.goto(nativeLink);
      await expect(second.getByText('在 managed-mini 继续 ACP 会话')).toBeVisible();
      await second.getByLabel('任务内容').fill('ACP next turn from another browser');
      await second.getByRole('button', { name: '发送', exact: true }).click();
      await expect.poll(() => checkedContinuations.length).toBe(2);
      expect(pairedDeliveries).toHaveLength(3);
      expect(checkedContinuations[1]).toMatchObject({ projection: { continueFrom: nativeSource.runId } });

      nativeSessionAvailable = true;
      dropNativeReply = true;
      await second.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => pairedDeliveries.length).toBe(4);
      const confirmedPairing = activePairing!;
      const readsBeforeReplacement = pairedCatalogReads;
      activePairing = { ...confirmedPairing, id: 'd045ef09-77b0-4fe4-8e13-363e6ab1ea65' };
      await second.reload();
      await expect(second.getByText('在 managed-mini 继续 ACP 会话')).toBeVisible();
      await expect(second.getByLabel('浏览器送达记录')).toContainText('待送达');
      await expect.poll(() => pairedCatalogReads).toBeGreaterThan(readsBeforeReplacement);
      expect(pairedDeliveries).toHaveLength(4);

      activePairing = confirmedPairing;
      await second.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => pairedDeliveries.length).toBe(5);
      expect(pairedDeliveries[4]).toEqual(pairedDeliveries[3]);
      expect(pairedDeliveries[4]).toMatchObject({ body: 'ACP next turn from another browser', targetDeviceId: 'managed-mini' });
      for (const id of [metadata[0].runId, nativeSource.runId]) {
        const attempts = continuationAuthorization.filter(row => row.runId === id);
        expect(attempts.slice(0, 2).map(row => row.usedGatewayCredential)).toEqual([false, true]);
      }

      await second.goto(link.href);
      await expect(second.getByText('在 mini 继续 Pi 会话')).toBeVisible();
      await second.getByRole('button', { name: '选择新设备或执行器' }).click();
      await second.getByLabel('工作区和执行器').selectOption({ label: `managed-mini · ${origin}owner/project/ · Claude Code` });
      const summary = '已核对两条记录，下一步校对报告。';
      await second.getByLabel('交接摘要').fill(summary);
      expect(reportWrites).toBe(0);
      await second.getByRole('button', { name: '将摘要保存到 Pod' }).click();
      await expect(second.getByRole('alert')).toContainText('未确认保存');
      expect([...savedReports.values()].map(row => row.summary)).toEqual([summary]);
      await second.reload();
      await second.getByRole('button', { name: '选择新设备或执行器' }).click();
      await second.getByLabel('交接摘要').fill('还没有选择保存的另一份草稿');
      await second.getByRole('button', { name: '重试保存原摘要' }).click();
      await expect(second.getByRole('status')).toContainText('已保存到 Pod');
      expect(reportWrites).toBe(1);
      expect(pairedDeliveries).toHaveLength(5);

      await page.goto(link.href);
      await page.getByRole('button', { name: '选择新设备或执行器' }).click();
      await page.getByRole('button', { name: '查看已存摘要' }).click();
      await expect(page.getByLabel('交接摘要')).toHaveValue('');
      await page.getByRole('button', { name: '使用这份摘要' }).click();
      await expect(page.getByLabel('交接摘要')).toHaveValue(summary);

      await second.getByRole('button', { name: '使用这份摘要' }).click();
      await second.getByLabel('工作区和执行器').selectOption({ label: `managed-mini · ${origin}owner/project/ · Claude Code` });
      await second.getByLabel('任务内容').fill('校对下一份报告');
      await second.getByLabel('Pod 交付物链接').fill('https://another.example/report.md');
      await second.getByRole('button', { name: '新开会话' }).click();
      await expect(second.getByRole('alert')).toContainText('只可选择当前 Pod 内的交付物链接');
      expect(pairedDeliveries).toHaveLength(5);

      const artifact = `${origin}owner/reports/selected.md`;
      await second.getByLabel('Pod 交付物链接').fill('');
      const fileForm = second.getByRole('region', { name: '保存所选交付物' });
      const bytes = Buffer.from('校对完成。\n');
      await fileForm.getByLabel('本地工作区文件').setInputFiles({ name: 'selected.md', mimeType: 'text/markdown', buffer: bytes });
      await fileForm.getByLabel('Pod 目标').fill('reports/');
      expect(deliverableWrites).toBe(0);
      await fileForm.getByRole('button', { name: '保存所选文件到 Pod' }).click();
      await expect(fileForm.getByRole('link', { name: artifact })).toBeVisible();
      expect(deliverableWrites).toBe(1);
      expect(deliverable).toEqual(bytes);
      await expect(second.getByLabel('Pod 交付物链接')).toHaveValue('');
      const useFile = fileForm.getByRole('button', { name: '将文件加入这次交接' });
      await useFile.click();
      await useFile.click();
      await expect(second.getByLabel('Pod 交付物链接')).toHaveValue(artifact);
      await second.getByRole('button', { name: '新开会话' }).click();
      await expect.poll(() => pairedDeliveries.length).toBe(6);
      expect(pairedDeliveries[5]).toMatchObject({
        body: `任务\n校对下一份报告\n\n交接摘要\n已核对两条记录，下一步校对报告。\n\n所选 Pod 交付物\n${artifact}`,
        targetDeviceId: 'managed-mini', projection: { createThread: true, runner: 'acp:claude' },
      });
      expect(pairedDeliveries[5].projection).not.toHaveProperty('continueFrom');
      expect((pairedDeliveries[5].projection as { thread: string }).thread).not.toBe((metadata[0].projection as { thread: string }).thread);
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

test('reads local native ACP history only on explicit request for the exact local target', async ({ page }) => {
  test.setTimeout(90_000);
  const base = path.resolve('.test-data/native-history-ui');
  await mkdir(base, { recursive: true });
  const fixture = await mkdtemp(path.join(base, 'browser-'));
  const miniOrigin = 'https://registered-mini.example';
  const pairingId = 'd045ef09-77b0-4fe4-8e13-363e6ab1ea63';
  const privateValues = ['private-read-reason', 'tool-call-secret-id', 'rm -rf /private', 'raw input is private',
    'session-private-id', 'vendor-private-tool', 'PRIVATE TOOL TEXT'];
  let localWorkspace = '';
  let localDeviceId = 'local-acp';
  let localSessionRestore: 'single-turn' | 'load' = 'load';
  let localReachable = true;
  let pairingsEnabled = false;
  let pairedCatalogReads = 0;
  let historyRequests = 0;
  let continuationChecks = 0;
  let historyDelay = 0;
  let historyStatus: 'complete' | 'truncated' | 'unsupported' | 'missing' | 'unavailable' = 'complete';
  let historyItems: Record<string, unknown>[] = [];
  let historyFailureReason: unknown = privateValues[0];
  let historyHttpStatus = 200;
  const historyCalls: { method: string; pathname: string; pod: string; authorization: string }[] = [];
  const pending: Record<string, unknown>[] = [];
  const deliveries: Record<string, unknown>[] = [];
  const pairedDeliveries: Record<string, unknown>[] = [];
  const remoteHistoryReads: string[] = [];
  let bundle: Buffer;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/fixture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(bundle);
      return;
    }
    if (url.pathname === '/api/tasks/execution') {
      const pod = request.headers['x-xpod-pod-url'];
      response.writeHead(localReachable ? 200 : 503, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ execution: localReachable && pod ? {
        deviceId: localDeviceId, executors: [{ runner: 'acp:claude', label: 'Claude Code', sessionRestore: localSessionRestore }],
        workspaces: [{ runner: 'acp:claude', workspace: localWorkspace }],
      } : undefined }));
      return;
    }
    if (url.pathname === '/v1/runs/device-pairings') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ pairings: pairingsEnabled ? [
        { id: pairingId, deviceId: 'managed-mini', confirmed: true, origin: miniOrigin },
      ] : [], candidates: [] }));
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
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      deliveries.push(input);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId, attemptId: 'native-attempt',
      }));
      return;
    }
    if (url.pathname === '/v1/runs/continuation-check') {
      continuationChecks += 1;
      for await (const chunk of request) void chunk;
      response.writeHead(204).end();
      return;
    }
    const history = /^\/v1\/runs\/([^/]+)\/native-history$/u.exec(url.pathname);
    if (history) {
      historyRequests += 1;
      historyCalls.push({
        method: request.method ?? '', pathname: url.pathname,
        pod: String(request.headers['x-xpod-pod-url'] ?? ''),
        authorization: String(request.headers.authorization ?? ''),
      });
      if (request.headers.authorization !== 'Bearer fixture-only') {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'service_access_missing' }));
        return;
      }
      if (historyDelay) await new Promise(resolve => setTimeout(resolve, historyDelay));
      response.writeHead(historyHttpStatus, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(historyStatus === 'complete' || historyStatus === 'truncated'
        ? { status: historyStatus, items: historyItems, reason: privateValues[0], sessionId: privateValues[4], failureReason: historyFailureReason }
        : { status: historyStatus, items: [], reason: privateValues[0], sessionId: privateValues[4], failureReason: historyFailureReason }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/fixture.js"></script>');
  });
  try {
    const entry = path.join(fixture, 'fixture.tsx');
    await writeFile(entry, `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DeviceRunComposer } from ${JSON.stringify(path.resolve('ui/src/pages/tasks/DeviceRunComposer.tsx'))};
import { withRequestPodAuthorization } from ${JSON.stringify(path.resolve('ui/src/auth/session-request-credential.ts'))};
const fixtureFetch = (input, init) => fetch(input, init);
const requestPodAuthorization = async () => 'Bearer fixture-only';
function Fixture() {
  const [account, setAccount] = React.useState(new URLSearchParams(location.search).get('account') === 'other' ? 'other' : 'owner');
  React.useEffect(() => { window.__switchAccount = setAccount; }, []);
  const podIri = new URL('/' + account + '/', location.href).href;
  const webId = new URL('profile/card#me', podIri).href;
  const database = {
    resolveRowIri: (_, row) => new URL(row.id, new URL('.data/', podIri)).href,
    findByResource: async () => null, findById: async () => null,
    insert: () => ({ values: () => ({ execute: async () => undefined }) }),
    select: () => ({ from: () => ({ where: () => [] }) }),
  };
  const runtime = { webId, currentPod: { podUrl: podIri, webId, database }, transportFetch: fixtureFetch, requestPodAuthorization,
    fetch: withRequestPodAuthorization(fixtureFetch, requestPodAuthorization, fixtureFetch, location.origin) };
  return <DeviceRunComposer key={account} runtime={runtime} podIri={podIri} webId={webId} />;
}
document.documentElement.dataset.fixture = 'loaded';
createRoot(document.querySelector('#root')).render(<Fixture />);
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
    const origin = `http://127.0.0.1:${address.port}/`;
    localWorkspace = `${origin}owner/project/`;
    const remoteRoute = async (route: Route) => {
      const request = route.request();
      const headers = {
        'access-control-allow-origin': new URL(origin).origin,
        'access-control-allow-headers': 'X-Xpod-Pod-Url, Content-Type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      };
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers });
        return;
      }
      expect(request.headers()['x-xpod-pod-url']).toBe(`${origin}owner/`);
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/api/tasks/execution') {
        pairedCatalogReads += 1;
        await route.fulfill({ status: 200, headers, json: { execution: {
          deviceId: 'managed-mini', executors: [{ runner: 'acp:claude', label: 'Claude Code', sessionRestore: 'load' }],
          workspaces: [{ runner: 'acp:claude', workspace: `${origin}owner/project/` }],
        } } });
        return;
      }
      if (pathname === '/v1/runs/continuation-check') {
        await route.fulfill({ status: 204, headers });
        return;
      }
      if (pathname === '/v1/runs/dispatch') {
        const input = request.postDataJSON() as Record<string, unknown>;
        pairedDeliveries.push(input);
        await route.fulfill({ status: 200, headers, json: {
          requestId: input.requestId, runId: input.runId, targetDeviceId: input.targetDeviceId, attemptId: 'paired-attempt',
        } });
        return;
      }
      if (pathname.endsWith('/native-history')) {
        remoteHistoryReads.push(pathname);
        await route.fulfill({ status: 200, headers, json: { status: 'complete', items: [
          { kind: 'agent_text', text: 'remote history must not be read' },
        ] } });
        return;
      }
      await route.fulfill({ status: 404, headers, body: '' });
    };
    const browserErrors: string[] = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    const script = page.waitForResponse(response => new URL(response.url()).pathname === '/fixture.js', { timeout: 8_000 });
    expect((await page.goto(origin))?.ok()).toBe(true);
    expect((await script).ok()).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-fixture', 'loaded');
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await page.getByLabel('工作区和执行器').selectOption({ label: `${localWorkspace} · Claude Code` });
    await page.getByLabel('任务内容').fill('本机会话首轮');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByLabel('浏览器送达记录')).toContainText('设备已接收');
    const localRun = deliveries[0];
    const localRunId = String(localRun.runId);
    await page.getByLabel('浏览器送达记录').locator('li').filter({ hasText: localRunId })
      .getByRole('button', { name: '继续此会话' }).click();
    await expect(page.getByText('在 local-acp 继续 ACP 会话')).toBeVisible();
    await expect(page.getByRole('button', { name: '查看本机历史' })).toBeVisible();
    expect(historyRequests).toBe(0);
    expect(browserErrors).toEqual([]);

    historyItems = [
      { kind: 'user_text', text: '历史中的用户请求' },
      { kind: 'agent_text', text: '历史中的执行器回复 <img src=x onerror=alert(1)>' },
      { kind: 'tool', toolKind: 'execute', status: 'completed', toolCallId: privateValues[1],
        title: privateValues[2], rawInput: { command: privateValues[3] }, text: 'PRIVATE TOOL TEXT' },
      { kind: 'tool', toolKind: privateValues[5], status: 'private-status', toolCallId: privateValues[1] },
    ];
    await page.getByRole('button', { name: '查看本机历史' }).click();
    const historyPanel = page.getByLabel('本机运行历史');
    await expect(historyPanel).toContainText('历史中的用户请求');
    await expect(historyPanel).toContainText('历史中的执行器回复 <img src=x onerror=alert(1)>');
    await expect(historyPanel).toContainText('工具调用 · 执行 · 已完成');
    await expect(historyPanel.locator('img')).toHaveCount(0);
    for (const value of privateValues) expect(await historyPanel.innerText()).not.toContain(value);
    await expect(historyPanel.getByRole('alert')).toHaveCount(0);
    expect(historyRequests).toBe(2);
    expect(continuationChecks).toBe(0);
    expect(historyCalls.every(call => call.method === 'GET' && call.pod === `${origin}owner/`)).toBe(true);
    expect(historyCalls.map(call => call.authorization)).toEqual(['', 'Bearer fixture-only']);
    const decoded = decodeURIComponent(/^\/v1\/runs\/(.+)\/native-history$/u.exec(historyCalls[0].pathname)![1]);
    expect(decoded).toBe(localRunId);
    expect(pending).toHaveLength(1);
    expect(deliveries).toHaveLength(1);

    const browserStoredText = () => page.evaluate(async () => {
      const values = [...Object.values(localStorage), ...Object.values(sessionStorage)];
      const opened = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('xpod-device-runs', 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      if (opened.objectStoreNames.contains('runs')) {
        const rows = await new Promise<unknown[]>((resolve, reject) => {
          const request = opened.transaction('runs').objectStore('runs').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        values.push(JSON.stringify(rows));
      }
      opened.close();
      return values.join('\n');
    });
    expect(await browserStoredText()).not.toContain('历史中的用户请求');

    localReachable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: '查看本机历史' })).toHaveCount(0);
    await expect(page.getByText('历史中的用户请求')).toHaveCount(0);
    localReachable = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: '查看本机历史' })).toBeVisible();

    localWorkspace = `${origin}owner/other-workspace/`;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: '查看本机历史' })).toHaveCount(0);
    await expect(page.getByText('历史中的用户请求')).toHaveCount(0);
    localWorkspace = `${origin}owner/project/`;
    localDeviceId = 'another-local-acp';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: '查看本机历史' })).toHaveCount(0);
    localDeviceId = 'local-acp';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: '查看本机历史' })).toBeVisible();

    // Refetching clears the old transcript before the delayed reply arrives.
    historyStatus = 'truncated';
    historyItems = [{ kind: 'agent_text', text: '被截断的历史回复' }];
    historyDelay = 150;
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(page.getByText('历史中的用户请求')).toHaveCount(0);
    await expect(historyPanel).toContainText('本机历史较长，仅显示部分记录。');
    await expect(historyPanel).toContainText('被截断的历史回复');
    historyDelay = 0;

    // Closing while the read is still in flight aborts it and keeps the panel empty.
    historyDelay = 400;
    historyItems = [{ kind: 'agent_text', text: '关闭后不应出现的回复' }];
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await page.getByRole('button', { name: '关闭本机历史' }).click();
    await page.waitForTimeout(500);
    expect(await page.locator('body').innerText()).not.toContain('关闭后不应出现的回复');
    expect(await page.getByLabel('本机运行历史').locator('ol').count()).toBe(0);
    historyDelay = 0;

    historyStatus = 'complete';
    historyItems = [{ kind: 'agent_text', text: 123 }];
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel.getByRole('alert')).toHaveText('无法读取本机历史。');
    await expect(historyPanel).not.toContainText('此本机会话还没有可显示的记录。');

    // An authorized local response can add one fixed notice to the run history.
    historyStatus = 'complete';
    historyItems = [{ kind: 'agent_text', text: '仍可查看的本机历史' }];
    historyFailureReason = 'sign-in-required';
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel.getByRole('alert')).toHaveText('执行此回合时需要登录。请在执行设备上用官方客户端登录，再发起新的回合。');
    await expect(historyPanel).toContainText('仍可查看的本机历史');
    expect(await browserStoredText()).not.toContain('sign-in-required');
    // A transport refusal may not introduce a run diagnostic into the view.
    historyHttpStatus = 404;
    historyStatus = 'unavailable';
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel).toContainText('本机历史暂时不可用。');
    await expect(historyPanel.getByRole('alert')).toHaveCount(0);
    historyHttpStatus = 200;
    historyFailureReason = privateValues[0];

    // A deleted native session reads as unavailable and leaves no stale text.
    historyStatus = 'unavailable';
    historyItems = [];
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(page.getByText('被截断的历史回复')).toHaveCount(0);
    await expect(historyPanel).toContainText('本机历史暂时不可用。');
    await expect(historyPanel.getByRole('alert')).toHaveCount(0);

    historyStatus = 'unsupported';
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel).toContainText('当前执行器不支持读取本机历史。');

    historyStatus = 'missing';
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel).toContainText('此设备上没有对应的本机会话记录。');
    expect(await historyPanel.innerText()).not.toContain('本机历史暂时不可用');

    historyStatus = 'complete';
    historyItems = [{ kind: 'agent_text', text: '重新读取到的历史回复' }];
    await page.getByRole('button', { name: '关闭本机历史' }).click();
    await expect(page.getByText('重新读取到的历史回复')).toHaveCount(0);
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel).toContainText('重新读取到的历史回复');
    const readsBeforeCancel = historyRequests;
    await page.getByRole('button', { name: '取消续作' }).click();
    await expect(page.getByText('重新读取到的历史回复')).toHaveCount(0);
    expect(historyRequests).toBe(readsBeforeCancel);
    await page.keyboard.press('Escape');
    await expect(page.getByText('重新读取到的历史回复')).toHaveCount(0);
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await page.getByLabel('浏览器送达记录').locator('li').filter({ hasText: localRunId })
      .getByRole('button', { name: '继续此会话' }).click();
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(historyPanel).toContainText('重新读取到的历史回复');
    // A response that arrives after the owner changed is never shown.
    historyStatus = 'complete';
    historyItems = [{ kind: 'agent_text', text: '切换账号前不应显示的回复' }];
    historyDelay = 300;
    const readsBeforeOwnerSwitch = historyRequests;
    await page.getByRole('button', { name: '查看本机历史' }).click();
    await expect(page.getByText('重新读取到的历史回复')).toHaveCount(0);
    await expect.poll(() => historyRequests).toBe(readsBeforeOwnerSwitch + 1);
    await page.evaluate(() => (window as unknown as { __switchAccount(next: string): void }).__switchAccount('other'));
    await expect(page.getByText('切换账号前不应显示的回复')).toHaveCount(0);
    await expect(page.getByText('历史中的用户请求')).toHaveCount(0);
    await page.waitForTimeout(400);
    expect(await page.locator('body').innerText()).not.toContain('切换账号前不应显示的回复');
    historyDelay = 0;
    const readsBeforeOtherOwner = historyRequests;
    await page.goto(new URL('?account=other', origin).href);
    await expect(page.getByText('重新读取到的历史回复')).toHaveCount(0);
    expect(historyRequests).toBe(readsBeforeOtherOwner);
    await page.goto(origin);
    await page.evaluate(() => (window as unknown as { __switchAccount(next: string): void }).__switchAccount('owner'));
    await page.waitForTimeout(100);

    // A single-turn device can still show its local result without a continuation.
    localSessionRestore = 'single-turn';
    historyFailureReason = 'sign-in-required';
    historyStatus = 'missing';
    historyItems = [];
    await page.goto(origin);
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await page.getByLabel('工作区和执行器').selectOption({ label: `${localWorkspace} · Claude Code（仅单次执行）` });
    await page.getByLabel('任务内容').fill('只能运行一次的本地任务');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => deliveries.length).toBe(2);
    const singleRun = page.getByLabel('浏览器送达记录').locator('li').filter({ hasText: String(deliveries[1].runId) });
    await expect(singleRun.getByRole('button', { name: '继续此会话' })).toHaveCount(0);
    await singleRun.getByRole('button', { name: '查看本机历史' }).click();
    await expect(singleRun.getByRole('alert')).toContainText('执行此回合时需要登录');
    localSessionRestore = 'load';
    historyFailureReason = privateValues[0];

    pairingsEnabled = true;
    await page.route(`${miniOrigin}/**`, remoteRoute);
    await page.goto(origin);
    await page.getByRole('button', { name: '发送到执行设备' }).click();
    await expect.poll(() => pairedCatalogReads).toBeGreaterThan(0);
    await page.getByLabel('工作区和执行器').selectOption({
      label: `managed-mini · ${origin}owner/project/ · Claude Code`,
    });
    await page.getByLabel('任务内容').fill('配对远程设备的任务');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => pairedDeliveries.length).toBe(1);
    const pairedRunId = String(pairedDeliveries[0].runId);
    await page.getByLabel('浏览器送达记录').locator('li').filter({ hasText: pairedRunId })
      .getByRole('button', { name: '继续此会话' }).click();
    await expect(page.getByText('在 managed-mini 继续 ACP 会话')).toBeVisible();
    expect(await page.getByRole('button', { name: '查看本机历史' }).count()).toBe(0);
    const readsBeforePaired = historyRequests;
    await page.waitForTimeout(200);
    expect(historyRequests).toBe(readsBeforePaired);
    expect(remoteHistoryReads).toEqual([]);
    expect(browserErrors).toEqual([]);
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

/**
 * Selected-deliverable save, driven through the real Tasks surface.
 *
 * PROOF BOUNDARY (V28): this is a browser fixture over a locally spawned
 * Xpod runtime, not evidence about the packaged desktop ZIP or a formal RC.
 * Exactly three things are controlled, and only these:
 *
 *  1. The accepted source Run is seeded into each generated account's Pod with
 *     that account's own client-credentials session, because no live execution
 *     device is attached to this disposable stack. The marker carries a
 *     synthetic device id (`xpod-deliverable-device`) and attempt id; every
 *     other Run field (thread, workspace, runner, status) is ordinary Run data.
 *  2. The desktop preload fixture declares `xpodDesktop.setIdentity` and
 *     `xpodDesktop.setWindowMode` so the product renders its desktop workspace
 *     surface, exactly as `xpod-settings.spec.ts` does. It injects no session,
 *     cookie, token, storage state, or authority.
 *  3. The canonical origin is a test-owned loopback reverse proxy that serves a
 *     freshly built settings bundle for product documents and forwards every
 *     other request to the gateway unchanged. It exists because the tracked
 *     `static/settings` bundle predates the deliverable form; the product,
 *     `static/`, and every bundled artifact stay untouched.
 *
 * Not controlled: the real CSS IdP, the real OIDC/PKCE/consent login with the
 * generated account password, the remembered desktop client grant, the Pod
 * writes and readbacks, and the anonymous/peer denials. No credential is
 * injected into the page and no request is stubbed.
 *
 * The stack runs in `tests/helpers/selectedDeliverableFixtureServer.ts` under
 * Bun: Playwright transforms spec imports to CJS, where the runtime's ESM-only
 * `@earendil-works/chord/context` subpath cannot resolve. The child owns the
 * stack and installs its own signal cleanup; this spec owns the handshake,
 * bounded process-exit teardown, and artifact-directory boundary.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page, type Request } from '@playwright/test';
import { completeOidcLogin, type BrowserOidcTrace } from '../helpers/browserSolidOidc';
import type { SelectedDeliverableSession } from '../helpers/selectedDeliverableFixtureServer';

// The default namespace is this suite's own; the earlier V28 evidence under
// `selected-deliverable-live-ui` is never rewritten by a repeat run.
const defaultArtifactRoot = path.resolve('.test-data/pi-integration/selected-deliverable-browser-fixture');
const artifactRoot = path.resolve(process.env.XPOD_DELIVERABLE_ARTIFACT_DIR ?? defaultArtifactRoot);
// A namespace must be a real child directory, never a filesystem root: cleanup
// below only ever removes paths inside this exact fixture directory.
if (artifactRoot === path.parse(artifactRoot).root) {
  throw new Error('XPOD_DELIVERABLE_ARTIFACT_DIR must name a fixture namespace, not a filesystem root');
}
const harnessDir = path.join(artifactRoot, 'harness');
const bundleDir = path.join(artifactRoot, 'ui/settings');
const runtimeRoot = path.join(artifactRoot, 'runtime');
const sessionPath = path.join(harnessDir, 'session.json');
const fixtureServerPath = path.resolve(__dirname, '../helpers/selectedDeliverableFixtureServer.ts');
const repositoryRoot = path.resolve(__dirname, '../..');
const readyPrefix = 'XPOD_DELIVERABLE_READY ';
const failurePrefix = 'XPOD_DELIVERABLE_ERROR ';
const aliceRunId = 'task/work/2026/11/25/runs.ttl#run_deliverable_alice';
const bobRunId = 'task/work/2026/11/25/runs.ttl#run_deliverable_bob';

type HarnessSession = SelectedDeliverableSession;

interface ControlReading {
  status: number;
  contentType: string | null;
  bytes?: number[];
}

/** Build the settings product into the artifact namespace, never into `static/`. */
function buildSettingsBundle(): void {
  const result = spawnSync('bun', [path.join(repositoryRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', bundleDir], {
    cwd: path.join(repositoryRoot, 'ui'),
    env: { ...process.env, BUILD_TARGET: 'settings', XPOD_DEV_GATEWAY_URL: 'http://127.0.0.1:3000' },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`Settings bundle build failed (${result.status}): ${result.stderr || result.stdout}`);
  }
}

/** Fail loudly when the served bundle is stale and has no deliverable form. */
async function bundleCarriesDeliverableForm(directory: string): Promise<boolean> {
  for (const entry of await readdir(path.join(directory, 'assets'))) {
    if (!entry.endsWith('.js')) continue;
    const source = await readFile(path.join(directory, 'assets', entry), 'utf8');
    if (source.includes('保存所选交付物') && source.includes('保存所选文件到 Pod')) return true;
  }
  return false;
}

/** True only for a path strictly inside this fixture's artifact namespace. */
function isOwnedArtifactPath(candidate: string): boolean {
  const relative = path.relative(artifactRoot, path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function removeOwnedArtifacts(): Promise<void> {
  for (const candidate of [sessionPath, runtimeRoot]) {
    if (isOwnedArtifactPath(candidate)) await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Never let a password, token, or credential-bearing URL reach test output. */
function redactDiagnostics(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"']+/gu, (raw) => {
      try {
        const url = new URL(raw);
        return `${url.origin}${url.pathname}`;
      } catch { return '<redacted-url>'; }
    })
    .replace(/((?:token|secret|password|authorization|cookie)["']?\s*[:=]\s*)[^\s,}]+/giu, '$1<redacted>')
    .replace(/\b[A-Za-z0-9_+/=-]{48,}\b/gu, '<redacted-value>')
    .slice(-4_000);
}

function waitForChildExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (exited: boolean): void => {
      if (timer) clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    child.once('exit', onExit);
    timer = setTimeout(() => finish(false), ms);
  });
}

/**
 * Reap only this fixture's spawned Bun child. Escalation waits for a real exit
 * event at every step; it never returns while the owned process is still alive.
 */
async function terminateOwnedChild(child: ChildProcess | undefined, ownedSessionPath: string): Promise<void> {
  try {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    if (await waitForChildExit(child, 20_000)) return;
    child.kill('SIGKILL');
    if (!await waitForChildExit(child, 5_000)) {
      throw new Error('Selected-deliverable fixture child did not exit after SIGKILL');
    }
  } finally {
    if (isOwnedArtifactPath(ownedSessionPath)) await rm(ownedSessionPath, { force: true }).catch(() => undefined);
  }
}

class DeliverableHarness {
  private stopping: Promise<void> | undefined;
  private exited = false;

  private constructor(private readonly child: ChildProcess, readonly session: HarnessSession) {
    child.once('exit', () => { this.exited = true; });
  }

  static async start(): Promise<DeliverableHarness> {
    await mkdir(harnessDir, { recursive: true });
    await removeOwnedArtifacts();
    const child = spawn('bun', [fixtureServerPath], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        XPOD_DELIVERABLE_BUNDLE: bundleDir,
        XPOD_DELIVERABLE_ARTIFACT: artifactRoot,
        XPOD_DELIVERABLE_RUNTIME: runtimeRoot,
        XPOD_DELIVERABLE_SESSION: sessionPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let diagnostics = '';
    child.stderr?.on('data', (chunk: Buffer) => { diagnostics = redactDiagnostics(`${diagnostics}${chunk}`); });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        let buffered = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          buffered += chunk.toString();
          const lines = buffered.split('\n');
          buffered = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith(failurePrefix)) {
              finish(new Error(`Selected-deliverable fixture failed\n${diagnostics}`));
              return;
            }
            if (!line.startsWith(readyPrefix)) continue;
            finish();
            return;
          }
        });
        timer = setTimeout(() => {
          finish(new Error(`Selected-deliverable fixture startup timed out\n${diagnostics}`));
        }, 240_000);
        child.once('error', (error) => finish(new Error(
          `Selected-deliverable fixture process failed to start: ${error.message}`,
        )));
        child.once('exit', (code) => {
          // Any exit before the handshake is a failed startup, including 0.
          finish(new Error(`Selected-deliverable fixture exited before ready (${code})\n${diagnostics}`));
        });
      });
      const session = JSON.parse(await readFile(sessionPath, 'utf8')) as HarnessSession;
      return new DeliverableHarness(child, session);
    } catch (error) {
      await terminateOwnedChild(child, sessionPath);
      await removeOwnedArtifacts();
      throw error;
    }
  }

  async pod(route: 'bytes' | 'peer' | 'anonymous', url: string): Promise<ControlReading> {
    const response = await fetch(new URL(`control/${route}?url=${encodeURIComponent(url)}`, this.session.controlUrl));
    const body = await response.text();
    if (!response.ok) throw new Error(`Deliverable control ${route} failed: ${response.status} ${body.slice(0, 300)}`);
    return JSON.parse(body) as ControlReading;
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      try {
        await fetch(new URL('shutdown', this.session.controlUrl), {
          method: 'POST', signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        if (!this.exited && !await waitForChildExit(this.child, 20_000)) {
          this.child.kill('SIGTERM');
          if (!await waitForChildExit(this.child, 10_000)) {
            this.child.kill('SIGKILL');
            if (!await waitForChildExit(this.child, 5_000)) {
              throw new Error('Selected-deliverable fixture child did not exit after SIGKILL');
            }
          }
        }
      } finally {
        await removeOwnedArtifacts();
      }
    })();
    return this.stopping;
  }
}

function assertRealOidc(trace: BrowserOidcTrace): void {
  expect(trace.authorizationRequestSeen).toBe(true);
  expect(trace.authCodeChallengeSeen).toBe(true);
  expect(trace.authCodeChallengeMethodS256).toBe(true);
  expect(trace.redirectCodeSeen).toBe(true);
  expect(trace.tokenAuthorizationCodeGrantSeen).toBe(true);
  expect(trace.tokenCodeVerifierSeen).toBe(true);
  expect(trace.callbackHasCode).toBe(true);
  expect(trace.callbackHasState).toBe(true);
  expect(trace.rememberClientBlocked).toBeUndefined();
}

/**
 * Read the executable that actually hosts this page from Chrome's own version
 * document. The DOM ids are stable across UI locales, so this does not depend
 * on translated labels. `chrome://version` is only reachable in the browser's
 * own process, which is exactly the process under test; the product origin is
 * never involved.
 */
async function readLaunchedExecutable(page: Page, expectedVersion: string): Promise<string> {
  await page.goto('chrome://version', { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const versionText = (await page.locator('#version').innerText()).trim();
  expect(versionText).toContain(expectedVersion);
  const executable = (await page.locator('#executable_path').innerText()).trim();
  if (!executable) throw new Error('The browser did not report its own executable path');
  return executable;
}

/** Report an off-origin URL without its query, which can carry one-time values. */
function registerable(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function continuationUrl(baseUrl: string, runId: string): string {
  return `${baseUrl}tasks?continue=${encodeURIComponent(runId)}`;
}

function deliverableRegion(page: Page) {
  return page.getByRole('region', { name: '保存所选交付物' });
}

function isWorkspaceReady(page: Page, baseUrl: string): Promise<boolean> {
  return (async () => {
    if (new URL(page.url()).origin !== new URL(baseUrl).origin) return false;
    return await page.locator('[data-workspace-layout]').first().isVisible({ timeout: 250 }).catch(() => false);
  })();
}

test.describe('selected deliverable save on a real disposable Pod', () => {
  let harness: DeliverableHarness | undefined;

  test.beforeAll(async () => {
    test.setTimeout(420_000);
    await mkdir(artifactRoot, { recursive: true });
    buildSettingsBundle();
    expect(await bundleCarriesDeliverableForm(bundleDir)).toBe(true);
    harness = await DeliverableHarness.start();
  });

  test.afterAll(async () => {
    try {
      await harness?.stop();
    } finally {
      await removeOwnedArtifacts();
    }
  });

  test('saves only the confirmed file, reads it back, and clears the pending draft on account switch', async ({ browser }) => {
    test.setTimeout(420_000);
    const { baseUrl, controlUrl, accounts, runs, seededDeviceId } = harness!.session;

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const puts: Request[] = [];
    const offOrigin: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'PUT' && url.protocol.startsWith('http')) puts.push(request);
      // Only network traffic counts: chrome:// documents are the browser's own.
      if (!['http:', 'https:'].includes(url.protocol)) return;
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
        offOrigin.push(`${request.method()} ${registerable(url)}`);
      }
    });
    // Desktop surface marker only: the product picks its workspace renderer
    // from this bridge. No identity, session, or credential is injected.
    await page.addInitScript(() => {
      Object.assign(window, { xpodDesktop: { setIdentity: () => undefined, setWindowMode: () => undefined } });
    });
    try {
      // Prove which binary actually launched. `chromium.executablePath()` reports
      // the bundled build even under `channel: 'chrome'`, so read the running
      // process from the browser's own version page instead. The bundled headless
      // shell has no `chrome://` documents, so this only applies to system Chrome.
      const systemChrome = process.env.XPOD_PLAYWRIGHT_SYSTEM_CHROME === '1';
      const launchedFrom = systemChrome ? await readLaunchedExecutable(page, browser.version()) : undefined;
      if (launchedFrom) {
        expect(launchedFrom).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
      }
      test.info().annotations.push({ type: 'browser', description: `${browser.version()} ${launchedFrom ?? 'bundled headless shell'}` });
      const aliceTrace = await completeOidcLogin(page, accounts.alice, {
        baseUrl,
        startUrl: continuationUrl(baseUrl, runs.alice),
        ready: (current) => isWorkspaceReady(current, baseUrl),
        requireCallbackEvidence: true,
        rememberClient: true,
        timeoutMs: 120_000,
      });
      assertRealOidc(aliceTrace);

      // The continuation dialog proves this is the explicitly chosen source Run
      // for the selected Pod, not a generic tasks landing page, and it hosts the
      // deliverable form, so it stays open through the save.
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText(`在 ${seededDeviceId} 继续 Pi 会话`, { timeout: 45_000 });
      await expect(dialog).toContainText('查看已存摘要');
      const region = deliverableRegion(page);
      await region.waitFor({ state: 'visible', timeout: 45_000 });

      // Nothing is written before the user picks a file and confirms.
      expect(puts).toHaveLength(0);
      const file = {
        name: 'review-notes.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from([0, 1, 2, 255, 254, 10]),
      };
      const destination = 'deliverables/review-notes.bin';
      const target = new URL(destination, accounts.alice.podUrl).href;
      const outside = new URL('work/', accounts.alice.podUrl).href;
      const rejectedControl = new URL('control/bytes', controlUrl);
      rejectedControl.searchParams.set('url', outside);
      const rejected = await fetch(rejectedControl);
      expect(rejected.status).toBe(400);
      await rejected.body?.cancel();
      await region.getByLabel('本地工作区文件').setInputFiles(file);
      await region.getByLabel('Pod 目标').fill(destination);
      await expect(region).toContainText(`所选文件：review-notes.bin（${file.buffer.byteLength} 字节）`);
      await page.waitForTimeout(750);
      expect(puts).toHaveLength(0);
      expect((await harness!.pod('bytes', target)).status).toBe(404);

      await region.getByRole('button', { name: '保存所选文件到 Pod' }).click();
      await expect(region.getByRole('status')).toHaveText('已保存所选文件到 Pod。', { timeout: 60_000 });
      await expect(region).toContainText(`已确认资源：${target}`);
      expect(puts.map((request) => request.url())).toEqual([target]);
      expect(puts[0]!.headers()['if-none-match']).toBe('*');
      const confirmedPutUrls = puts.map((request) => request.url());

      // Independent owner readback of the exact bytes, then the two denials.
      const stored = await harness!.pod('bytes', target);
      expect(stored.status).toBe(200);
      expect(stored.bytes).toEqual([...file.buffer]);
      expect(stored.contentType).toBe('application/octet-stream');
      const anonymous = await harness!.pod('anonymous', target);
      expect([401, 403]).toContain(anonymous.status);
      const peer = await harness!.pod('peer', target);
      expect([401, 403]).toContain(peer.status);
      await page.screenshot({ path: path.join(artifactRoot, 'saved-deliverable.png'), fullPage: true });

      // An occupied target is never overwritten: the Pod refuses the write and
      // a differing readback surfaces the conflict with the bytes intact.
      const replacement = {
        name: 'replacement.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('different bytes'),
      };
      await region.getByLabel('本地工作区文件').setInputFiles(replacement);
      await region.getByRole('button', { name: '保存所选文件到 Pod' }).click();
      await expect(region.getByRole('alert'))
        .toHaveText('Pod 目标已有不同内容，未覆盖。请选择其他目标或文件。', { timeout: 60_000 });
      const afterConflict = await harness!.pod('bytes', target);
      expect(afterConflict.bytes).toEqual([...file.buffer]);

      // A lost write acknowledgement leaves a pending draft bound to this exact
      // file and target, while the Pod holds nothing at that URI.
      const pending = { name: 'pending.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([1, 2, 3]) };
      const pendingTarget = new URL('deliverables/pending.bin', accounts.alice.podUrl).href;
      await region.getByLabel('Pod 目标').fill('deliverables/pending.bin');
      await region.getByLabel('本地工作区文件').setInputFiles(pending);
      await context.setOffline(true);
      await region.getByRole('button', { name: '保存所选文件到 Pod' }).click();
      await expect(region.getByRole('alert'))
        .toHaveText('未确认保存。重试会写入同一文件和同一目标。', { timeout: 60_000 });
      await expect(region).toContainText(`待确认保存：pending.bin → ${pendingTarget}`);
      await context.setOffline(false);
      expect((await harness!.pod('bytes', pendingTarget)).status).toBe(404);
      const pendingBeforeSwitch = await region.innerText();

      // Switching WebID must discard that draft: it was bound to Alice's Pod and
      // cannot be retried against anyone else's.
      const closeDialog = dialog.getByRole('button', { name: 'Close' });
      await closeDialog.click();
      await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
      await page.getByTestId('xpod-user-card-trigger').first().click();
      const card = page.locator('[data-avatar-card="true"]');
      await card.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(card).toContainText(accounts.alice.webId);
      await card.getByRole('button', { name: '切换 WebID' }).click();
      await page.waitForURL(/xpod-login=switch|xpod-login=cancelled/u, { timeout: 30_000 });
      const retry = page.getByRole('button', { name: '重新登录', exact: true });
      if (await retry.isVisible({ timeout: 2_000 }).catch(() => false)) await retry.click();
      const bobTrace = await completeOidcLogin(page, accounts.bob, {
        baseUrl,
        ready: (current) => isWorkspaceReady(current, baseUrl),
        requireCallbackEvidence: true,
        rememberClient: true,
        timeoutMs: 120_000,
      });
      assertRealOidc(bobTrace);
      expect(new URL(page.url()).origin).toBe(new URL(baseUrl).origin);

      // Bob's own source Run opens, and none of Alice's selection survives.
      await page.goto(continuationUrl(baseUrl, runs.bob), { waitUntil: 'domcontentloaded' });
      const bobRegion = deliverableRegion(page);
      await bobRegion.waitFor({ state: 'visible', timeout: 45_000 });
      await expect(bobRegion).toContainText('保存所选交付物到 Pod');
      await expect(bobRegion).not.toContainText('待确认保存');
      await expect(bobRegion).not.toContainText('所选文件：pending.bin');
      await expect(bobRegion.getByLabel('Pod 目标')).toHaveValue('');
      const bobRegionText = await bobRegion.innerText();
      expect(await bobRegion.getByLabel('本地工作区文件').evaluate(
        (input) => (input as HTMLInputElement).files?.length ?? 0,
      )).toBe(0);
      await page.screenshot({ path: path.join(artifactRoot, 'switched-account.png'), fullPage: true });

      // Alice's source Run is outside Bob's selected Pod: the product refuses it
      // instead of reading another account's Pod.
      await page.goto(continuationUrl(baseUrl, runs.alice), { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('无法打开此续作链接。请确认已选中原任务的 Pod。')).toBeVisible({ timeout: 45_000 });
      expect((await harness!.pod('bytes', pendingTarget)).status).toBe(404);

      expect(offOrigin).toEqual([]);
      await writeFile(path.join(artifactRoot, 'session-evidence.json'), JSON.stringify({
        browser: { version: browser.version(), launchedFrom: launchedFrom ?? null },
        controlled: {
          runMetadata: {
            runs,
            deviceId: seededDeviceId,
            attemptId: 'attempt-selected-deliverable',
            seededBy: 'generated account client-credentials session',
          },
          desktopPreload: ['setIdentity', 'setWindowMode'],
          productBundle: 'freshly built settings bundle served by the test-owned loopback origin',
        },
        realOidc: {
          alice: {
            passwordSubmitted: aliceTrace.passwordSubmitted,
            consentRequests: aliceTrace.consentRequestCount ?? 0,
            rememberClientObserved: aliceTrace.rememberClientObserved,
          },
          bob: {
            passwordSubmitted: bobTrace.passwordSubmitted,
            consentRequests: bobTrace.consentRequestCount ?? 0,
            rememberClientObserved: bobTrace.rememberClientObserved,
          },
        },
        save: {
          target,
          byteLength: file.buffer.byteLength,
          // Exactly one PUT of the selected bytes, and only after the confirm;
          // the later conflict attempt re-PUTs the same URI and is refused.
          confirmedPutUrls,
          allPutUrls: puts.map((request) => `${request.method()} ${request.url()}`),
          ownerReadback: stored.status,
          anonymous: anonymous.status,
          peer: peer.status,
        },
        conflict: {
          statusAfterAttempt: afterConflict.status,
          storedBytesUnchanged: JSON.stringify(afterConflict.bytes) === JSON.stringify([...file.buffer]),
        },
        pendingDraft: {
          target: pendingTarget,
          storedStatus: 404,
          shownBeforeSwitch: pendingBeforeSwitch.includes('待确认保存：pending.bin'),
          // The new identity's form shows neither the pending marker nor the
          // file name it was bound to.
          clearedAfterAccountSwitch: !bobRegionText.includes('待确认保存')
            && !bobRegionText.includes('pending.bin'),
        },
        controlOrigin: controlUrl,
        offOriginRequests: offOrigin,
      }, null, 2));
    } finally {
      await context.close();
    }
  });
});

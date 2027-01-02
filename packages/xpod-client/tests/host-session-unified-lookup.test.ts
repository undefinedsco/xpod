import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravitySessionScanner,
  ClaudeCodeSessionScanner,
  CodexSessionScanner,
  createDefaultHostHarnessRegistry,
  executeReadMessagesJob,
  HostHarnessScannerRegistry,
  MAX_TARGET_DISCOVERY_CANDIDATES,
  OpenCodeSessionScanner,
  PiSessionScanner,
  resolveDiscoveryCap,
  scanSessionCandidates,
  type HostHarnessSessionScanner,
  type HostHarnessSessionSummary,
} from '../src/host-sessions/index.js';

const tempDirs: string[] = [];

async function createTempHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFileWithMtime(filePath: string, content: string, mtimeMs: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  const sec = mtimeMs / 1000;
  await utimes(filePath, sec, sec);
}

interface FixtureWriter {
  harnessId: string;
  createScanner: () => HostHarnessSessionScanner;
  writeSession: (homeDir: string, sessionId: string, prompt: string, reply: string, mtimeMs: number) => Promise<void>;
}

async function writeClaudeSession(
  homeDir: string,
  sessionId: string,
  prompt: string,
  reply: string,
  mtimeMs: number,
): Promise<void> {
  const iso = new Date(mtimeMs).toISOString();
  const filePath = path.join(homeDir, '.claude', 'projects', 'demo-repo', `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: `${sessionId}-u1`,
      sessionId,
      timestamp: iso,
      cwd: '/Users/example/repo',
      message: { role: 'user', content: prompt },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      sessionId,
      timestamp: iso,
      message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
    }),
  ];
  await writeFileWithMtime(filePath, `${lines.join('\n')}\n`, mtimeMs);
}

async function writeCodexSession(
  homeDir: string,
  sessionId: string,
  prompt: string,
  reply: string,
  mtimeMs: number,
): Promise<void> {
  const iso = new Date(mtimeMs).toISOString();
  const filePath = path.join(
    homeDir,
    '.codex',
    'sessions',
    '2027',
    '01',
    '02',
    `rollout-2027-01-02T00-00-00-${sessionId}.jsonl`,
  );
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: iso,
      payload: { id: sessionId, cwd: '/Users/example/repo', timestamp: iso },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: iso,
      payload: {
        type: 'message',
        id: `${sessionId}-u1`,
        role: 'user',
        content: [{ type: 'input_text', text: prompt }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: iso,
      payload: {
        type: 'message',
        id: `${sessionId}-a1`,
        role: 'assistant',
        content: [{ type: 'output_text', text: reply }],
      },
    }),
  ];
  await writeFileWithMtime(filePath, `${lines.join('\n')}\n`, mtimeMs);
}

async function writeAntigravitySession(
  homeDir: string,
  subdir: 'antigravity' | 'antigravity-cli',
  sessionId: string,
  prompt: string,
  reply: string,
  mtimeMs: number,
): Promise<void> {
  const iso = new Date(mtimeMs).toISOString();
  const filePath = path.join(
    homeDir,
    '.gemini',
    subdir,
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: iso,
      content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: iso,
      content: reply,
    }),
  ];
  await writeFileWithMtime(filePath, `${lines.join('\n')}\n`, mtimeMs);
}

async function writeOpenCodeSession(
  homeDir: string,
  sessionId: string,
  prompt: string,
  reply: string,
  mtimeMs: number,
): Promise<void> {
  const storageRoot = path.join(homeDir, '.local', 'share', 'opencode', 'storage');
  const sessionPath = path.join(storageRoot, 'session', 'proj-1', `${sessionId}.json`);
  const sessionDoc = {
    id: sessionId,
    title: prompt,
    directory: '/Users/example/repo',
    time: { created: mtimeMs, updated: mtimeMs },
  };
  await writeFileWithMtime(sessionPath, JSON.stringify(sessionDoc), mtimeMs);

  const msg1Path = path.join(storageRoot, 'message', sessionId, 'msg_001.json');
  const msg2Path = path.join(storageRoot, 'message', sessionId, 'msg_002.json');
  await writeFileWithMtime(msg1Path, JSON.stringify({
    id: `${sessionId}-u1`,
    role: 'user',
    text: prompt,
    time: { created: mtimeMs },
  }), mtimeMs);
  await writeFileWithMtime(msg2Path, JSON.stringify({
    id: `${sessionId}-a1`,
    role: 'assistant',
    text: reply,
    time: { created: mtimeMs + 1000 },
  }), mtimeMs + 1000);
}

async function writePiSession(
  homeDir: string,
  sessionId: string,
  prompt: string,
  reply: string,
  mtimeMs: number,
): Promise<void> {
  const iso = new Date(mtimeMs).toISOString();
  const filePath = path.join(
    homeDir,
    '.pi',
    'agent',
    'sessions',
    'demo-repo',
    `2027-01-02T00-00-00-000Z_${sessionId}.jsonl`,
  );
  const lines = [
    JSON.stringify({
      type: 'session',
      id: sessionId,
      cwd: '/Users/example/repo',
      timestamp: iso,
    }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-u1`,
      timestamp: iso,
      message: {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-a1`,
      timestamp: iso,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
      },
    }),
  ];
  await writeFileWithMtime(filePath, `${lines.join('\n')}\n`, mtimeMs);
}

const ALL_FIXTURES: FixtureWriter[] = [
  {
    harnessId: 'antigravity',
    createScanner: () => new AntigravitySessionScanner(),
    writeSession: (home, id, prompt, reply, mtimeMs) =>
      writeAntigravitySession(home, 'antigravity-cli', id, prompt, reply, mtimeMs),
  },
  {
    harnessId: 'claude-code',
    createScanner: () => new ClaudeCodeSessionScanner(),
    writeSession: writeClaudeSession,
  },
  {
    harnessId: 'codex',
    createScanner: () => new CodexSessionScanner(),
    writeSession: writeCodexSession,
  },
  {
    harnessId: 'opencode',
    createScanner: () => new OpenCodeSessionScanner(),
    writeSession: writeOpenCodeSession,
  },
  {
    harnessId: 'pi',
    createScanner: () => new PiSessionScanner(),
    writeSession: writePiSession,
  },
];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('unified host-session candidate lookup', () => {
  it('expands resolveDiscoveryCap to MAX_TARGET_DISCOVERY_CANDIDATES when nativeSessionId is set', () => {
    expect(resolveDiscoveryCap({ limit: 1 })).toBe(40);
    expect(resolveDiscoveryCap({ limit: 1, nativeSessionId: 'target-123' })).toBe(MAX_TARGET_DISCOVERY_CANDIDATES);
    expect(resolveDiscoveryCap({ limit: 1, nativeSessionId: '   ' })).toBe(40);
  });

  it('scanSessionCandidates prioritizes hint matches and falls back without truncating by limit', async () => {
    const parsedIds: string[] = [];
    const candidates = ['newer-1', 'newer-2', 'target-old'];
    const result = await scanSessionCandidates(
      candidates,
      { nativeSessionId: 'target-old', limit: 1 },
      {
        matchesHint: (id, target) => id === target,
        parse: async (id) => {
          parsedIds.push(id);
          return {
            harnessId: 'custom',
            harnessName: 'Custom',
            nativeSessionId: id,
            title: id,
            sourcePath: `/tmp/${id}`,
            status: 'completed',
            resumable: false,
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:00:00.000Z',
            messageCount: 1,
            messages: [{ key: 'm1', role: 'user', content: `hello ${id}`, createdAt: '2027-01-01T00:00:00.000Z' }],
          };
        },
      },
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.nativeSessionId).toBe('target-old');
    expect(parsedIds).toEqual(['target-old']);
  });

  for (const fixture of ALL_FIXTURES) {
    it(`[${fixture.harnessId}] finds an older target session across scan, findSession, and executeReadMessagesJob`, async () => {
      const homeDir = await createTempHome(`xpod-lookup-${fixture.harnessId}-`);
      const baseMs = Date.parse('2027-01-01T00:00:00.000Z');
      const targetId = `${fixture.harnessId}-older-target`;
      const newerId = `${fixture.harnessId}-newer-session`;

      await fixture.writeSession(homeDir, targetId, 'older target prompt', 'older target reply', baseMs);
      await fixture.writeSession(homeDir, newerId, 'newer distractor prompt', 'newer distractor reply', baseMs + 60_000);

      const scanner = fixture.createScanner();
      const scanned = await scanner.scan({
        homeDir,
        nativeSessionId: targetId,
        limit: 1,
        withMessages: true,
        maxMessages: 20,
      });
      expect(scanned).toHaveLength(1);
      expect(scanned[0]?.nativeSessionId).toBe(targetId);
      expect(scanned[0]?.messages?.map((m) => m.content)).toEqual(['older target prompt', 'older target reply']);

      const registry = createDefaultHostHarnessRegistry();
      const found = await registry.findSession({
        harnessId: fixture.harnessId.toUpperCase(),
        nativeSessionId: targetId,
        homeDir,
        withMessages: true,
        maxMessages: 20,
      });
      expect(found?.nativeSessionId).toBe(targetId);
      expect(found?.messages?.map((m) => m.content)).toEqual(['older target prompt', 'older target reply']);

      const readResult = await executeReadMessagesJob(
        { harnessId: fixture.harnessId, nativeSessionId: targetId, limit: 20 },
        { scannerRegistry: registry, homeDir },
      );
      expect(readResult.messages.map((m) => m.content)).toEqual(['older target prompt', 'older target reply']);
    });

    it(`[${fixture.harnessId}] locates an older target session beyond 45 newer candidates with limit: 1`, async () => {
      const homeDir = await createTempHome(`xpod-cap-${fixture.harnessId}-`);
      const baseMs = Date.parse('2027-01-01T00:00:00.000Z');
      const targetId = `${fixture.harnessId}-buried-target`;

      await fixture.writeSession(homeDir, targetId, 'buried prompt', 'buried reply', baseMs);
      const writes: Promise<void>[] = [];
      for (let i = 1; i <= 46; i += 1) {
        writes.push(
          fixture.writeSession(
            homeDir,
            `${fixture.harnessId}-newer-${String(i).padStart(2, '0')}`,
            `newer prompt ${i}`,
            `newer reply ${i}`,
            baseMs + i * 10_000,
          ),
        );
      }
      await Promise.all(writes);

      const registry = createDefaultHostHarnessRegistry();
      const found = await registry.findSession({
        harnessId: fixture.harnessId,
        nativeSessionId: targetId,
        homeDir,
        withMessages: true,
        maxMessages: 20,
      });
      expect(found?.nativeSessionId).toBe(targetId);
      expect(found?.messages?.map((m) => m.content)).toEqual(['buried prompt', 'buried reply']);
    });
  }

  it('[antigravity] finds older sessions in BOTH App (~/.gemini/antigravity) and CLI (~/.gemini/antigravity-cli) brain roots', async () => {
    const homeDir = await createTempHome('xpod-agy-both-roots-');
    const baseMs = Date.parse('2027-01-01T00:00:00.000Z');

    await writeAntigravitySession(homeDir, 'antigravity', 'agy-app-older', 'app older prompt', 'app older reply', baseMs);
    await writeAntigravitySession(homeDir, 'antigravity-cli', 'agy-cli-older', 'cli older prompt', 'cli older reply', baseMs + 10_000);
    await writeAntigravitySession(homeDir, 'antigravity-cli', 'agy-cli-newest', 'newest prompt', 'newest reply', baseMs + 60_000);

    const registry = createDefaultHostHarnessRegistry();

    const appRead = await executeReadMessagesJob(
      { harnessId: 'antigravity', nativeSessionId: 'agy-app-older', limit: 20 },
      { scannerRegistry: registry, homeDir },
    );
    expect(appRead.messages.map((m) => m.content)).toEqual(['app older prompt', 'app older reply']);

    const cliRead = await executeReadMessagesJob(
      { harnessId: 'antigravity', nativeSessionId: 'agy-cli-older', limit: 20 },
      { scannerRegistry: registry, homeDir },
    );
    expect(cliRead.messages.map((m) => m.content)).toEqual(['cli older prompt', 'cli older reply']);
  });

  it('falls back to a bounded limit: 200 scan when a custom scanner ignores nativeSessionId', async () => {
    const seenLimits: Array<number | undefined> = [];
    const makeSummary = (id: string): HostHarnessSessionSummary => ({
      harnessId: 'third-party',
      harnessName: 'Third Party',
      nativeSessionId: id,
      title: id,
      sourcePath: `/tmp/${id}`,
      status: 'completed',
      resumable: false,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      messageCount: 1,
      messages: [{ key: 'k1', role: 'user', content: `msg ${id}`, createdAt: '2027-01-01T00:00:00.000Z' }],
    });
    const allSessions = [makeSummary('newest-other'), makeSummary('older-target')];

    const customScanner: HostHarnessSessionScanner = {
      id: 'third-party',
      displayName: 'Third Party',
      resumable: false,
      async scan(options) {
        seenLimits.push(options.limit);
        // Intentionally ignore options.nativeSessionId and honor only limit.
        return allSessions.slice(0, options.limit ?? allSessions.length);
      },
    };

    const registry = new HostHarnessScannerRegistry().register(customScanner);
    const found = await registry.findSession({
      harnessId: 'third-party',
      nativeSessionId: 'older-target',
      withMessages: true,
    });

    expect(seenLimits).toEqual([1, 200]);
    expect(found?.nativeSessionId).toBe('older-target');
    expect(found?.messages?.map((m) => m.content)).toEqual(['msg older-target']);

    expect(await registry.findSession({ harnessId: 'third-party', nativeSessionId: '   ' })).toBeNull();
    expect(await registry.findSession({ harnessId: 'missing-harness', nativeSessionId: 'older-target' })).toBeNull();
  });
});

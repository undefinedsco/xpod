import { test, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile as writeRaw, appendFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCodexHistoryPage } from '../src/host-sessions/scanners/codex-history.js';
const writeFile = (path: string, data: string) => writeRaw(path, JSON.stringify({ type: 'session_meta', payload: { id: 's' } }) + '\n' + data);
const base = tmpdir();
const line = (i: number) => JSON.stringify({ timestamp: '2027-01-01T00:00:00Z', type: 'response_item', payload: { type: 'message', role: i % 2 ? 'assistant' : 'user', content: [{ type: i % 2 ? 'output_text' : 'input_text', text: `消息 ${i}` }] } }) + '\n';
test('pages 260 messages and appends without duplicates', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, Array.from({ length: 260 }, (_, i) => line(i)).join(''));
  const latest = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 20, maxBytes: 16384 });
  expect(latest.messages.map(x => x.content)).toEqual(Array.from({ length: 20 }, (_, i) => `消息 ${i + 240}`));
  expect(latest.pageInfo.hasOlder).toBe(true);
  const older = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: latest.pageInfo.oldestCursor! }, limit: 20, maxBytes: 16384 });
  expect(older.messages[0]?.content).toBe('消息 220');
  await appendFile(f, line(260));
  const after = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: latest.pageInfo.newestCursor! }, limit: 20, maxBytes: 16384 });
  expect(after.messages.map(x => x.content)).toEqual(['消息 260']);
  await rename(f, join(d, 'old'));
  await writeFile(f, line(7));
  await expect(readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: latest.pageInfo.oldestCursor! }, limit: 20, maxBytes: 16384 })).rejects.toThrow();
});
test('tail usable with older huge tool output', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const giant = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'z'.repeat(200000) } }) + '\n';
  await writeFile(f, giant + Array.from({ length: 60 }, (_, i) => line(i)).join(''));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 20, maxBytes: 16384 });
  expect(x.messages[0]?.content).toBe('消息 40');
  expect(x.pageInfo.hasOlder).toBe(true);
});
test('empty cursor sees first message', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, '');
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.pageInfo.newestCursor).not.toBeNull();
  await appendFile(f, line(0));
  const a = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: x.pageInfo.newestCursor! }, limit: 10, maxBytes: 4096 });
  expect(a.messages[0]?.content).toBe('消息 0');
});
test('event-only format', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T00:00:00Z', payload: { type: i % 2 ? 'agent_message' : 'user_message', message: `event ${i}` } }) + '\n').join(''));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 20, maxBytes: 16384 });
  expect(x.messages[0]?.content).toBe('event 40');
});
test('mirror records are de-duplicated', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const evt = JSON.stringify({ type: 'event_msg', timestamp: '2027-01-01T00:00:00Z', payload: { type: 'user_message', id: 'common', message: '消息 0' } }) + '\n';
  const canonical = JSON.stringify({ timestamp: '2027-01-01T00:00:00Z', type: 'response_item', payload: { type: 'message', id: 'common', role: 'user', content: [{ type: 'input_text', text: '消息 0' }] } }) + '\n';
  await writeFile(f, evt + canonical + line(1));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.messages.map(x => x.content)).toEqual(['消息 0', '消息 1']);
});
test('tool call and later result remain represented', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const call = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c', name: 'shell', arguments: 'ls' } }) + '\n', output = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'ok' } }) + '\n';
  await writeFile(f, line(0) + call + output + line(1));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.messages.some(x => x.activities?.length)).toBe(true);
});
test('unproven mirrors retain both messages', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const e = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '消息 0' } }) + '\n';
  await writeFile(f, e + line(0));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.messages.length).toBe(2);
});
test('mirror appended after latest is not repeated', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = (type: string) => JSON.stringify(type === 'response_item' ? { timestamp: '2027-01-01T00:00:00Z', type, payload: { type: 'message', id: 'z', role: 'user', content: [{ type: 'input_text', text: 'same' }] } } : { timestamp: '2027-01-01T00:00:00Z', type, payload: { type: 'user_message', id: 'z', message: 'same' } }) + '\n';
  await writeFile(f, row('response_item'));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  await appendFile(f, row('event_msg') + line(1));
  const y = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: x.pageInfo.newestCursor! }, limit: 10, maxBytes: 4096 });
  expect(y.messages.map(x => x.content)).toEqual(['消息 1']);
});
test('separate equal users are not discarded', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, line(0) + line(0));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.messages.length).toBe(2);
  expect(x.messages[0]!.key).not.toBe(x.messages[1]!.key);
});
test('same-turn unkeyed mirrors merge but identical distinct turns remain', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const rows = [];
  for (let t = 0; t < 2; t++) {
    rows.push({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' + t } }, { type: 'turn_context', payload: { turn_id: 't' + t } }, { type: 'event_msg', payload: { type: 'user_message', message: 'same' } }, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' + t } });
  }
  await writeFile(f, rows.map(x => JSON.stringify(x) + '\n').join(''));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['same', 'same']);
});
test('device, session and truncated inode reject stale cursors', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, Array.from({ length: 40 }, (_, i) => line(i)).join(''));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  for (const input of [{ deviceId: 'other', sessionId: 's' }, { deviceId: 'device', sessionId: 'different' }])
    await expect(readCodexHistoryPage({ filePath: f, ...input, page: { mode: 'before', cursor: x.pageInfo.oldestCursor! }, limit: 10, maxBytes: 4096 })).rejects.toThrow();
  await writeFile(f, line(0));
  await expect(readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: x.pageInfo.oldestCursor! }, limit: 10, maxBytes: 4096 })).rejects.toThrow();
});
test('before crosses entire history without gaps', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, Array.from({ length: 260 }, (_, i) => line(i)).join(''));
  let p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 17, maxBytes: 8192 });
  let all = p.messages.map(x => x.content);
  while (p.pageInfo.hasOlder) {
    p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: p.pageInfo.oldestCursor! }, limit: 17, maxBytes: 8192 });
    all = [...p.messages.map(x => x.content), ...all];
  }
  expect(all).toEqual(Array.from({ length: 260 }, (_, i) => `消息 ${i}`));
});
test('incomplete UTF-8 tail is delivered after completion', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, line(0));
  let p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  const raw = Buffer.from(line(1));
  await appendFile(f, raw.subarray(0, raw.length - 4));
  const blank = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: p.pageInfo.newestCursor! }, limit: 10, maxBytes: 4096 });
  expect(blank.messages).toEqual([]);
  expect(blank.pageInfo.newestCursor).toBe(p.pageInfo.newestCursor);
  await appendFile(f, raw.subarray(raw.length - 4));
  p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: blank.pageInfo.newestCursor! }, limit: 10, maxBytes: 4096 });
  expect(p.messages[0]?.content).toBe('消息 1');
});
test('scanner resolves metadata-only session, then sees first message', async () => {
  const d = await mkdtemp(join(base, 'home-')), dir = join(d, '.codex', 'sessions', '2027');
  await mkdir(dir, { recursive: true });
  const f = join(dir, 'rollout-s.jsonl');
  await writeFile(f, '');
  const { CodexSessionScanner } = await import('../src/host-sessions/scanners/codex.js');
  const scanner = new CodexSessionScanner();
  const first = await scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 's', homeDir: d, page: { mode: 'latest' }, limit: 10 });
  expect(first.pageInfo.newestCursor).not.toBeNull();
  await appendFile(f, line(0));
  const second = await scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 's', homeDir: d, page: { mode: 'after', cursor: first.pageInfo.newestCursor! }, limit: 10 });
  expect(second.messages[0]?.content).toBe('消息 0');
});
test('after backlogs expose hasNewer and traverse in order', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, '');
  let p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 7, maxBytes: 8192 });
  await appendFile(f, Array.from({ length: 28 }, (_, i) => line(i)).join(''));
  let all: string[] = [];
  do {
    p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: p.pageInfo.newestCursor! }, limit: 7, maxBytes: 8192 });
    all.push(...p.messages.map(x => x.content));
  } while (p.pageInfo.hasNewer);
  expect(all).toEqual(Array.from({ length: 28 }, (_, i) => `消息 ${i}`));
});
test('large file reads bounded suffix rather than whole log', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const giant = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'z'.repeat(8 * 1024 * 1024) } }) + '\n';
  await writeFile(f, giant + Array.from({ length: 260 }, (_, i) => line(i)).join(''));
  const { open, stat } = await import('node:fs/promises');
  const probe = await open(f, 'r'), proto = Object.getPrototypeOf(probe), original = proto.read;
  await probe.close();
  let bytes = 0;
  proto.read = async function (...args: any[]) {
    const result = await original.apply(this, args);
    bytes += result.bytesRead;
    return result;
  };
  try {
    const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 20, maxBytes: 16384 });
    expect(x.messages[0]?.content).toBe('消息 240');
    const size = (await stat(f)).size;
    expect(bytes / size).toBeLessThan(0.02);
    console.log(`synthetic bytes ${bytes}/${size}`);
  }
  finally {
    proto.read = original;
  }
});
test('tool result across page is not marked successful without evidence', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const call = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c', name: 'shell', arguments: 'ls' } }) + '\n', output = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'ok' } }) + '\n';
  await writeFile(f, line(0) + call + line(1) + output + line(2));
  const p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 2, maxBytes: 4096 });
  const prev = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: p.pageInfo.oldestCursor! }, limit: 2, maxBytes: 4096 });
  const all = [...prev.messages, ...p.messages];
  expect(all.filter(x => x.activities?.[0]?.id === 'c').length).toBe(2);
  expect(all.filter(x => x.activities?.[0]?.id === 'c').every(x => !x.activities?.[0]?.status)).toBe(true);
});
test('message secrets are redacted', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  await writeFile(f, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'token ' + secret }] } }) + '\n');
  const p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(p.messages[0]?.content).not.toContain(secret);
  expect(JSON.stringify(p.pageInfo)).not.toContain(secret);
});
test('private and injected blocks stay out of user-visible history', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'analysis', text: 'PRIVATE_BLOCK' }, { type: 'input_text', text: '<environment_context>secret</environment_context>' }, { type: 'input_text', text: 'visible' }] } };
  await writeFile(f, JSON.stringify(row) + '\n');
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['visible']);
});
test('same-turn mirror straddles page boundary without duplicates', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  let rows: any[] = [];
  for (let t = 0; t < 5; t++) {
    rows.push({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' + t } }, { type: 'turn_context', payload: { turn_id: 't' + t } }, { type: 'event_msg', payload: { type: 'user_message', message: 'q' + t } }, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' + t }] } }, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' + t } });
  }
  await writeFile(f, rows.map(x => JSON.stringify(x) + '\n').join(''));
  let p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 1, maxBytes: 8192 });
  let all = p.messages.map(x => x.content);
  while (p.pageInfo.hasOlder) {
    p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: p.pageInfo.oldestCursor! }, limit: 1, maxBytes: 8192 });
    all = [...p.messages.map(x => x.content), ...all];
  }
  expect(all).toEqual(['q0', 'q1', 'q2', 'q3', 'q4']);
});
test('tool output without explicit success does not claim completion status', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const pair = (out: any) => [{ type: 'response_item', payload: { type: 'function_call', call_id: 'c', name: 'shell' } }, { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: out } }].map(x => JSON.stringify(x) + '\n').join('');
  await writeFile(f, line(0) + pair('unknown output'));
  let p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(p.messages.at(-1)?.activities?.[0]?.status).toBeUndefined();
  await writeFile(f, line(0) + pair({ exit_code: 0 }));
  p = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(p.messages.at(-1)?.activities?.[0]?.status).toBe('completed');
});
test('same-turn repeated user text survives one-to-one mirror pairing', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } }, event = { type: 'event_msg', payload: { type: 'user_message', message: 'same' } }, response = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }, end = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } };
  await writeFile(f, [start, event, response, event, response, end].map(x => JSON.stringify(x) + '\n').join(''));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['same', 'same']);
});
test('unkeyed same-turn append merges, different turn same text survives', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = (x: any) => JSON.stringify(x) + '\n';
  const start = (t: string) => row({ type: 'event_msg', payload: { type: 'task_started', turn_id: t } }), finish = (t: string) => row({ type: 'event_msg', payload: { type: 'task_complete', turn_id: t } }), response = row({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }), event = row({ type: 'event_msg', payload: { type: 'user_message', message: 'same' } });
  await writeFile(f, start('a') + response);
  let x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  await appendFile(f, event + finish('a') + start('b') + response + event + finish('b'));
  x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: x.pageInfo.newestCursor! }, limit: 5, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['same']);
});
test('turn markers without IDs distinguish repeated text across turns', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const r = (x: any) => JSON.stringify(x) + '\n', start = r({ type: 'event_msg', payload: { type: 'task_started' } }), finish = r({ type: 'event_msg', payload: { type: 'task_complete' } }), response = r({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }), event = r({ type: 'event_msg', payload: { type: 'user_message', message: 'same' } });
  await writeFile(f, start + response + event + finish + start + event + response + finish);
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['same', 'same']);
});
test('unbounded unkeyed possible mirror is retained with visible uncertainty', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '消息 0' } }) + '\n';
  await writeFile(f, event + line(0));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.length).toBe(2);
  expect(x.pageInfo.uncertainMirrors).toBe(true);
});
test('uncertain unkeyed late event is retained and flagged', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  await writeFile(f, line(0));
  const first = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  await appendFile(f, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '消息 0' } }) + '\n');
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: first.pageInfo.newestCursor! }, limit: 5, maxBytes: 4096 });
  expect(x.messages.length).toBe(1);
  expect(x.pageInfo.uncertainMirrors).toBe(true);
});
test('distinct records keep unique keys even if source IDs collide', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = (text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', id: 'same-id', role: 'user', content: [{ type: 'input_text', text }] } }) + '\n';
  await writeFile(f, row('first') + row('second'));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.map(m => m.content)).toEqual(['first', 'second']);
  expect(x.messages[0]!.key).not.toBe(x.messages[1]!.key);
});
test('cursor omits raw filesystem identifiers and message digests', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const text = 'sensitive phrase';
  const row = { type: 'response_item', payload: { type: 'message', id: 'message-secret', role: 'user', content: [{ type: 'input_text', text }] } };
  await writeFile(f, JSON.stringify(row) + '\n');
  const p = await readCodexHistoryPage({ filePath: f, deviceId: 'private-device', sessionId: 's', page: { mode: 'latest' }, limit: 10, maxBytes: 4096 });
  const token = Buffer.from(p.pageInfo.newestCursor!, 'base64url').toString();
  const { createHash } = await import('node:crypto');
  expect(token).not.toContain(f);
  expect(token).not.toContain(text);
  expect(token).not.toContain('private-device');
  expect(token).not.toContain('message-secret');
  expect(token).not.toContain(createHash('sha256').update('user\0' + text).digest('hex'));
  const obj = JSON.parse(token);
  expect(obj.dev).toBeUndefined();
  expect(obj.ino).toBeUndefined();
  expect(obj.birth).toBeUndefined();
});
test('possible mirror separated by activity remains visible and warned', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '消息 0' } }) + '\n', call = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c', name: 'shell' } }) + '\n';
  await writeFile(f, event + call + line(0));
  const x = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  expect(x.messages.length).toBe(3);
  expect(x.pageInfo.uncertainMirrors).toBe(true);
});
test('late turn_context preserves ambiguous message and reports uncertainty', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = (x: any) => JSON.stringify(x) + '\n';
  await writeFile(f, row({ type: 'event_msg', payload: { type: 'task_started' } }) + row({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }));
  const first = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  await appendFile(f, row({ type: 'turn_context', payload: { turn_id: 'late' } }) + row({ type: 'event_msg', payload: { type: 'user_message', message: 'same' } }));
  const next = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: first.pageInfo.newestCursor! }, limit: 5, maxBytes: 4096 });
  expect(next.messages.map(m => m.content)).toEqual(['same']);
  expect(next.pageInfo.uncertainMirrors).toBe(true);
});
test('new explicit turn context does not erase an identical later message', async () => {
  const d = await mkdtemp(join(base, 'history-')), f = join(d, 'rollout.jsonl');
  const row = (x: any) => JSON.stringify(x) + '\n';
  await writeFile(f, row({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'a' } }) + row({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'same' }] } }));
  const first = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 });
  await appendFile(f, row({ type: 'turn_context', payload: { turn_id: 'b' } }) + row({ type: 'event_msg', payload: { type: 'user_message', message: 'same' } }));
  const next = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'after', cursor: first.pageInfo.newestCursor! }, limit: 5, maxBytes: 4096 });
  expect(next.messages.map(m => m.content)).toEqual(['same']);
});
test('scanner finds older session among 270 files with bounded file reads', async () => {
  const d = await mkdtemp(join(base, 'home-'));
  const dir = join(d, '.codex', 'sessions', '2027');
  await mkdir(dir, { recursive: true });
  const target = join(dir, 'rollout-fixture-session.jsonl');
  const giant = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'z'.repeat(8 * 1024 * 1024) } }) + '\n';
  await writeRaw(target, JSON.stringify({ type: 'session_meta', payload: { id: 'fixture-session' } }) + '\n' + giant + Array.from({ length: 260 }, (_, i) => line(i)).join(''));
  for (let i = 0; i < 270; i++) {
    await writeRaw(join(dir, `rollout-decoy-${i}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: `decoy-${i}` } }) + '\n' + 'unread private content\n');
  }
  const { utimes, open, stat } = await import('node:fs/promises');
  await utimes(target, new Date(0), new Date(0));
  const probe = await open(target, 'r');
  const proto = Object.getPrototypeOf(probe), original = proto.read;
  await probe.close();
  let bytes = 0;
  proto.read = async function (...args: any[]) { const result = await original.apply(this, args); bytes += result.bytesRead; return result; };
  try {
    const { CodexSessionScanner } = await import('../src/host-sessions/scanners/codex.js');
    const x = await new CodexSessionScanner().readMessagePage({ deviceId: 'device', nativeSessionId: 'fixture-session', homeDir: d, page: { mode: 'latest' }, limit: 20 });
    expect(x.messages[0]?.content).toBe('消息 240');
    const size = (await stat(target)).size;
    expect(bytes).toBeLessThan(1200000);
    console.log(`scanner bytes ${bytes}/${size}`);
  }
  finally {
    proto.read = original;
  }
});
test('metadata scan budget and missing directory fail explicitly', async () => {
  const d = await mkdtemp(join(base, 'home-'));
  const { CodexSessionScanner } = await import('../src/host-sessions/scanners/codex.js');
  const scanner = new CodexSessionScanner();
  await expect(scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 's', homeDir: d, page: { mode: 'latest' }, limit: 5 })).rejects.toMatchObject({ code: 'history_unavailable' });
  const dir = join(d, '.codex', 'sessions');
  await mkdir(dir, { recursive: true });
  await writeRaw(join(dir, 'rollout-s.jsonl'), 'x'.repeat(256 * 1024));
  await expect(scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 's', homeDir: d, page: { mode: 'latest' }, limit: 5 })).rejects.toMatchObject({ code: 'scan_limit_exceeded' });
});
test('legacy filename fallback reads only metadata of unrelated sessions', async () => {
  const d = await mkdtemp(join(base, 'home-'));
  const dir = join(d, '.codex', 'sessions', '2027');
  await mkdir(dir, { recursive: true });
  const target = join(dir, 'rollout-legacy.jsonl');
  await writeRaw(target, JSON.stringify({ type: 'session_meta', payload: { id: 'fixture-session' } }) + '\n' + line(0));
  for (let i = 0; i < 15; i++) {
    await writeRaw(join(dir, `rollout-other-${i}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: `other-${i}` } }) + '\n' + 'DO_NOT_READ_OTHER_SESSION_BODY\n');
  }
  const { utimes, open } = await import('node:fs/promises');
  await utimes(target, new Date(0), new Date(0));
  const probe = await open(target, 'r');
  const proto = Object.getPrototypeOf(probe), original = proto.read;
  await probe.close();
  let sampled = '';
  proto.read = async function (...args: any[]) {
    const result = await original.apply(this, args);
    sampled += result.buffer.subarray(0, result.bytesRead).toString('utf8');
    return result;
  };
  try {
    const { CodexSessionScanner } = await import('../src/host-sessions/scanners/codex.js');
    const page = await new CodexSessionScanner().readMessagePage({ deviceId: 'device', nativeSessionId: 'fixture-session', homeDir: d, page: { mode: 'latest' }, limit: 5 });
    expect(page.messages[0]?.content).toBe('消息 0');
    expect(sampled).not.toContain('DO_NOT_READ_OTHER_SESSION_BODY');
  }
  finally {
    proto.read = original;
  }
});
test('conflicting session metadata refuses identity', async () => {
  const d = await mkdtemp(join(base, 'history-'));
  const f = join(d, 'rollout.jsonl');
  await writeRaw(f, JSON.stringify({ type: 'session_meta', payload: { id: 's', session_id: 'different' } }) + '\n' + line(0));
  await expect(readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 5, maxBytes: 4096 })).rejects.toThrow('session_identity_unproven');
});
test('sparse latest remains visible before a huge older output', async () => {
  const d = await mkdtemp(join(base, 'history-'));
  const f = join(d, 'rollout.jsonl');
  const huge = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'z'.repeat(8 * 1024 * 1024) } }) + '\n';
  await writeFile(f, huge + Array.from({ length: 20 }, (_, i) => line(i)).join(''));
  const page = await readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'latest' }, limit: 20, maxBytes: 16384 });
  expect(page.messages.length).toBe(20);
  expect(page.pageInfo.hasOlder).toBe(true);
  await expect(readCodexHistoryPage({ filePath: f, deviceId: 'device', sessionId: 's', page: { mode: 'before', cursor: page.pageInfo.oldestCursor! }, limit: 20, maxBytes: 16384 })).rejects.toThrow();
});
test('large session_meta supports first page and unchanged repeated reads', async () => {
  const d = await mkdtemp(join(base, 'home-'));
  const dir = join(d, '.codex', 'sessions');
  await mkdir(dir, { recursive: true });
  const f = join(dir, 'rollout-fixture-session.jsonl');
  const meta = JSON.stringify({ type: 'session_meta', payload: { id: 'fixture-session', instructions: 'a'.repeat(94 * 1024) } }) + '\n';
  await writeRaw(f, meta + Array.from({ length: 40 }, (_, i) => line(i)).join(''));
  const { CodexSessionScanner } = await import('../src/host-sessions/scanners/codex.js');
  const scanner = new CodexSessionScanner();
  const start = performance.now();
  const first = await scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 'fixture-session', homeDir: d, page: { mode: 'latest' }, limit: 10 });
  const firstMs = performance.now() - start;
  const again = performance.now();
  const older = await scanner.readMessagePage({ deviceId: 'device', nativeSessionId: 'fixture-session', homeDir: d, page: { mode: 'before', cursor: first.pageInfo.oldestCursor! }, limit: 10 });
  console.log(`large metadata first ${Math.round(firstMs)}ms, second ${Math.round(performance.now() - again)}ms`);
  expect(first.messages[0]?.content).toBe('消息 30');
  expect(older.messages[0]?.content).toBe('消息 20');
});

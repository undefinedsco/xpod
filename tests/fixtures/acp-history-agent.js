#!/usr/bin/env node
/* eslint-disable no-console */
// Synthetic ACP agent for display-only session history replay.
//
// It advertises `loadSession`, writes a small native session file, and on
// `session/load` replays a full conversation before answering:
//   user_message_chunk, agent_message_chunk, agent_thought_chunk, tool_call,
//   tool_call_update, plan, available_commands_update, and a
//   session/request_permission whose permission must never become an approval.
// The tool_call carries rawInput/rawOutput that must not reach the display
// channel. After the load result it answers a prompt with one live chunk.
//
// Modes (`ACP_HISTORY_MODE` or argv[2]):
//   normal          - replay the full conversation, then answer the prompt
//   fail-load       - replay one update, then fail session/load
//   slow-replay     - replay one update, pause, then replay the rest
//   late-replay     - after the load result, repeat a replayed message id as a
//                     live update before the real live answer
//   resume-only     - advertise sessionCapabilities.resume instead of loadSession
//
// It also answers `--version` for the supervised version probe, and appends every
// JSON-RPC method plus every `session/load` to files under HOME so a test can
// prove each explicit history read consults the client and never issues
// `session/new` or `session/prompt`.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  process.stdout.write('acp-history-fixture 1.0.0\n');
  process.exit(0);
}

const mode = process.env.ACP_HISTORY_MODE || process.argv[2] || 'normal';
const home = process.env.HOME || process.cwd();
const statePath = path.join(home, 'native-session.json');
const methodsPath = path.join(home, 'history-methods.log');
const loadsPath = path.join(home, 'history-loads.log');
const resumable = mode === 'resume-only';

function record(file, line) {
  try {
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // Diagnostics are best effort; the protocol behaviour is what the test needs.
  }
}

function write(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function replayUpdates(sessionId, session) {
  const base = (update) => write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
  base({
    sessionUpdate: 'user_message_chunk',
    messageId: 'msg-history-user',
    content: { type: 'text', text: 'what changed?' },
  });
  base({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'msg-history-agent',
    content: { type: 'text', text: 'I edited the file.' },
  });
  base({
    sessionUpdate: 'agent_thought_chunk',
    messageId: 'msg-history-thought',
    content: { type: 'text', text: 'checking the diff' },
  });
  base({
    sessionUpdate: 'tool_call',
    toolCallId: 'tool-history-1',
    title: 'Edit workspace file',
    kind: 'edit',
    status: 'completed',
    rawInput: { secret: 'fixture-raw-input-secret' },
    rawOutput: 'fixture-raw-output-secret',
    content: [{ type: 'text', text: 'fixture-tool-content-secret' }],
    locations: [{ path: '/host/private/fixture-secret-path' }],
  });
  base({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-history-1',
    status: 'completed',
    rawOutput: 'fixture-raw-output-secret',
  });
  base({
    sessionUpdate: 'plan',
    entries: [
      { content: 'read the change', status: 'completed', priority: 'high' },
      { content: 'apply the fix', status: 'pending' },
    ],
  });
  base({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }] });
  // A historical tool approval must never be re-requested, answered or
  // executed. The client has no request handler during replay, so this gets a
  // protocol error that the fixture simply ignores.
  write({
    jsonrpc: '2.0',
    id: 'history-permission',
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'tool-history-1', kind: 'edit', title: 'Edit workspace file' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    },
  });
  return session;
}

function load(sessionId) {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    // The agent owns durable history. A deleted session is gone for good; the
    // client must not be able to recover it from an Xpod-side copy.
    return undefined;
  }
  return stored.sessionId === sessionId ? stored : undefined;
}

const rl = readline.createInterface({ input: process.stdin });
let promptId;
let replayComplete = false;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Permission responses (including errors) are never applied to history.
  if (msg && msg.method === undefined && msg.id === 'history-permission') return;

  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || typeof msg.id !== 'number') return;
  const { id, method, params } = msg;
  record(methodsPath, method);

  if (method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: resumable
          ? { sessionCapabilities: { resume: {} } }
          : { loadSession: true },
        serverCapabilities: {},
        serverInfo: { name: 'acp-history-fixture', version: 'test' },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = 'history-session-1';
    fs.writeFileSync(statePath, JSON.stringify({ sessionId }));
    write({ jsonrpc: '2.0', id, result: { sessionId } });
    return;
  }

  if (method === 'session/load' && !resumable) {
    record(loadsPath, String(params.sessionId));
    const session = load(params.sessionId);
    if (!session) {
      write({ jsonrpc: '2.0', id, error: { code: -32010, message: 'native session not found' } });
      return;
    }
    if (mode === 'fail-load') {
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'msg-failed-history',
            content: { type: 'text', text: 'partial replay must be discarded' },
          },
        },
      });
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'fixture failed to load its session' } });
      return;
    }
    if (mode === 'slow-replay') {
      // Give the caller a window to interrupt a read that already has partial
      // history in memory.
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'msg-slow-history',
            content: { type: 'text', text: 'partial history before the pause' },
          },
        },
      });
      setTimeout(() => {
        replayUpdates(params.sessionId, session);
        replayComplete = true;
        write({ jsonrpc: '2.0', id, result: {} });
      }, 600);
      return;
    }
    replayUpdates(params.sessionId, session);
    replayComplete = true;
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/resume' && resumable) {
    load(params.sessionId);
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    promptId = id;
    const text = (Array.isArray(params && params.prompt) ? params.prompt : [])
      .map((part) => (part && part.type === 'text' ? part.text : '')).join('');
    if (mode === 'late-replay' && replayComplete) {
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'msg-history-agent',
            content: { type: 'text', text: 'I edited the file.' },
          },
        },
      });
    }
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-live-agent',
          content: { type: 'text', text: `live:${text}` },
        },
      },
    });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    promptId = undefined;
    return;
  }

  if (method === 'session/cancel') {
    if (promptId !== undefined) {
      write({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
      promptId = undefined;
    }
    return;
  }

  write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});

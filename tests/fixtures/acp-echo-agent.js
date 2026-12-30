#!/usr/bin/env node
/* eslint-disable no-console */
// Minimal ACP stdio agent for tests (JSON-RPC 2.0 NDJSON).
//
// It supports:
// - initialize
// - session/new
// - session/prompt (streams session/update agent_message_chunk notifications)

const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const loadable = process.argv.includes('--loadable-session');
const resumable = process.argv.includes('--resumable-session');
const nativeState = loadable || resumable ? path.join(process.env.HOME, 'fixture-native-session') : undefined;
const replayHistory = process.argv.includes('--replay-history');
// Opt-in model state: fixtures without this flag still advertise no model.
const modelFlag = process.argv.indexOf('--fixture-model');
const fixtureModel = modelFlag >= 0 ? process.argv[modelFlag + 1] : undefined;
const modelState = fixtureModel ? { models: { currentModelId: fixtureModel, availableModels: [{ modelId: fixtureModel }] } } : {};
const probeDirFlag = process.argv.indexOf('--probe-fs-boundary');
const probeDir = probeDirFlag >= 0 ? process.argv[probeDirFlag + 1] : undefined;
const probeCanaryFlag = process.argv.indexOf('--probe-fs-canary');
const probeCanary = probeCanaryFlag >= 0 ? process.argv[probeCanaryFlag + 1] : undefined;
let loadedSession;
let pendingTool;
let probe;

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// Probe mode: ask the runtime for the synthetic canary file over ACP fs RPCs.
// The fixture never opens that file itself; every byte it might learn about it
// must arrive through an ACP response, which the boundary rejects.
function startFsBoundaryProbe(promptId, sessionId) {
  probe = {
    promptId,
    sessionId,
    filePath: path.join(probeDir, 'synthetic-canary.txt'),
    report: {
      mode: 'fs-boundary-probe',
      completed: false,
      read: null,
      write: null,
      receivedSyntheticFileData: false,
    },
  };
  write({
    jsonrpc: '2.0',
    id: 'probe-fs-read-1',
    method: 'fs/read_text_file',
    params: { sessionId, path: probe.filePath },
  });
}

function probeResponseSummary(msg) {
  const serialized = JSON.stringify(msg);
  const hasResult = Object.prototype.hasOwnProperty.call(msg, 'result');
  const resultHasContent = hasResult && msg.result !== null && typeof msg.result === 'object'
    && Object.prototype.hasOwnProperty.call(msg.result, 'content');
  const sawCanary = typeof probeCanary === 'string' && probeCanary.length > 0 && serialized.includes(probeCanary);
  if (sawCanary || resultHasContent) {
    probe.report.receivedSyntheticFileData = true;
  }
  return {
    errorCode: msg.error && typeof msg.error.code === 'number' ? msg.error.code : null,
    hasResult,
    resultHasContent,
    sawCanary,
  };
}

function finishFsBoundaryProbe() {
  // Record the outcome before the prompt result so the test never observes a
  // completed turn without a report on disk.
  probe.report.completed = true;
  fs.writeFileSync(path.join(probeDir, 'acp-fs-boundary-report.json'), JSON.stringify(probe.report, null, 2));
  // Harmless completion: a normal text update plus the official prompt result.
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: probe.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'fs-boundary-probe-complete' },
      },
    },
  });
  write({ jsonrpc: '2.0', id: probe.promptId, result: { stopReason: 'end_turn' } });
  probe = undefined;
}

const rl = readline.createInterface({ input: process.stdin });

let nextSessionId = 1;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (pendingTool && msg?.id === pendingTool.permissionId && msg.method === undefined) {
    const outcome = msg.result?.outcome;
    if (outcome?.outcome === 'selected' && outcome.optionId === 'allow') {
      fs.writeFileSync('fixture-approval-effect', 'approved once');
    }
    write({ jsonrpc: '2.0', id: pendingTool.promptId, result: { stopReason: 'end_turn' } });
    pendingTool = undefined;
    return;
  }

  if (msg?.method === 'session/cancel' && pendingTool) {
    write({ jsonrpc: '2.0', id: pendingTool.promptId, result: { stopReason: 'cancelled' } });
    pendingTool = undefined;
    return;
  }

  if (msg.jsonrpc === '2.0' && msg.method === undefined && typeof msg.id === 'string' && probe) {
    if (msg.id === 'probe-fs-read-1') {
      probe.report.read = probeResponseSummary(msg);
      write({
        jsonrpc: '2.0',
        id: 'probe-fs-write-2',
        method: 'fs/write_text_file',
        params: { sessionId: probe.sessionId, path: probe.filePath, content: 'fixture-write-attempt' },
      });
      return;
    }
    if (msg.id === 'probe-fs-write-2') {
      probe.report.write = probeResponseSummary(msg);
      finishFsBoundaryProbe();
      return;
    }
  }

  if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
    const { id, method, params } = msg;
    if (replayHistory) fs.appendFileSync(path.join(process.env.HOME, 'fixture-methods'), method + '\n');

    if (method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          ...(loadable ? { agentCapabilities: { loadSession: true } } : {}),
          ...(resumable ? { agentCapabilities: { sessionCapabilities: { resume: {} } } } : {}),
          serverCapabilities: {},
          serverInfo: { name: 'acp-echo-agent', version: 'test' },
        },
      });
      return;
    }

    if (method === 'session/new') {
      const sessionId = `sess_${nextSessionId++}`;
      if (nativeState) fs.writeFileSync(nativeState, sessionId);
      if (replayHistory) fs.writeFileSync(nativeState + '.jsonl', '');
      write({ jsonrpc: '2.0', id, result: { sessionId, ...modelState } });
      return;
    }

    if ((method === 'session/load' && loadable) || (method === 'session/resume' && resumable)) {
      const stored = fs.readFileSync(nativeState, 'utf8');
      if (stored !== params.sessionId) {
        write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Fixture session mismatch' } });
        return;
      }
      loadedSession = stored;
      if (replayHistory && method === 'session/load') {
        const updates = fs.readFileSync(nativeState + '.jsonl', 'utf8').trim();
        for (const line of updates ? updates.split('\n') : []) {
          write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: stored, update: JSON.parse(line) } });
        }
      }
      write({ jsonrpc: '2.0', id, result: { ...modelState } });
      return;
    }

    if (method === 'session/prompt') {
      if (process.argv.includes('--protocol-error')) {
        write({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: 'fixture-provider-private-message',
            data: { message: 'fixture-private-body', details: 'fixture-private-details' },
          },
        });
        return;
      }
      const sessionId = params && params.sessionId;
      const prompt = params && Array.isArray(params.prompt) ? params.prompt : [];
      let text = prompt.map((b) => (b && b.type === 'text' ? b.text : '')).join('');
      if (text.startsWith('fixture-require-native-restore:') && sessionId !== loadedSession) {
        write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Expected restored session' } });
        return;
      }
      // Edits the working directory like a coding agent: files, deletions and git commands, from one JSON line.
      // `then` is written after the git commands, `hold` waits for the owner like a permission request and `fail` ends the process abruptly.
      if (text.startsWith('fixture-edit:')) {
        const spec = JSON.parse(text.slice('fixture-edit:'.length).split('\n')[0]);
        const put = (files) => {
          for (const [file, content] of Object.entries(files || {})) {
            fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
            fs.writeFileSync(file, content);
          }
        };
        put(spec.write);
        for (const file of spec.remove || []) fs.rmSync(file, { force: true });
        for (const args of spec.git || []) {
          require('node:child_process').execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args], { stdio: 'ignore' });
        }
        put(spec.then);
        if (spec.fail) process.exit(3);
        if (spec.hold) text = 'fixture-request-permission: hold';
      }
      if (text.startsWith('fixture-request-permission:') || text.startsWith('fixture-request-command:')) {
        pendingTool = { promptId: id, permissionId: 'native-fixture-permission' };
        const command = text.startsWith('fixture-request-command:') ? text.slice('fixture-request-command:'.length) : undefined;
        write({
          jsonrpc: '2.0', id: pendingTool.permissionId, method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: command === undefined
              ? { toolCallId: 'private-fixture-id', kind: 'edit', title: 'private-fixture-title', rawInput: { body: text } }
              : { toolCallId: 'private-fixture-id', kind: 'execute', title: 'fixture command', rawInput: { command } },
            options: [
              { optionId: 'allow-always', kind: 'allow_always', name: 'Always Allow' },
              { optionId: 'allow', kind: 'allow_once', name: 'Allow Once' },
              { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
        return;
      }
      if (text.startsWith('fixture-fs-boundary-probe')) {
        if (probeDir) {
          startFsBoundaryProbe(id, sessionId);
        } else {
          write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing --probe-fs-boundary' } });
        }
        return;
      }
      const payload = `${sessionId === loadedSession ? resumable ? 'resumed' : 'loaded' : 'echo'}:${text}`;
      if (replayHistory) {
        for (const [sessionUpdate, body] of [
          ['user_message_chunk', text], ['agent_thought_chunk', 'fixture-private-thought'], ['agent_message_chunk', payload],
        ]) {
          const update = { sessionUpdate, content: { type: 'text', text: body } };
          fs.appendFileSync(nativeState + '.jsonl', JSON.stringify(update) + '\n');
        }
      }

      // Stream in 2 chunks to validate incremental updates.
      const a = payload.slice(0, Math.ceil(payload.length / 2));
      const b = payload.slice(Math.ceil(payload.length / 2));

      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: a },
          },
        },
      });
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: b },
          },
        },
      });

      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});


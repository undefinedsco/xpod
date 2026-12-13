#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio fixture for lifecycle contract tests: handshake hangs, long
// silence, cancellation receipts and process groups that outlive the root.
//
// Usage: node acp-lifecycle-agent.js <mode> [arg]
//   hang:initialize          - never answer initialize; writes pid to arg
//   hang:session/new         - answer initialize, never answer session/new; writes pid to arg
//   silent:<ms>              - answer normally, stay silent for <ms> then finish
//   chunk-then-cancel:<file> - emit one chunk, wait for session/cancel and ack it
//   chunk-ignore-cancel:<file> - emit one chunk, ignore session/cancel
//   root-exit-child:<file>   - spawn a same-group child, exit root after 250ms
//   prompt-root-exit-child:<file> - spawn a same-group child, exit root on prompt
//
// Every process this fixture spawns stays in the fixture's process group; tests
// only ever signal that group.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
const mode = process.argv[2] || 'silent:0';
const arg = process.argv[3];
const pidFile = process.argv[4];

let nextSessionId = 1;
let activeSessionId = null;
let pendingPromptId = null;

function chunk(text) {
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

if ((mode === 'hang:initialize' || mode === 'hang:session/new') && arg) {
  fs.writeFileSync(arg, String(process.pid));
}

if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid));
}

// The root exits while this same-group child keeps running; the child ignores
// SIGTERM so only a real process-group SIGKILL can reap it after the root dies.
if ((mode === 'root-exit-child' || mode === 'prompt-root-exit-child') && arg) {
  const child = spawn(
    process.execPath,
    [ '-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" ],
    { stdio: 'ignore' },
  );
  fs.writeFileSync(arg, JSON.stringify({ rootPid: process.pid, childPid: child.pid }));
  if (mode === 'root-exit-child') {
    const timer = setTimeout(() => process.exit(0), 250);
    timer.unref?.();
  }
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg && msg.jsonrpc === '2.0' && msg.method === 'session/cancel') {
    if (mode === 'chunk-then-cancel') {
      fs.writeFileSync(arg, 'cancel\n');
      if (pendingPromptId !== null) {
        write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
        pendingPromptId = null;
      }
    }
    if (mode === 'chunk-ignore-cancel' && arg) {
      fs.writeFileSync(arg, 'cancel\n');
    }
    if (mode.startsWith('silent:')) {
      if (pendingPromptId !== null) {
        write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
        pendingPromptId = null;
      }
    }
    return;
  }

  if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
    const { id, method, params } = msg;

    if (method === 'initialize') {
      if (mode === 'hang:initialize') {
        return;
      }
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          serverCapabilities: {},
          serverInfo: { name: 'acp-lifecycle-agent', version: 'test' },
        },
      });
      return;
    }

    if (method === 'session/new') {
      if (mode === 'hang:session/new') {
        return;
      }
      activeSessionId = `sess_${nextSessionId++}`;
      write({ jsonrpc: '2.0', id, result: { sessionId: activeSessionId } });
      return;
    }

    if (method === 'session/prompt') {
      activeSessionId = params && params.sessionId ? params.sessionId : activeSessionId;
      pendingPromptId = id;

      if (mode === 'prompt-root-exit-child') {
        // Exit the root once the turn has really started; its same-group child
        // keeps running so only process-group reaping can reclaim it.
        const timer = setTimeout(() => process.exit(0), 20);
        timer.unref?.();
        return;
      }
      if (mode === 'chunk-then-cancel') {
        chunk('first');
        return;
      }
      if (mode === 'chunk-ignore-cancel') {
        chunk('first');
        return;
      }
      if (mode.startsWith('silent:')) {
        const delay = Number(mode.slice('silent:'.length)) || 0;
        const timer = setTimeout(() => {
          chunk('late');
          if (pendingPromptId !== null) {
            write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
            pendingPromptId = null;
          }
        }, delay);
        timer.unref?.();
        return;
      }
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      pendingPromptId = null;
      return;
    }

    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});

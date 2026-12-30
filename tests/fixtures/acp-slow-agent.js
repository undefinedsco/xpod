#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio fixture for turn timing, cancellation and process exit.
//
// Usage: node acp-slow-agent.js <mode>
//   streaming   - emit chunks every 80ms, then end_turn (slow but healthy)
//   silent      - never emit session/update; honor session/cancel. With a file argument, writes
//                 it once session/prompt arrives so a test can abort a turn that is really in flight.
//   ignore-cancel - never emit updates and ignore session/cancel
//   exit        - exit the process during session/prompt
//   stop:<r>    - emit one chunk then finish with the given ACP stop reason
//   error       - answer session/prompt with a JSON-RPC error

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
const mode = process.argv[2] || 'streaming';
const childPidFile = process.argv[3];
const CHUNKS = ['alpha ', 'beta ', 'gamma ', 'delta ', 'epsilon'];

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
    if (mode === 'ignore-cancel') {
      return;
    }
    if (pendingPromptId !== null) {
      write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
      pendingPromptId = null;
    }
    return;
  }

  if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
    const { id, method } = msg;

    if (method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          serverCapabilities: {},
          serverInfo: { name: 'acp-slow-agent', version: 'test' },
        },
      });
      return;
    }

    if (method === 'session/new') {
      activeSessionId = `sess_${nextSessionId++}`;
      write({ jsonrpc: '2.0', id, result: { sessionId: activeSessionId } });
      return;
    }

    if (method === 'session/prompt') {
      pendingPromptId = id;
      if (mode === 'exit') {
        process.exit(3);
      }
      if (mode === 'error') {
        write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'agent turn failed' } });
        pendingPromptId = null;
        return;
      }
      if (mode.startsWith('stop:')) {
        chunk('partial ');
        write({ jsonrpc: '2.0', id, result: { stopReason: mode.slice('stop:'.length) } });
        pendingPromptId = null;
        return;
      }
      if (mode === 'ignore-cancel') {
        // Long-lived tool subprocess: a cancelled turn must not orphan it.
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        if (childPidFile && child.pid) {
          fs.writeFileSync(childPidFile, String(child.pid));
        }
        return;
      }
      if (mode === 'silent') {
        // Intentionally no progress: the runtime must treat this as an
        // interrupted turn, not a completed one.
        if (childPidFile) fs.writeFileSync(childPidFile, 'prompt-received');
        return;
      }
      let index = 0;
      const timer = setInterval(() => {
        if (index >= CHUNKS.length) {
          clearInterval(timer);
          if (pendingPromptId !== null) {
            write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
            pendingPromptId = null;
          }
          return;
        }
        chunk(CHUNKS[index++]);
      }, 80);
      timer.unref?.();
      return;
    }

    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});

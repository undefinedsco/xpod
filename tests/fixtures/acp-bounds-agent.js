#!/usr/bin/env node
/* eslint-disable no-console */
// ACP transport-bound fixture. Every mode is deterministic and stays inside
// this fixture's process group so tests only ever reap that group.
//
// Usage: node acp-bounds-agent.js <mode> [arg]
//   oversized-stdout <pidFile> - answer the handshake, then emit a large
//                                stdout frame with no newline during prompt
//   non-protocol-stdout        - emit raw log/credential-looking stdout lines
//   env                        - report selected child environment keys
//   request-order              - send two agent->client requests in order and
//                                report the order the replies arrived in
//   pending-forever <pidFile>  - answer initialize; never answer other requests
//   ignore-stdin <pidFile>     - never read stdin; used for write backpressure
//   burst <pidFile>            - emit a large session/update burst and finish

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const mode = process.argv[2] || 'env';
const arg = process.argv[3];

if (arg && (mode === 'oversized-stdout' || mode === 'pending-forever' || mode === 'ignore-stdin' || mode === 'burst')) {
  fs.writeFileSync(arg, String(process.pid));
}

if (mode === 'ignore-stdin') {
  // A child that never reads stdin makes the parent's write buffer the only
  // place outgoing frames can go.
  setInterval(() => {}, 1000);
} else {
  const rl = readline.createInterface({ input: process.stdin });
  run(rl);
}

function run(rl) {
  let nextSessionId = 1;
  let activeSessionId = null;
  let pendingPromptId = null;
  let startedBurstChild = false;
  const ENV_KEYS = [ 'XPOD_ACP_ENV_PROBE', 'XPOD_ACP_HOST_SENTINEL', 'FORCE_COLOR' ];
  const requestOrder = [];
  let expectedReplies = 0;

  function envReport() {
    const report = {};
    for (const key of ENV_KEYS) {
      report[key] = process.env[key] ?? null;
    }
    return report;
  }

  function nonProtocolNoise() {
    // Raw, credential-looking lines on stdout must never reach a consumer.
    process.stdout.write('OPENAI_API_KEY=sk-fixture-stdout-should-not-leak-0123456789\n');
    process.stdout.write('Authorization: Bearer fixture-stdout-token-should-not-leak\n');
    process.stdout.write('plain agent log line that is not JSON-RPC\n');
  }

  function finishPrompt(stopReason = 'end_turn') {
    if (pendingPromptId !== null) {
      write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason } });
      pendingPromptId = null;
    }
  }

  function emitChunk(text) {
    if (!activeSessionId) return;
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

  function startBurst() {
    if (!activeSessionId) return;
    const payload = 'burst-payload-'.repeat(1024);
    const total = 128;
    for (let index = 0; index < total; index += 1) {
      emitChunk(`${index}:${payload}`);
    }
    finishPrompt();
  }

  function startOrderedRequests() {
    expectedReplies = 2;
    write({ jsonrpc: '2.0', id: 41, method: 'client/echo', params: { order: 1 } });
    write({ jsonrpc: '2.0', id: 42, method: 'client/echo', params: { order: 2 } });
  }

  function maybeFinishOrderedRequests() {
    if (mode !== 'request-order' || requestOrder.length < expectedReplies) return;
    emitChunk(JSON.stringify({ order: requestOrder }));
    finishPrompt();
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

    if (mode === 'request-order' && msg && (msg.id === 41 || msg.id === 42) && ('result' in msg || 'error' in msg)) {
      requestOrder.push(msg.id);
      maybeFinishOrderedRequests();
      return;
    }

    if (msg && msg.jsonrpc === '2.0' && msg.method === 'session/cancel') {
      if (mode === 'burst' || mode === 'request-order') {
        finishPrompt('cancelled');
      }
      return;
    }

    if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
      const { id, method, params } = msg;
      if (mode === 'linger-after-exit' && method === 'fixture/final') {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: ['ignore', 'inherit', 'ignore'],
        });
        fs.writeFileSync(arg, String(child.pid));
        child.unref();
        process.exit(0);
      }
      if (mode === 'drain-after-exit' && method === 'fixture/final') {
        const answer = JSON.stringify({ jsonrpc: '2.0', id, result: { drained: true } });
        const prefix = answer.slice(0, 12);
        process.stdout.write(prefix, () => {
          const child = spawn(process.execPath, ['-e',
            'setTimeout(() => process.stdout.write(process.argv[1]), 80)',
            answer.slice(prefix.length),
          ], { stdio: ['ignore', 'inherit', 'ignore'] });
          child.unref();
          process.exit(0);
        });
        return;
      }


      if (method === 'initialize') {
        if (mode === 'non-protocol-stdout') {
          nonProtocolNoise();
        }
        write({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            serverCapabilities: {},
            serverInfo: { name: 'acp-bounds-agent', version: 'test', env: envReport() },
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
        activeSessionId = params && params.sessionId ? params.sessionId : activeSessionId;
        pendingPromptId = id;

        if (mode === 'oversized-stdout') {
          // No newline, far beyond a small test frame cap. The runner must
          // abort on the byte bound instead of buffering forever.
          process.stdout.write('x'.repeat(8 * 1024));
          return;
        }
        if (mode === 'pending-forever') {
          return;
        }
        if (mode === 'non-protocol-stdout') {
          nonProtocolNoise();
        }
        if (mode === 'burst') {
          if (arg && !startedBurstChild) {
            startedBurstChild = true;
            const child = spawn(
              process.execPath,
              [ '-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" ],
              { stdio: 'ignore' },
            );
            fs.writeFileSync(arg, JSON.stringify({ rootPid: process.pid, childPid: child.pid }));
          }
          startBurst();
          return;
        }
        if (mode === 'request-order') {
          startOrderedRequests();
          return;
        }
        emitChunk(JSON.stringify({ env: envReport() }));
        finishPrompt();
        return;
      }

      if (mode === 'pending-forever') {
        // Deliberately never answer: the pending-request bound must abort.
        return;
      }

      write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  });
}

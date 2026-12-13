#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio agent for tests that triggers an unsupported client request
// during a turn, waits for the client's JSON-RPC error, then finishes the
// same prompt with real output.
//
// It supports:
// - initialize
// - session/new
// - session/prompt (sends tool/example request, waits for response, streams output, end_turn)

const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });

let nextSessionId = 1;
let pendingSessionId = null;
let pendingPromptId = null;

function finishAfterTool() {
  if (pendingSessionId) {
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: pendingSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'after-tool' },
        },
      },
    });
  }
  if (pendingPromptId !== null) {
    write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
    pendingPromptId = null;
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
    // Official: answer the in-flight prompt even while waiting on a tool.
    if (pendingPromptId !== null) {
      write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
      pendingPromptId = null;
    }
    return;
  }

  // Tool response/error from client.
  if (msg && msg.jsonrpc === '2.0' && typeof msg.id === 'number' && msg.id === 4242) {
    finishAfterTool();
    return;
  }

  if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
    const { id, method, params } = msg;

    if (method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          serverCapabilities: {},
          serverInfo: { name: 'acp-tool-agent', version: 'test' },
        },
      });
      return;
    }

    if (method === 'session/new') {
      pendingSessionId = `sess_${nextSessionId++}`;
      write({ jsonrpc: '2.0', id, result: { sessionId: pendingSessionId } });
      return;
    }

    if (method === 'session/prompt') {
      pendingSessionId = params && params.sessionId ? params.sessionId : pendingSessionId;
      pendingPromptId = id;

      // Unknown request => should become a client_tool_call.
      write({
        jsonrpc: '2.0',
        id: 4242,
        method: 'tool/example',
        params: { a: 1 },
      });
      return;
    }

    write({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});

#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio fixture for `session/request_permission` (official ACP shape).
//
// It sends one permission request during session/prompt, waits for the client
// response, then echoes the exact JSON-RPC response it received. This makes
// the test assert the wire contract, not a runtime-internal approximation.

const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });

let nextSessionId = 1;
let pendingPromptId = null;
let pendingPermissionId = null;
let activeSessionId = null;
const mode = process.argv[2] || 'with-reject';

function finishTurn(text) {
  if (text) {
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

  if (msg && msg.jsonrpc === '2.0' && typeof msg.id === 'number') {
    if (msg.id === pendingPermissionId) {
      pendingPermissionId = null;
      finishTurn(JSON.stringify({ received: msg.error ? { error: msg.error } : msg.result }));
      return;
    }
  }

  if (msg && msg.jsonrpc === '2.0' && msg.method === 'session/cancel') {
    // Official: the agent MUST still answer the in-flight prompt.
    if (pendingPromptId !== null) {
      write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
      pendingPromptId = null;
    }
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
          serverInfo: { name: 'acp-permission-agent', version: 'test' },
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
      pendingPermissionId = 7001;
      const idOnly = mode === 'announced-tool-call';
      if (idOnly) {
        // Like DSH: the agent explains, announces the tool call, and the request carries only its id.
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I will check the repository status.' } },
          },
        });
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'tool_call', toolCallId: 'call_fixture_1', title: 'bash', kind: 'other',
              status: 'in_progress', rawInput: { command: 'git status' },
            },
          },
        });
      }
      write({
        jsonrpc: '2.0',
        id: pendingPermissionId,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: idOnly ? { toolCallId: 'call_fixture_1' } : {
            toolCallId: 'call_fixture_1',
            title: 'Write fixture file',
            kind: 'edit',
            status: 'pending',
            content: [{ type: 'content', content: { type: 'text', text: 'write file' } }],
          },
          options: mode === 'allow-only'
            ? [ { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' } ]
            : [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
        },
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

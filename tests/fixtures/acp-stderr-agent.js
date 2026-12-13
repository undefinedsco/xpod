#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio agent that emits deliberately noisy stderr, including
// credential-looking fragments, to exercise bounded/redacted diagnostics.

const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
let nextSessionId = 1;

// `split` delivers one credential line in separate stderr writes so the client
// must not print an unredacted fragment from a single chunk.
const mode = process.argv[2] || 'noisy';

const noise = [
  'OPENAI_API_KEY=sk-live-should-not-leak-0123456789\n',
  'Authorization: Bearer supersecret-token-value\n',
  `${'x'.repeat(8 * 1024)}\n`,
];

const splitNoise = [ 'Authorization: Bearer ', 'supersecret-token-value', '\n' ];

function emitNoise(onDone) {
  if (mode !== 'split') {
    for (const chunk of noise) {
      process.stderr.write(chunk);
    }
    onDone();
    return;
  }
  let index = 0;
  const timer = setInterval(() => {
    if (index >= splitNoise.length) {
      clearInterval(timer);
      onDone();
      return;
    }
    process.stderr.write(splitNoise[index++]);
  }, 25);
  timer.unref?.();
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
  if (msg && msg.jsonrpc === '2.0' && typeof msg.method === 'string' && typeof msg.id === 'number') {
    if (msg.method === 'initialize') {
      emitNoise(() => {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            serverCapabilities: {},
            serverInfo: { name: 'acp-stderr-agent', version: 'test' },
          },
        });
      });
      return;
    }
    if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess_${nextSessionId++}` } });
      return;
    }
    if (msg.method === 'session/prompt') {
      write({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stderr-ok' } },
      } });
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});

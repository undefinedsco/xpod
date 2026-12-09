#!/usr/bin/env node
/* eslint-disable no-console */
// ACP stdio agent that negotiates an unsupported protocol version.
// The runtime must refuse the runner instead of guessing.

const readline = require('node:readline');

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });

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
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 99,
        serverCapabilities: {},
        serverInfo: { name: 'acp-protocol-agent', version: 'test' },
      },
    });
  }
});

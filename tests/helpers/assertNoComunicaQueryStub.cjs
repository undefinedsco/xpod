'use strict';

// Test-only preload: acceptance failure if the Comunica query stub was invoked.
process.on('exit', () => {
  const raw = globalThis[Symbol.for('xpod.comunica-query-stub.calls')];
  if ((raw?.invoked ?? 0) > 0) {
    process.stderr.write('XPOD_COMUNICA_QUERY_STUB_CALLED acceptance failure\n');
    process.exitCode = 1;
  }
});

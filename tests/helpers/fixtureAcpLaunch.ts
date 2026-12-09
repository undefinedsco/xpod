import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentProcessLaunch, AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { reviewedClaudeAcpExecutor } from '../../src/api/runs/createReviewedAcpInstallation';

export async function launchFixture(policy: AgentProcessPolicy): Promise<AgentProcessLaunch> {
  // Only the transport is under test here. The actual OS boundary has its own fixture.
  const child = spawn(policy.descriptor.executable, policy.descriptor.args, {
    cwd: policy.workdir, env: policy.env, stdio: 'pipe', detached: true,
  });
  const completed = once(child, 'close').then(([ code, signal ]) => ({ code, signal }));
  await once(child, 'spawn');
  return {
    status: 'launched', technology: 'seatbelt', isolation: 'os-sandbox', verifiedBy: 'runtime-probe',
    evidence: {
      plan: 'fixture', probeExecuted: true, workspaceWrite: true, canaryReadDenied: true, canaryWriteDenied: true,
    },
    executable: {
      id: policy.descriptor.id, path: policy.descriptor.executable, realPath: policy.descriptor.executable,
      sha256: policy.descriptor.sha256, version: policy.descriptor.version.expected,
    },
    command: { path: policy.descriptor.executable, args: policy.descriptor.args },
    sandbox: { launcher: 'fixture', wrapperArgs: [] },
    child, pid: child.pid!, completed, readStderr: () => '',
    terminate: async (signal) => { child.kill(signal); await completed; },
  };
}

export function reviewedClaudeFixture(root: string, replayHistory = false) {
  const adapter = path.join(root, 'claude-agent-acp');
  const cli = path.join(root, 'claude');
  const fixture = path.resolve('tests/fixtures/acp-echo-agent.js');
  const flags = replayHistory ? ['--loadable-session', '--replay-history'] : ['--loadable-session'];
  const adapterBytes = `#!${process.execPath}\nprocess.argv.push(...${JSON.stringify(flags)});\nrequire(${JSON.stringify(fixture)});\n`;
  fs.writeFileSync(adapter, adapterBytes, { mode: 0o755 });
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const pin = (executable: string) => ({ executable, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') });
  return { reviewed: reviewedClaudeAcpExecutor({ adapter: pin(adapter), cli: pin(cli), version: '1.2.3' }), cli: pin(cli) };
}

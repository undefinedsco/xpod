import { describe, expect, it } from 'bun:test';
import { executeContinuation, type ContinueCommandRunner } from '../src/host-sessions/continue';
import { runHostSessionContinueWorkerLoop, type ClaimedContinuationJob } from '../src/host-sessions/worker';

const originalId = 'original-codex-session';
const reply = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fixture reply' } });

function runnerFor(threadId?: string): ContinueCommandRunner {
  return async (input) => {
    expect(input.executable).toBe('codex');
    expect(input.args).toEqual(['exec', 'resume', originalId, '--json', '--skip-git-repo-check', '--', 'fixture prompt']);
    return {
      exitCode: 0,
      stdout: [threadId ? JSON.stringify({ type: 'thread.started', thread_id: threadId }) : '', reply].join('\n'),
      stderr: '',
      timedOut: false,
    };
  };
}

describe('Codex original session continuation', () => {
  it('accepts the reply only when Codex confirms the original session ID', async () => {
    const result = await executeContinuation({ harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt', runner: runnerFor(originalId) });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.newNativeSessionId).toBe(originalId);
    expect(result.strategy).toBe('native-resume');
    expect(result.usedHandoff).toBe(false);
    expect(result.replyText).toBe('fixture reply');
  });

  for (const returnedId of ['different-session', undefined]) {
    it(`rejects an unconfirmed original session (${returnedId ?? 'missing ID'})`, async () => {
      const result = await executeContinuation({ harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt', runner: runnerFor(returnedId) });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Unconfirmed native session was accepted');
      expect(result.code).toBe('session_identity_unconfirmed');
      expect(result).not.toHaveProperty('replyText');
    });
  }

  for (const ids of [['different-session', originalId], [originalId, 'different-session']]) {
    it(`rejects conflicting official Codex identities in either event order (${ids.join(', ')})`, async () => {
      const result = await executeContinuation({
        harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt',
        runner: async () => ({ exitCode: 0, stderr: '', timedOut: false,
          stdout: [...ids.map((id) => JSON.stringify({ type: 'thread.started', thread_id: id })), reply].join('\n') }),
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Conflicting session identities were accepted');
      expect(result.code).toBe('session_identity_unconfirmed');
    });
  }

  it('accepts repeated original identity and ignores unrelated nested message identities', async () => {
    const result = await executeContinuation({
      harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt',
      runner: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdout: [
        { type: 'thread.started', thread_id: originalId },
        { type: 'thread.started', thread_id: originalId },
        { type: 'item.completed', item: { type: 'agent_message', text: 'fixture reply', thread_id: 'nested-other', session_id: 'nested-other' } },
      ].map((record) => JSON.stringify(record)).join('\n') }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.newNativeSessionId).toBe(originalId);
  });

  it.each([
    { session_id: originalId },
    { type: 'item.completed', thread_id: originalId },
    { type: 'thread.started', thread_id: originalId, session_id: 'other-session' },
    { type: 'thread.started', thread_id: originalId, sessionId: 'other-session' },
  ])('does not accept unofficial or contradictory identity evidence (%j)', async (event) => {
    const result = await executeContinuation({
      harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt',
      runner: async () => ({ exitCode: 0, stderr: '', timedOut: false,
        stdout: JSON.stringify(event) + '\n' + reply }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Unofficial session identity was accepted');
    expect(result.code).toBe('session_identity_unconfirmed');
  });

  it('retains explicit fork as a handoff without applying the resume identity contract', async () => {
    const result = await executeContinuation({
      harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt', mode: 'fork',
      runner: async (input) => {
        expect(input.args).toEqual(['exec', 'fixture prompt', '--json']);
        return { exitCode: 0, stdout: JSON.stringify({ type: 'thread.started', thread_id: 'forked-session' }) + '\n' + reply, stderr: '', timedOut: false };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.strategy).toBe('pod-handoff');
    expect(result.usedHandoff).toBe(true);
  });

  it('keeps dry run non-executing', async () => {
    const result = await executeContinuation({ harnessId: 'codex', nativeSessionId: originalId, prompt: 'fixture prompt', dryRun: true, runner: async () => { throw new Error('must not execute'); } });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.dryRun).toBe(true);
  });

  for (const returnedId of [originalId, 'different-session']) {
    it(`reports the verified execution outcome through the existing worker (${returnedId})`, async () => {
      const job: ClaimedContinuationJob = {
        jobId: 'fixture-job', claimToken: 'fixture-claim', ownerWebId: 'https://pod.example/profile/card#me',
        podUrl: 'https://pod.example/', targetDeviceId: 'fixture-device', activeWithinSeconds: 30,
        request: {
          threadId: 'fixture-thread', threadIri: 'https://pod.example/thread', chatIri: 'https://pod.example/chat',
          harnessId: 'codex', harnessName: 'Codex', nativeSessionId: originalId, deviceId: 'fixture-device',
          hostId: 'fixture-host', mode: 'resume', prompt: 'fixture prompt',
        },
      };
      const completions: Array<{ outcome: { ok: boolean; code?: string; replyText?: string; newNativeSessionId?: string } }> = [];
      const stats = await runHostSessionContinueWorkerLoop({
        gatewayUrl: 'https://gateway.example', deviceId: 'fixture-device', once: true,
        auth: { type: 'node', nodeToken: 'fixture-token' }, runner: runnerFor(returnedId),
        fetchImpl: async (input, init) => {
          if (String(input).includes('/device/jobs/next')) return Response.json({ job });
          expect(String(input)).toBe('https://gateway.example/api/host-sessions/device/jobs/fixture-job/complete');
          completions.push(JSON.parse(String(init?.body)));
          return Response.json({});
        },
      });
      expect(completions).toHaveLength(1);
      const outcome = completions[0]!.outcome;
      if (returnedId === originalId) {
        expect(outcome.ok).toBe(true);
        expect(outcome.newNativeSessionId).toBe(originalId);
        expect(stats.completed).toBe(1);
      } else {
        expect(outcome.ok).toBe(false);
        expect(outcome.code).toBe('execution_failed');
        expect(outcome.replyText).toBeUndefined();
        expect(stats.failed).toBe(1);
      }
    });
  }
});

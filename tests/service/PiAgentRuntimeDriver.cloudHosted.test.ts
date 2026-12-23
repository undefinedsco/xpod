import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PiAgentRuntimeDriver } from '../../src/api/runs/PiAgentRuntimeDriver';
import type { AgentRuntimeConfig, AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { LocalSolidFS, type SolidFS } from '../../src/solidfs';

function createBaseInput(workspace: string): RunExecutionInput {
  return {
    runId: 'run-cloud-ephemeral',
    threadId: 'thread-cloud-ephemeral',
    prompt: 'hello',
    conversation: [],
    config: {
      workspace,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: {
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'xpod_inv_v1.test',
        model: 'linx-lite',
      },
    },
  };
}

describe('PiAgentRuntimeDriver Cloud hosted workspace and reasoning passthrough', () => {
  it('emits waiting_runner for unmounted https:// Pod workspace when allowEphemeralPodWorkspace is false or omitted', async () => {
    const workspace = 'https://pod.example/unmounted-user/';
    for (const allowEphemeralPodWorkspace of [undefined, false] as const) {
      const driver = new PiAgentRuntimeDriver({
        agentLoopIsolation: 'sandboxed-process',
        allowEphemeralPodWorkspace,
        sandboxedLoopRunner: async function* () {
          yield { type: 'text', text: 'should not run' };
        },
      });
      const events: AgentRuntimeEvent[] = [];
      for await (const event of driver.start(createBaseInput(workspace))) {
        events.push(event);
      }
      expect(events).toEqual([
        expect.objectContaining({
          type: 'waiting_runner',
          workspace,
        }),
      ]);
    }
  });

  it('prepares a copy-projected ephemeral scratch workspace for an unmounted https:// Pod URL and cleans it up on commit', async () => {
    const workspace = 'https://pod.example/cloud-user/';
    const seenPrepareInputs: Array<Parameters<SolidFS['prepare']>[0]> = [];
    const realSolidFs = new LocalSolidFS();
    let seenWorkdir: string | undefined;

    const solidfs: SolidFS = {
      prepare: async (input) => {
        seenPrepareInputs.push(input);
        expect(input.projection).toBe('copy');
        expect(input.sourcePath).toBeTruthy();
        expect(input.sourcePath!.startsWith(path.join(os.tmpdir(), 'xpod-solidfs-ephemeral'))).toBe(true);
        expect(fs.existsSync(input.sourcePath!)).toBe(true);
        return realSolidFs.prepare(input);
      },
    };

    const driver = new PiAgentRuntimeDriver({
      agentLoopIsolation: 'sandboxed-process',
      allowEphemeralPodWorkspace: true,
      solidfs,
      sandboxedLoopRunner: async function* (_input, workdir) {
        seenWorkdir = workdir;
        expect(fs.existsSync(workdir)).toBe(true);
        yield { type: 'text', text: 'cloud reply' };
      },
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const event of driver.start(createBaseInput(workspace))) {
      events.push(event);
    }

    expect(events).toEqual([{ type: 'text', text: 'cloud reply' }]);
    expect(seenPrepareInputs).toHaveLength(1);
    const ephemeralSourceDir = seenPrepareInputs[0].sourcePath!;
    expect(fs.existsSync(ephemeralSourceDir)).toBe(false);
    if (seenWorkdir) {
      fs.rmSync(path.dirname(seenWorkdir), { recursive: true, force: true });
    }
  });

  it('cleans up the ephemeral scratch source directory when the run errors and rolls back', async () => {
    const workspace = 'https://pod.example/cloud-user-rollback/';
    let ephemeralSourceDir: string | undefined;
    const realSolidFs = new LocalSolidFS();

    const solidfs: SolidFS = {
      prepare: async (input) => {
        ephemeralSourceDir = input.sourcePath;
        expect(ephemeralSourceDir && fs.existsSync(ephemeralSourceDir)).toBe(true);
        return realSolidFs.prepare(input);
      },
    };

    const driver = new PiAgentRuntimeDriver({
      agentLoopIsolation: 'sandboxed-process',
      allowEphemeralPodWorkspace: true,
      solidfs,
      sandboxedLoopRunner: async function* () {
        yield { type: 'error', message: 'boom' };
      },
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const event of driver.start(createBaseInput(workspace))) {
      events.push(event);
    }

    expect(events).toEqual([{ type: 'error', message: 'boom' }]);
    expect(ephemeralSourceDir).toBeTruthy();
    expect(fs.existsSync(ephemeralSourceDir!)).toBe(false);
  });

  it('cleans up the ephemeral scratch source directory when solidfs.prepare throws', async () => {
    const workspace = 'https://pod.example/cloud-user-prepare-fail/';
    let ephemeralSourceDir: string | undefined;

    const prepare = vi.fn(async (input: Parameters<SolidFS['prepare']>[0]) => {
      ephemeralSourceDir = input.sourcePath;
      expect(ephemeralSourceDir && fs.existsSync(ephemeralSourceDir)).toBe(true);
      throw new Error('prepare failed');
    });

    const driver = new PiAgentRuntimeDriver({
      agentLoopIsolation: 'sandboxed-process',
      allowEphemeralPodWorkspace: true,
      solidfs: { prepare },
      sandboxedLoopRunner: async function* () {
        yield { type: 'text', text: 'never reached' };
      },
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const event of driver.start(createBaseInput(workspace))) {
      events.push(event);
    }

    expect(events).toEqual([{ type: 'error', message: 'prepare failed' }]);
    expect(ephemeralSourceDir).toBeTruthy();
    expect(fs.existsSync(ephemeralSourceDir!)).toBe(false);
  });

  it('enables reasoning and compat.supportsReasoningEffort in resolvePiConfig when thinkingLevel is not off, and disables them when off', () => {
    const driver = new PiAgentRuntimeDriver();
    const baseConfig: AgentRuntimeConfig = {
      workspace: pathToFileURL(process.cwd()).href,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: {
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'xpod_inv_v1.test',
        model: 'linx',
      },
    };

    const defaultOff = (driver as any).resolvePiConfig(baseConfig);
    expect(defaultOff.model.reasoning).toBe(false);
    expect(defaultOff.model.compat?.supportsReasoningEffort).toBe(false);

    const explicitOff = (driver as any).resolvePiConfig({
      ...baseConfig,
      agentConfig: { id: 'assistant', model: 'linx', thinkingLevel: 'off' } as unknown as AgentRuntimeConfig['agentConfig'],
    });
    expect(explicitOff.model.reasoning).toBe(false);
    expect(explicitOff.model.compat?.supportsReasoningEffort).toBe(false);

    for (const thinkingLevel of ['minimal', 'low', 'medium', 'high', 'xhigh'] as const) {
      const enabled = (driver as any).resolvePiConfig({
        ...baseConfig,
        agentConfig: { id: 'assistant', model: 'linx', thinkingLevel } as unknown as AgentRuntimeConfig['agentConfig'],
      });
      expect(enabled.model.reasoning).toBe(true);
      expect(enabled.model.compat?.supportsReasoningEffort).toBe(true);
    }
  });
});

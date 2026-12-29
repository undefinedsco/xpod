import { parseArgs } from 'node:util';
import {
  defaultHeadlessRunnerDataDir,
  startHeadlessRunner,
} from '../../runtime/HeadlessRunnerRuntime';

const usage = [
  'xpod runner start [--cloud <url>] [--data <dir>] [--device-id <id>] [--port <port>] [--no-sync-sessions] [--foreground] [--json]',
].join('\n');

export async function runHeadlessRunnerCommand(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      cloud: { type: 'string' },
      data: { type: 'string' },
      'device-id': { type: 'string' },
      port: { type: 'string' },
      'no-sync-sessions': { type: 'boolean' },
      foreground: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  const port = parsed.values.port !== undefined
    ? Number.parseInt(parsed.values.port, 10)
    : undefined;
  if (parsed.values.port !== undefined && (!Number.isInteger(port) || port! < 0 || port! > 65535)) {
    throw new Error(`Invalid --port value: ${parsed.values.port}`);
  }

  const handle = await startHeadlessRunner({
    cloudUrl: parsed.values.cloud,
    dataDir: parsed.values.data ?? defaultHeadlessRunnerDataDir(),
    deviceId: parsed.values['device-id'],
    port,
    syncHostSessions: parsed.values['no-sync-sessions'] ? false : true,
    onLog: message => {
      if (!parsed.values.json) {
        process.stdout.write(`${message}\n`);
      }
    },
  });

  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(handle.status())}\n`);
  }

  await new Promise<void>(resolve => {
    const shutdown = () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.stop().finally(resolve);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

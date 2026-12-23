import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  isApprovableNativeAcpExecutor, loginApprovedNativeAcp, NATIVE_ACP_REVIEW_FILENAME,
} from './ApprovedNativeAcpReview';

const usage = 'xpod api agent-login --review <native-acp-review.json> --device <id> --web-id <WebID> --pod <Pod URL> --workspace <workspace URL> --executor <agy|claude|codex|dsh> [--install-adapter]';

export async function runNativeAcpLoginCommand(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage + '\n');
    return;
  }
  let values;
  try {
    values = parseArgs({ args, options: {
      review: { type: 'string' }, device: { type: 'string' }, 'web-id': { type: 'string' },
      pod: { type: 'string' }, workspace: { type: 'string' }, executor: { type: 'string' },
      'install-adapter': { type: 'boolean' },
    } }).values;
  } catch {
    throw new Error(usage);
  }
  const { review, device, 'web-id': webId, pod, workspace, executor } = values;
  if (!review || path.basename(review) !== NATIVE_ACP_REVIEW_FILENAME ||
      !device || !webId || !pod || !workspace || !isApprovableNativeAcpExecutor(executor)) {
    throw new Error(usage);
  }
  if (executor === 'dsh') {
    // DeepSeek Harness has no vendor login of its own in Xpod; it reuses this
    // Xpod instance's configured models, so there is nothing to sign in to.
    process.stdout.write('DeepSeek Harness (dsh) uses this Xpod instance\'s models and does not need a separate login.\n');
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw new Error('Native login requires an interactive terminal on the execution device');
  }

  const cancellation = new AbortController();
  const abort = () => cancellation.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  process.on('SIGHUP', abort);
  try {
    await loginApprovedNativeAcp({
      reviewRoot: path.dirname(path.resolve(review)), scope: { webId, podIri: pod, deviceId: device }, workspace, executor,
      installAdapter: values['install-adapter'] === true,
      signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(10 * 60_000)]),
    });
    process.stdout.write(executor === 'claude'
      ? 'Claude reported a claude.ai login for the account this workspace uses. '
        + 'Vendor usage, billing and eligibility remain unverified.\n'
      : executor === 'codex'
        ? 'Codex reported a ChatGPT login for the account this workspace uses. '
          + 'Vendor usage, billing and eligibility remain unverified.\n'
        : 'Native login command finished. Runtime authentication must be verified in its next session.\n');
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    process.off('SIGHUP', abort);
  }
}

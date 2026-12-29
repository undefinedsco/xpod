import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import { DataFactory, Writer } from 'n3';

const { literal, namedNode, quad } = DataFactory;
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
const DCTERMS = 'http://purl.org/dc/terms/';
const UDFS = 'https://undefineds.co/ns#';
const WRITE_TIMEOUT_MS = 30_000;
const MAX_ERROR_SUMMARY_LENGTH = 512;
const MAX_ERROR_BODY_BYTES = 4096;
/** Also says that the worker is still running, so readers treat an old announcement as a machine that is off. */
const REFRESH_MS = 5 * 60_000;

export interface AgentWorkerTarget {
  workspace: string;
  runner: string;
  model?: string;
}

export interface AgentWorkerAnnouncementOptions {
  podIri: string;
  deviceId: string;
  /** Optional human-readable device name published as dcterms:title on each WorkerTarget. */
  deviceLabel?: string;
  /** The owner's authenticated fetch, or nothing while there is no usable login. */
  podFetch(): Promise<typeof fetch | undefined>;
}

export interface ResolveDefaultDeviceLabelOptions {
  platform?: NodeJS.Platform;
  execFile?: (file: string, args: readonly string[], options: { encoding: 'utf8'; timeout: number; stdio: ['ignore', 'pipe', 'ignore'] }) => string | Buffer;
  hostname?: () => string;
}

const DEVICE_LABEL_TIMEOUT_MS = 1_500;

export function normalizeDeviceLabel(value: string | undefined): string | undefined {
  const normalized = value?.replace(/\s+/gu, ' ').trim();
  return normalized ? normalized : undefined;
}

export function resolveDefaultDeviceLabel(options: ResolveDefaultDeviceLabelOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    const exec = options.execFile ?? execFileSync;
    try {
      const computerName = exec('scutil', [ '--get', 'ComputerName' ], {
        encoding: 'utf8',
        timeout: DEVICE_LABEL_TIMEOUT_MS,
        stdio: [ 'ignore', 'pipe', 'ignore' ],
      });
      const label = normalizeDeviceLabel(typeof computerName === 'string' ? computerName : computerName.toString('utf8'));
      if (label) return label;
    } catch {
      // Fall back to hostname when scutil is unavailable or times out.
    }
  }
  const host = (options.hostname ?? os.hostname)().trim().replace(/\.local$/iu, '');
  return normalizeDeviceLabel(host);
}

/**
 * Tells the owner's other devices which directories and executors this machine
 * takes tasks for. Without it they only learn of one after it finished a task.
 *
 * Each machine owns one document and replaces it as a whole: a withdrawn
 * directory has to disappear, and hosted Pods do not apply a PATCH that deletes
 * reliably. `@undefineds.co/models` has no such record yet; `WorkerTarget`
 * reuses the predicates of an offered Task until it does.
 */
export class AgentWorkerAnnouncement {
  private announced?: string;
  private announcedAt = 0;

  public constructor(private readonly options: AgentWorkerAnnouncementOptions) {}

  /** Writes only what changed, or what is about to look outdated. */
  public async publish(targets: readonly AgentWorkerTarget[]): Promise<void> {
    const deviceLabel = normalizeDeviceLabel(this.options.deviceLabel);
    const current = JSON.stringify({ targets, ...(deviceLabel ? { deviceLabel } : {}) });
    if (current === this.announced && Date.now() - this.announcedAt < REFRESH_MS) return;
    const podFetch = await this.options.podFetch();
    if (!podFetch) throw new Error('The login no longer opens this Pod');
    const document = agentWorkerAnnouncementIri(this.options.podIri, this.options.deviceId);
    const now = new Date();
    const response = await podFetch(document, {
      method: 'PUT', headers: { 'Content-Type': 'text/turtle' },
      body: serialize(document, this.options.deviceId, deviceLabel, targets, now),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    if (response.ok) {
      await response.body?.cancel();
    } else {
      const detail = await readErrorSummary(response);
      throw new Error(detail
        ? `The Pod answered HTTP ${response.status}: ${detail}`
        : `The Pod answered HTTP ${response.status}`);
    }
    this.announced = current;
    this.announcedAt = now.getTime();
  }
}

export function agentWorkerAnnouncementIri(podIri: string, deviceId: string): string {
  return new URL(`.data/worker/${encodeURIComponent(deviceId)}.ttl`, podIri).href;
}

async function readErrorSummary(response: Response): Promise<string> {
  let raw = '';
  try {
    const reader = response.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      try {
        while (bytes < MAX_ERROR_BODY_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const remaining = MAX_ERROR_BODY_BYTES - bytes;
            raw += decoder.decode(value.subarray(0, remaining), { stream: value.byteLength <= remaining });
            bytes += Math.min(value.byteLength, remaining);
          }
        }
        raw += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
      }
    } else {
      raw = await response.text();
    }
  } catch {
    return '';
  }

  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';

  try {
    const parsed = JSON.parse(normalized) as { name?: unknown; message?: unknown } | null;
    if (parsed && typeof parsed === 'object') {
      const name = typeof parsed.name === 'string' ? parsed.name.replace(/\s+/g, ' ').trim() : '';
      const message = typeof parsed.message === 'string' ? parsed.message.replace(/\s+/g, ' ').trim() : '';
      if (name && message) return `${name}: ${message}`.slice(0, MAX_ERROR_SUMMARY_LENGTH);
      if (message) return message.slice(0, MAX_ERROR_SUMMARY_LENGTH);
      if (name) return name.slice(0, MAX_ERROR_SUMMARY_LENGTH);
    }
  } catch {
    // Non-JSON response body; fall back to truncated plain text.
  }

  return normalized.slice(0, MAX_ERROR_SUMMARY_LENGTH);
}

function serialize(
  document: string,
  deviceId: string,
  deviceLabel: string | undefined,
  targets: readonly AgentWorkerTarget[],
  now: Date,
): string {
  return new Writer().quadsToString(targets.flatMap(({ workspace, runner, model }, index) => {
    const subject = namedNode(`${document}#target-${index + 1}`);
    return [
      quad(subject, namedNode(RDF_TYPE), namedNode(`${UDFS}WorkerTarget`)),
      quad(subject, namedNode(`${UDFS}executionDeviceId`), literal(deviceId)),
      ...(deviceLabel ? [ quad(subject, namedNode(`${DCTERMS}title`), literal(deviceLabel)) ] : []),
      quad(subject, namedNode(`${UDFS}workspace`), namedNode(workspace)),
      quad(subject, namedNode(`${UDFS}runner`), literal(runner)),
      ...(model ? [ quad(subject, namedNode(`${UDFS}model`), literal(model)) ] : []),
      quad(subject, namedNode(`${DCTERMS}modified`), literal(now.toISOString(), namedNode(XSD_DATE_TIME))),
    ];
  }));
}

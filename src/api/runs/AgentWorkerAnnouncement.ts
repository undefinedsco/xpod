import { DataFactory, Writer } from 'n3';

const { literal, namedNode, quad } = DataFactory;
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
const DCTERMS = 'http://purl.org/dc/terms/';
const UDFS = 'https://undefineds.co/ns#';
const WRITE_TIMEOUT_MS = 30_000;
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
  /** The owner's authenticated fetch, or nothing while there is no usable login. */
  podFetch(): Promise<typeof fetch | undefined>;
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
    const current = JSON.stringify(targets);
    if (current === this.announced && Date.now() - this.announcedAt < REFRESH_MS) return;
    const podFetch = await this.options.podFetch();
    if (!podFetch) throw new Error('The login no longer opens this Pod');
    const document = agentWorkerAnnouncementIri(this.options.podIri, this.options.deviceId);
    const now = new Date();
    const response = await podFetch(document, {
      method: 'PUT', headers: { 'Content-Type': 'text/turtle' },
      body: serialize(document, this.options.deviceId, targets, now),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The Pod answered HTTP ${response.status}`);
    this.announced = current;
    this.announcedAt = now.getTime();
  }
}

export function agentWorkerAnnouncementIri(podIri: string, deviceId: string): string {
  return new URL(`.data/worker/${encodeURIComponent(deviceId)}.ttl`, podIri).href;
}

function serialize(document: string, deviceId: string, targets: readonly AgentWorkerTarget[], now: Date): string {
  return new Writer().quadsToString(targets.flatMap(({ workspace, runner, model }, index) => {
    const subject = namedNode(`${document}#target-${index + 1}`);
    return [
      quad(subject, namedNode(RDF_TYPE), namedNode(`${UDFS}WorkerTarget`)),
      quad(subject, namedNode(`${UDFS}executionDeviceId`), literal(deviceId)),
      quad(subject, namedNode(`${UDFS}workspace`), namedNode(workspace)),
      quad(subject, namedNode(`${UDFS}runner`), literal(runner)),
      ...(model ? [ quad(subject, namedNode(`${UDFS}model`), literal(model)) ] : []),
      quad(subject, namedNode(`${DCTERMS}modified`), literal(now.toISOString(), namedNode(XSD_DATE_TIME))),
    ];
  }));
}

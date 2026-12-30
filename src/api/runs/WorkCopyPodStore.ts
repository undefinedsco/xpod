import { drizzle } from '@undefineds.co/drizzle-solid';
import { repositoryResource, taskResource, workCopyResource } from '@undefineds.co/models';
import type { WorkCopyReporter, WorkCopyStateReport } from './ManagedWorkCopies';

/** The owner's Pod as the worker's login sees it. */
export interface WorkCopyPodAccess {
  webId: string;
  podUrl: string;
  fetch(): Promise<typeof fetch | undefined>;
}

/**
 * The shared Pod rows around managed work copies: the repository a task refers to and the lifecycle of
 * each copy. Local paths, source directories, commands and limits never reach this class.
 */
export class WorkCopyPodStore {
  public constructor(private readonly access: WorkCopyPodAccess, private readonly device?: string) {}

  /** Creates the repository resource when this Pod has none under that key, and returns its IRI either way. */
  public async ensureRepository(input: { key: string; title: string; defaultBranch?: string }): Promise<string> {
    const db = await this.open();
    const id = `${input.key}.ttl`;
    const iri = repositoryResource.resolveIriForDatabase(db, { id }) as string;
    const existing = await db.findById(repositoryResource, id);
    if (!existing) {
      await db.insert(repositoryResource).values({
        id, title: input.title, ...(input.defaultBranch && { defaultBranch: input.defaultBranch }),
      });
    }
    return iri;
  }

  /** The reporter ManagedWorkCopies calls for every state change. A failure is retried by `flushReports`. */
  public reporter(extra: (taskId: string) => { runner?: string; accountLabel?: string } = () => ({})): WorkCopyReporter {
    return { report: event => this.reportWorkCopy(event, extra(event.taskId)) };
  }

  public async reportWorkCopy(event: WorkCopyStateReport, extra: { runner?: string; accountLabel?: string } = {}): Promise<void> {
    if (!this.device) throw new Error('A work copy report needs the device id');
    const db = await this.open();
    const id = `${event.copyId}.ttl`;
    const values = {
      status: event.state,
      baseRef: event.baseline,
      ...(event.commit && { baseCommit: event.commit }),
      failureCode: event.failure ?? null,
      ...(extra.runner && { runner: extra.runner }),
      ...(extra.accountLabel && { accountLabel: extra.accountLabel }),
      ...(event.state === 'reclaimed' && { reclaimedAt: new Date(event.at) }),
      updatedAt: new Date(event.at),
    };
    if (await db.findById(workCopyResource, id)) {
      await db.updateById(workCopyResource, id, values);
      return;
    }
    await db.insert(workCopyResource).values({
      id, ...values, device: this.device,
      task: taskResource.resolveIriForDatabase(db, { id: event.taskId }) as string,
      repository: event.repository,
      createdAt: new Date(event.at),
    });
  }

  private async open(): Promise<any> {
    const fetch = await this.access.fetch();
    if (!fetch) throw new Error('The login no longer opens this Pod');
    return drizzle(
      { fetch, info: { webId: this.access.webId, isLoggedIn: true } } as any,
      { podUrl: this.access.podUrl, schema: { repositoryResource, taskResource, workCopyResource } },
    ) as any;
  }
}

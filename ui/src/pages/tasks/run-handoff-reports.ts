import { and, eq, insertExactRecordOnce, type SolidDatabase } from '@undefineds.co/drizzle-solid';
import { ReportKind, ReportStatus, reportResource, runResource, type ReportRow } from '@undefineds.co/models';

type HandoffDatabase = Pick<SolidDatabase, 'resolveRowIri' | 'findById' | 'select' | 'insert' | 'findByResource'>;

export interface HandoffReport {
  iri: string;
  summary: string;
}

export interface HandoffReportDraft {
  key: string;
  createdAt: number;
  summary: string;
}

export function readHandoffDraft(storage: Storage, scopeKey: string): HandoffReportDraft | undefined {
  const text = storage.getItem(scopeKey);
  if (text === null) return undefined;
  const value: HandoffReportDraft = JSON.parse(text);
  if (typeof value?.key !== 'string' || !/^[0-9a-f-]{36}$/u.test(value.key) ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt <= 0 || !Number.isFinite(new Date(value.createdAt).getTime()) ||
      typeof value.summary !== 'string' || !value.summary.trim()) throw new Error('Invalid pending handoff report');
  return value;
}

function scopedRunIri(db: HandoffDatabase, podIri: string, runId: string): string {
  const iri = db.resolveRowIri(runResource, { id: runId });
  const url = new URL(iri);
  if (url.username || url.password || !url.href.startsWith(podIri.endsWith('/') ? podIri : podIri + '/')) {
    throw new Error('The selected Run is outside the active Pod');
  }
  return url.href;
}

/** Only an explicitly selected report is shareable. Its id and timestamp survive ambiguous writes. */
export async function saveHandoffReport(db: HandoffDatabase, podIri: string, webId: string, runId: string, draft: HandoffReportDraft): Promise<HandoffReport> {
  const run = scopedRunIri(db, podIri, runId);
  const createdAt = new Date(draft.createdAt);
  const id = reportResource.buildId({ id: draft.key, run, createdAt });
  const row = {
    id, run, about: run, actor: webId, reportKind: ReportKind.HANDOFF, status: ReportStatus.PUBLISHED,
    summary: draft.summary, createdAt, publishedAt: createdAt, updatedAt: createdAt,
  };
  await insertExactRecordOnce(db, reportResource, id, row);
  const saved = await db.findById(reportResource, id) as ReportRow | null;
  if (!saved || saved.reportKind !== row.reportKind || saved.status !== row.status || saved.actor !== webId ||
      saved.summary !== draft.summary || saved.run !== run || saved.about !== run) {
    throw new Error('Handoff report write could not be confirmed');
  }
  return { iri: db.resolveRowIri(reportResource, saved), summary: saved.summary };
}

export async function listHandoffReports(db: HandoffDatabase, podIri: string, runId: string): Promise<HandoffReport[]> {
  const run = scopedRunIri(db, podIri, runId);
  const rows = await db.select().from(reportResource).where(and(
    eq(reportResource.run, run), eq(reportResource.reportKind, ReportKind.HANDOFF), eq(reportResource.status, ReportStatus.PUBLISHED),
  )) as ReportRow[];
  return rows.map(row => ({ iri: db.resolveRowIri(reportResource, row), summary: row.summary }));
}

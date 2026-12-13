import type { drizzle } from '@undefineds.co/drizzle-solid';
import { approvalResource } from '@undefineds.co/models';

/**
 * Approve the pending writes a live handoff is allowed to perform.
 *
 * The decision is restricted to the fixture owner and to targets named by the
 * caller's allowlist. Every other pending Approval is left untouched, and the
 * returned IRIs are exactly the rows that were updated.
 */
export async function approveLiveHandoffWrites(options: {
  database: ReturnType<typeof drizzle>;
  ownerWebId: string;
  allowedTargets: readonly string[];
}): Promise<string[]> {
  const allowedTargets = new Set(options.allowedTargets);
  const approved: string[] = [];

  const rows = await options.database.select().from(approvalResource);
  for (const row of rows) {
    if (row.status !== 'pending') continue;
    if (row.assignedTo !== options.ownerWebId) continue;
    if (typeof row.target !== 'string' || !allowedTargets.has(row.target)) continue;

    const iri = options.database.resolveRowIri(approvalResource, row);
    const updated = await options.database.updateByIri(approvalResource, iri, {
      status: 'approved',
      resolvedAt: new Date(),
      decisionBy: options.ownerWebId,
    });
    if (updated) approved.push(iri);
  }

  return approved;
}

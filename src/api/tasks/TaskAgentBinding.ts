import type { TaskAuthBindingSnapshot } from './TaskAuthBinding';

/** Program-owned execution identity. No artificial Agent row is written to a user's Pod. */
export const DEFAULT_TASK_AGENT = { iri: 'urn:xpod:agent:pi', runner: 'pi:pi' } as const;
export interface TaskAgentBinding { assignedTo: string; authBinding: TaskAuthBindingSnapshot }

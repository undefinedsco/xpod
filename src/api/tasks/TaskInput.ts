/** The execution side combines the task instruction with its authorized event context. */
export function formatTaskInput(instruction: string, eventPayload?: Record<string, unknown>): string {
  return eventPayload ? `${instruction}\n\nEvent payload:\n${JSON.stringify(eventPayload)}` : instruction;
}

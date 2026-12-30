/** Size limit shared by private device files (registry, review). */
export const PrivateDeviceFileLimit = 64 * 1024;

export type WorkCopyErrorCode =
  | 'repository_not_registered'
  | 'invalid_baseline'
  | 'source_unavailable'
  | 'baseline_not_found'
  | 'unsupported_submodules'
  | 'unsupported_lfs'
  | 'prepare_failed'
  | 'prepare_command_unavailable'
  | 'prepare_command_failed'
  | 'key_conflict'
  | 'copy_not_found'
  | 'invalid_transition'
  | 'storage_unsafe'
  | 'fingerprint_mismatch'
  | 'interrupted'
  | 'check_failed'
  | 'save_failed'
  | 'unsaved_refs';

/**
 * Errors carry a class code and a safe description only. Local paths, git output and
 * other details go to the local log, never into the message that can be reported to a Pod.
 */
export class WorkCopyError extends Error {
  constructor(readonly code: WorkCopyErrorCode, message: string, readonly copyId?: string) {
    super(message);
    this.name = 'WorkCopyError';
  }
}

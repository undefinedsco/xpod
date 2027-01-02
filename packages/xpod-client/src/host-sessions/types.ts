import type { HostHarnessModelOption } from './continue.js';

export type HostHarnessMessageRole = 'user' | 'assistant' | 'system';

export type HostHarnessSessionStatus = 'active' | 'waiting_input' | 'completed';

export type HostHarnessActivityKind = 'command' | 'read' | 'edit' | 'search' | 'tool' | 'subagent';

export interface HostHarnessMessageActivity {
  id: string;
  kind: HostHarnessActivityKind;
  toolName: string;
  label: string;
  detail?: string;
  status?: 'running' | 'completed' | 'failed';
}

export interface HostHarnessSessionMessage {
  key: string;
  role: HostHarnessMessageRole;
  content: string;
  createdAt: string;
  senderName?: string;
  activities?: HostHarnessMessageActivity[];
}

export interface HostHarnessSessionSummary {
  harnessId: string;
  harnessName: string;
  nativeSessionId: string;
  title: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  sourcePath: string;
  status: HostHarnessSessionStatus;
  resumable: boolean;
  canTakeover?: boolean;
  canFork?: boolean;
  canMigrate?: boolean;
  canContinueWhileActive?: boolean;
  canQueueUntilIdle?: boolean;
  executorId?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview?: string;
  messages?: HostHarnessSessionMessage[];
}

export interface HostHarnessScanOptions {
  homeDir?: string;
  cwd?: string;
  limit?: number;
  perHarnessLimit?: number;
  nativeSessionId?: string;
  withMessages?: boolean;
  maxMessages?: number;
  maxMessageChars?: number;
  maxFileBytes?: number;
  harnessIds?: string[];
}

export type HostHarnessFindSessionOptions =
  Omit<HostHarnessScanOptions, 'harnessIds' | 'limit' | 'perHarnessLimit'> & {
    harnessId: string;
    nativeSessionId: string;
  };

export interface HostHarnessSessionScanner {
  readonly id: string;
  readonly displayName: string;
  readonly resumable: boolean;
  readonly canTakeover?: boolean;
  readonly canFork?: boolean;
  readonly executorId?: string;
  scan(options: HostHarnessScanOptions): Promise<HostHarnessSessionSummary[]>;
}

export interface HostHarnessSyncCapability {
  harnessId: string;
  harnessName: string;
  supportsCreate: boolean;
  models?: HostHarnessModelOption[];
}

export interface HostHarnessScanReport {
  sessions: HostHarnessSessionSummary[];
  completeHarnesses: string[];
  truncatedHarnesses: string[];
  failedHarnesses: string[];
}

export interface HostHarnessKeepSessionRef {
  harnessId: string;
  nativeSessionId: string;
}

export interface HostHarnessSyncBatch {
  hostId: string;
  hostName: string;
  deviceId: string;
  syncedAt: string;
  webrtcSupported?: boolean;
  pruneMissing?: boolean;
  scannedHarnesses?: string[];
  keepSessions?: HostHarnessKeepSessionRef[];
  harnesses?: HostHarnessSyncCapability[];
  sessions: HostHarnessSessionSummary[];
}

export const DEFAULT_SCAN_LIMIT = 60;
export const DEFAULT_PER_HARNESS_SCAN_LIMIT = 20;
export const DEFAULT_MAX_MESSAGES = 20;
export const DEFAULT_MAX_MESSAGE_CHARS = 4_000;
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const ACTIVE_SESSION_WINDOW_MS = 10 * 60 * 1000;

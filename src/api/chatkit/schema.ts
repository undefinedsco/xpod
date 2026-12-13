import {
  ChatStatus,
  EvidenceKind,
  MessageRole,
  MessageStatus,
  ReportKind,
  ReportOutcome,
  ReportStatus,
  chatResource,
  evidenceResource,
  messageResource,
  reportResource,
  threadResource,
  type ChatRow,
  type ChatStatusType,
  type EvidenceInsert,
  type EvidenceKindType,
  type EvidenceRow,
  type MessageRoleType,
  type MessageRow,
  type MessageStatusType,
  type ReportInsert,
  type ReportKindType,
  type ReportOutcomeType,
  type ReportRow,
  type ReportStatusType,
  type ReportUpdate,
  type ThreadRow,
  type ThreadStatusType,
} from '@undefineds.co/models';

/**
 * ChatKit adapter schema exports.
 *
 * ChatKit is a protocol/adaptation layer in xpod. Durable Pod resources are
 * owned by @undefineds.co/models; this file only preserves local import names.
 */
export const Chat = chatResource;
export const Thread = threadResource;
export const Message = messageResource;
export const Evidence = evidenceResource;
export const Report = reportResource;

export {
  ChatStatus,
  EvidenceKind,
  MessageRole,
  MessageStatus,
  ReportKind,
  ReportOutcome,
  ReportStatus,
};

export type ChatRecord = ChatRow;
export type ThreadRecord = ThreadRow;
export type MessageRecord = MessageRow;
export type EvidenceRecord = EvidenceRow;
export type EvidenceInsertRecord = EvidenceInsert;
export type ReportRecord = ReportRow;
export type ReportInsertRecord = ReportInsert;
export type ReportUpdateRecord = ReportUpdate;
export type {
  ChatStatusType,
  EvidenceKindType,
  MessageRoleType,
  MessageStatusType,
  ReportKindType,
  ReportOutcomeType,
  ReportStatusType,
  ThreadStatusType,
};

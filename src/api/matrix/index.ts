export { PodMatrixStore, type PodMatrixStoreOptions } from './PodMatrixStore';
export {
  createOwnerRoomMemberAccessGranter,
  grantMatrixRoomContainerAccess,
  type MatrixRoomAccessGrantParams,
  type MatrixRoomAccessMechanism,
  type MatrixRoomAccessResult,
  type OwnerRoomMemberAccessGranterOptions,
} from './MatrixRoomAccess';
export {
  canonicalStorageRoot,
  deriveRoomStorageBinding,
  InMemoryMatrixRoomDirectory,
  SqlMatrixRoomDirectory,
  verifyRoomBinding,
  type MatrixRoomDirectory,
  type MatrixRoomDirectoryTransition,
  type MatrixRoomReference,
  type MatrixRoomReferenceInput,
  type RoomStorageBinding,
  type VerifiedRoomBinding,
} from './MatrixRoomDirectory';
export {
  isMatrixUserId,
  isMatrixUserIdForWebId,
  MATRIX_STORAGE_BINDING_EVENT_TYPE,
  matrixUserIdForWebId,
} from './MatrixIdentity';
export {
  DEFAULT_AUTO_GRANT_MAX_USES,
  DEFAULT_INVITE_EXPIRES_IN_SECONDS,
  InMemoryMatrixRoomInviteStore,
  SqlMatrixRoomInviteStore,
  computeInviteStatus,
  generateInviteToken,
  hashInviteToken,
  toInvitePreview,
  toInvitePublicView,
  verifyInviteTokenHash,
  type CreateRoomInviteInput,
  type CreatedRoomInvite,
  type MatrixInviteJoinMode,
  type MatrixInviteMemberType,
  type MatrixInviteRedemptionStatus,
  type MatrixInviteStatus,
  type MatrixRoomInvitePreview,
  type MatrixRoomInvitePublicView,
  type MatrixRoomInviteRecord,
  type MatrixRoomInviteRedemption,
  type MatrixRoomInviteStore,
} from './MatrixRoomInvites';
export { encodeSyncCursor, parseSyncCursor, type MatrixSyncCursor } from './MatrixSyncCursor';
export {
  createMatrixPodResolver,
  createMatrixStorageVerifier,
  resolveMatrixContext,
  type MatrixPodResolver,
} from './MatrixPodResolver';
export type {
  MatrixAccountInfo,
  MatrixClientEvent,
  MatrixCreateRoomRequest,
  MatrixEventRecord,
  MatrixRoomRecord,
  MatrixSendEventRequest,
  MatrixStore,
  MatrixStoreContext,
  MatrixSyncResponse,
} from './types';

import type { AgentRole } from './AgentRuntimeTypes';

/**
 * Operational role of a device participating in an owner's Xpod deployment.
 *
 * - `workstation`: local machine with code workspaces and/or local ACP/Pi executors
 *   (e.g., Mac mini, developer laptop). May execute both SuperAgent and Worker runs.
 * - `controller`: always-on control-plane or cloud-attached node capable of
 *   hosting SuperAgent coordination and/or Worker runs.
 * - `observer`: human-facing read/approval client (e.g., phone PWA, browser tab).
 *   Must NEVER be admitted as a Run execution target.
 */
export type DeviceRole = 'workstation' | 'controller' | 'observer';

export const DEVICE_ROLES: readonly DeviceRole[] = Object.freeze([
  'workstation',
  'controller',
  'observer',
]);

export function isDeviceRole(value: unknown): value is DeviceRole {
  return value === 'workstation' || value === 'controller' || value === 'observer';
}

export function normalizeDeviceRole(value: unknown, fallback: DeviceRole = 'workstation'): DeviceRole {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase();
  if (isDeviceRole(normalized)) return normalized;
  return fallback;
}

/**
 * Determine whether a device with the given role may accept execution of a Task/Run.
 * Observer devices are always rejected regardless of agent role.
 */
export function canDeviceExecuteAgentRole(
  deviceRole: DeviceRole | undefined,
  _agentRole?: AgentRole,
): boolean {
  if (!deviceRole) return true;
  return deviceRole !== 'observer';
}

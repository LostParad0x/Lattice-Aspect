import { api, type HealthInfo, type NativeHostsStatusInfo } from '../api';
import { managedApi } from '../agents/managed-api';
import { sharedQuery, useShared } from '../queries/shared';

/**
 * Shell-wide readings for the top bar, the navigation and the status bar (2026-10-11): one poll each however many
 * readers, quicker while a managed turn runs. Reading only; nothing here changes anything.
 */
const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
export const managedStatusQuery = sharedQuery(() => managedApi.status(), (last) => (last?.sessions.some((s) => ACTIVE.has(s.execution)) ? 2500 : 7000));
export function useManagedStatus(visible = true) {
  return useShared(managedStatusQuery, visible);
}

export const healthQuery = sharedQuery<HealthInfo>(() => api.health(), () => 20000);
export function useHealth(visible = true) {
  return useShared(healthQuery, visible);
}

export const nativeHostsStatusQuery = sharedQuery<NativeHostsStatusInfo>(() => api.nativeHostsStatus(), () => 20000);
export function useNativeHostsStatus(visible = true) {
  return useShared(nativeHostsStatusQuery, visible);
}

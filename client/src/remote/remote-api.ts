import { approvalToken, request } from '../api';
import { sharedQuery, useShared } from '../queries/shared';
import type { RemoteStatus } from '@shared/remote';
import { useModuleOn } from '../modules';

/**
 * The remote door (2026-10-22; docs/REMOTE-COMPANION.md): its status for Settings and Needs you, polled lightly and more
 * often while a pairing request waits, and its controls. Changes carry this service start's approval token, like
 * confirmations; a refused one is never replayed.
 */
let approval: string | undefined;
async function approved<T>(method: string, url: string, data: unknown = {}): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}

export const remoteQuery = sharedQuery<RemoteStatus>(() => request<RemoteStatus>('GET', '/api/remote/status'), (last) => (last?.pairings.some((p) => p.state === 'pending' || p.state === 'approved') ? 3000 : 8000));
export function useRemoteStatus(visible = true) {
  // not asked while the Remote door module is off (upgrade plan 5.2): Needs you then lists no pairing request
  const on = useModuleOn('remote');
  return useShared(remoteQuery, visible && on);
}

const settle = (s: RemoteStatus) => {
  remoteQuery.set(s);
  return s;
};
const at = (kind: 'pairings' | 'devices', id: string, action = '') => `/api/remote/${kind}/${encodeURIComponent(id)}${action}`;
export const remoteApi = {
  setEnabled: (enabled: boolean) => approved<RemoteStatus>('POST', '/api/remote/switch', { enabled }).then(settle),
  approve: (id: string) => approved<RemoteStatus>('POST', at('pairings', id, '/approve')).then(settle),
  deny: (id: string) => approved<RemoteStatus>('POST', at('pairings', id, '/deny')).then(settle),
  revoke: (id: string) => approved<RemoteStatus>('POST', at('devices', id, '/revoke')).then(settle),
  rename: (id: string, name: string) => approved<RemoteStatus>('PATCH', at('devices', id), { name }).then(settle),
  reset: () => approved<RemoteStatus>('POST', '/api/remote/reset').then(settle),
};

/** What `tailscale serve` should forward to, once, on the PC (docs/REMOTE-COMPANION.md, setup). */
export const serveCommand = (port: number) => `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;

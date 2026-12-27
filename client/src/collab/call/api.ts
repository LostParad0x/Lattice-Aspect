import { approvalToken, ApiError, request } from '../../api';
import type { CallCapture, CallChoicesAnswer, CallEventsAnswer, CallIceAnswer, CallJoinAnswer, CallSettingsView, CallView, IceCandidate, SignalKind } from '@shared/collab/call';

/**
 * The page's client for the shared call (package 6A; the routes are server/collab/call/routes.ts). Reads are the app's
 * ordinary GETs; every change carries this start's approval token, fetched once and again after a refusal (as the Shared
 * projects client does). Nothing here holds TURN credentials or a secret: the ICE answer goes straight to the peer
 * connections, and the TURN secret is sent once from its field and never read back.
 */
let token: string | undefined;
async function change<T>(url: string, data: unknown): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
const base = (projectId: string) => `/api/collab/projects/${encodeURIComponent(projectId)}/call`;

export interface SignalOut { to: string; sid: string; type: SignalKind; sdp: string | null; candidate: IceCandidate | null }

export const callApi = {
  view: (projectId: string) => request<{ view: CallView }>('GET', base(projectId)).then((r) => r.view),
  /** Waits up to the service's poll time for events after `after`; `page` only once this page joined. */
  events: (projectId: string, page: string | null, after: number, signal?: AbortSignal) =>
    fetch(`${base(projectId)}/events?after=${after}${page ? `&page=${encodeURIComponent(page)}` : ''}`, { signal, credentials: 'same-origin' }).then(async (r) => {
      if (!r.ok) { const b = (await r.json().catch(() => ({}))) as { error?: string; code?: string }; throw new ApiError(b.error ?? `The call's events answered ${r.status}.`, r.status, b.code); }
      return r.json() as Promise<CallEventsAnswer>;
    }),
  join: (projectId: string, capture: CallCapture) => change<CallJoinAnswer>(`${base(projectId)}/join`, { capture }),
  leave: (projectId: string, page: string) => change<{ view: CallView }>(`${base(projectId)}/leave`, { page }),
  capture: (projectId: string, page: string, capture: CallCapture) => change<{ view: CallView }>(`${base(projectId)}/capture`, { page, capture }),
  signal: (projectId: string, page: string, s: SignalOut) => change<{ sent: true }>(`${base(projectId)}/signal`, { page, ...s }),
  ice: (projectId: string) => change<CallIceAnswer>(`${base(projectId)}/ice`, {}),
  choices: (projectId: string, choices: Partial<Record<'captions' | 'transcript' | 'recording' | 'mediaToAgents', boolean>>) => change<CallChoicesAnswer>(`${base(projectId)}/choices`, choices),
  settings: () => request<CallSettingsView>('GET', '/api/collab/call/settings'),
  saveSettings: (s: { stunUrls: string[]; turnUrls: string[]; ttlSeconds: number; offerToMembers: boolean }) => change<CallSettingsView>('/api/collab/call/settings', s),
  setSecret: (secret: string | null) => change<CallSettingsView>('/api/collab/call/settings/secret', { secret }),
};

/** The desktop shell's screen and window sources (desktop/preload.cts `capture`), when this page runs in the shell. */
export interface CaptureSource { id: string; name: string; kind: 'screen' | 'window'; thumbnail: string | null }
interface CaptureBridge { sources(): Promise<CaptureSource[] | null>; choose(id: string): Promise<boolean> }
export function captureBridge(): CaptureBridge | null {
  const bridge = (globalThis as { aosDesktop?: { capture?: CaptureBridge } }).aosDesktop?.capture;
  return bridge && typeof bridge.sources === 'function' && typeof bridge.choose === 'function' ? bridge : null;
}

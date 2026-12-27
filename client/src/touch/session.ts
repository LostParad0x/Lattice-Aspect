import { ApiError, approvalToken, request, type HealthInfo } from '../api';
import { issuesApi } from '../issues/api';
import type { RemoteStatus } from '@shared/remote';
import { CaptureController, isUnpaired, type FileStore, type KeyValue } from './capture';
import { TouchCache, browserFileStore, browserKeyValue } from './cache';

/**
 * The touch view's session (docs/issues/notes/E.md): the device's storage, the capture, the cache, and whether the PC can
 * be reached right now. Through the remote door only; the page never claims to work without the PC. How the device learns
 * it was signed out follows the workspace (client/src/api.ts): an answer of 401 REMOTE_UNPAIRED means this device was
 * revoked or its pairing lapsed. The touch view then forgets everything private it kept (the draft, the queued files, the
 * cached lists and details) before it goes to the pairing page, and the pairing page forgets them too when it finds the
 * device unpaired (client/public/remote-pair.js), so a device revoked while the page was closed is cleared at its next visit.
 */
export type Reach = 'checking' | 'ok' | 'unreachable' | 'remote-off' | 'module-off';
export interface ReachState { reach: Reach; at?: string; note?: string }

export const REACH_TEXT: Record<Reach, string> = {
  checking: 'Checking the PC…',
  ok: 'Connected to the PC',
  unreachable: 'The PC cannot be reached',
  'remote-off': 'Remote access is off on the PC',
  'module-off': 'Issues and Releases is off on the PC',
};

export class TouchSession {
  readonly kv: KeyValue;
  readonly files: FileStore;
  readonly cache: TouchCache;
  readonly capture: CaptureController;
  private state: ReachState = { reach: 'checking' };
  private readonly listeners = new Set<() => void>();
  private leaving = false;
  /** Where the page goes once cleared: the touch view's address, which the door answers with its pairing page. */
  private readonly leave: () => void;

  constructor(deps: { kv?: KeyValue; files?: FileStore; leave?: () => void; api?: ConstructorParameters<typeof CaptureController>[0]['api'] } = {}) {
    this.kv = deps.kv ?? browserKeyValue();
    this.files = deps.files ?? browserFileStore();
    this.cache = new TouchCache(this.kv);
    this.leave = deps.leave ?? (() => window.location.replace('/touch'));
    this.capture = new CaptureController({ kv: this.kv, files: this.files, api: deps.api ?? issuesApi, onUnpaired: () => void this.unpaired() });
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.state;
  private set(next: ReachState) { this.state = next; for (const l of this.listeners) { try { l(); } catch { /* one reader */ } } }

  /** Asks the PC whether it is there and whether the feature is on (GET /api/health through the door). */
  async check(): Promise<Reach> {
    try {
      const h = await request<HealthInfo>('GET', '/api/health');
      const on = !h.modules || h.modules.find((m) => m.id === 'issues')?.on !== false;
      this.set({ reach: on ? 'ok' : 'module-off', at: new Date().toISOString() });
    } catch (error) { this.note(error); }
    return this.state.reach;
  }

  /** What a failed request says about the connection; a revoked device is cleared at once. */
  note(error: unknown): void {
    if (isUnpaired(error)) { void this.unpaired(); return; }
    if (error instanceof ApiError) {
      if (error.code === 'REMOTE_OFF') return this.set({ reach: 'remote-off', at: new Date().toISOString() });
      if (error.code === 'MODULE_OFF') return this.set({ reach: 'module-off', at: new Date().toISOString() });
      if (error.status > 0) return; // the PC answered: an ordinary refusal, said where it happened
    }
    this.set({ reach: 'unreachable', at: new Date().toISOString() });
  }
  ok(): void { if (this.state.reach !== 'ok') this.set({ reach: 'ok', at: new Date().toISOString() }); }

  /** Revoked, unpaired or logged out: forget what this device kept, then go to the pairing page. */
  async unpaired(): Promise<void> {
    if (this.leaving) return;
    this.leaving = true;
    this.cache.clear();
    await this.capture.clearPrivate();
    this.leave();
  }

  /** "Unpair this device": the door's own revoke for the device this page runs on, then the same clearing. */
  async logout(): Promise<void> {
    const status = await request<RemoteStatus>('GET', '/api/remote/status');
    const me = status.devices.find((d) => d.current && !d.revokedAt);
    if (!me) throw new ApiError('This page is not running on a paired device.', 409);
    await request('POST', `/api/remote/devices/${encodeURIComponent(me.id)}/revoke`, {}, { 'x-agentic-os-approval': await approvalToken() });
    await this.unpaired();
  }
}

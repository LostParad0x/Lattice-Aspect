import { useMemo } from 'react';
import { approvalToken, request } from '../api';
import { sharedQuery, useShared, type SharedQuery } from '../queries/shared';
import { pushedInterval, pushedQuery, subscribeRoom } from '../queries/live';
import type { RoomFloor, RoomOrdering, RoomSnapshot, RoomSummary } from '@shared/rooms';
import type { AttachmentInfo } from '@shared/attachments';

let token: string | undefined;
async function change<T>(url: string, data: unknown = {}, method = 'POST'): Promise<T> {
  if (!token) token = await approvalToken();
  // A failed change is never replayed; a new token only applies to the next deliberate action.
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}
const base = (id: string) => `/api/rooms/${encodeURIComponent(id)}`;
export interface RoomDraft { text: string; version: string; /** its unsent attachments (2026-11-07), read only */ attachments?: AttachmentInfo[] }
export interface RoomsStorageStatus {
  backend?: 'json' | 'sqlite';
  authoritativeStore: 'legacy-json' | 'sqlite' | 'refused-rollback';
  readOnly?: boolean;
  readOnlyReason?: string | null;
  canExport: boolean;
  canExportSqlite?: boolean;
  hasCutoverSnapshot?: boolean;
  cutoverSnapshotPath?: string;
  rollbackRefusedReason?: string;
  lastExportAt?: string;
  exportEndpoint?: string;
  exportCommand?: string;
}
export interface RoomsExportSummary {
  exportedAt: string;
  roomsJsonPath: string;
  sha256: string;
  backupPath?: string;
  roomsCount: number;
  messagesCount: number;
  deliveriesCount: number;
  teamsCount: number;
  tasksCount: number;
  verifiedEquivalent: true;
}
export interface RoomsExportResult {
  ok: boolean;
  reloaded: boolean;
  export: RoomsExportSummary;
  readOnly: string | null;
  storage: RoomsStorageStatus;
}
export const roomsApi = {
  list: () => request<{ rooms: RoomSummary[]; readOnly: string | null; storage?: RoomsStorageStatus }>('GET', '/api/rooms'),
  storageStatus: () => request<{ readOnly: string | null; storage: RoomsStorageStatus }>('GET', '/api/rooms/storage-status'),
  exportSqlite: () => change<RoomsExportResult>('/api/rooms/export-sqlite'),
  create: (input: { idempotencyKey: string; title: string; participants: Array<{ sessionId: string; handle?: string }>; defaultRecipients?: string[] }) => change<RoomSnapshot>('/api/rooms', input),
  snapshot: (id: string) => request<RoomSnapshot>('GET', base(id)),
  putDraft: (id: string, value: RoomDraft) => change<RoomDraft>(`${base(id)}/draft`, value, 'PUT'),
  /** attachments (2026-11-07): ids of this room's unsent attachments; every addressed participant receives them. */
  send: (id: string, input: { idempotencyKey: string; text: string; recipients?: string[]; draftVersion?: string; clearDraft?: true; attachments?: string[]; /** the team's external Orchestrator (Aura), ticked in the composer (2026-11-08, a box since 2026-11-13) */ externalMentions?: string[]; /** the composer's tick boxes (2026-11-13): the text goes as written, no @handle in it addresses anyone */ literal?: true }) => change<RoomSnapshot>(`${base(id)}/send`, input),
  cancel: (id: string, deliveryId: string) => change<RoomSnapshot>(`${base(id)}/deliveries/${encodeURIComponent(deliveryId)}/cancel`),
  archive: (id: string) => change<RoomSummary[]>(`${base(id)}/archive`),
  setOrdering: (id: string, ordering: RoomOrdering) => change<RoomSnapshot>(base(id), { ordering }, 'PATCH'),
  /** Open floor on or off, and its agent-to-agent turn limit per request (2026-11-07). */
  setFloor: (id: string, input: { floor?: RoomFloor; openTurns?: number }) => change<RoomSnapshot>(base(id), input, 'PATCH'),
};

const queries = new Map<string, SharedQuery<RoomSnapshot>>();
export function roomQuery(id: string) {
  let q = queries.get(id);
  if (!q) {
    // Quick while a delivery is queued or running, slower when the room is idle; with the page's stream up (package A,
    // 2026-11-12) it is read when the stream says the room changed, and polled only as a slow fallback.
    q = pushedQuery(sharedQuery(() => roomsApi.snapshot(id), (last) => last?.deliveries.some(d => d.state === 'queued' || d.state === 'sending') ? pushedInterval(800, 5000) : pushedInterval(3000, 15_000)), (changed) => subscribeRoom(id, changed));
    queries.set(id, q);
  }
  return q;
}
const idle = sharedQuery<RoomSnapshot>(() => new Promise<RoomSnapshot>(() => undefined), () => 3_600_000);
export function useRoom(id: string | undefined, visible = true) {
  const q = useMemo(() => id ? roomQuery(id) : idle, [id]);
  return useShared(q, visible && !!id);
}

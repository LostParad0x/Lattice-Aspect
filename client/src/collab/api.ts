import { approvalToken, ApiError, request } from '../api';
import type {
  CollabAttachAnswer, CollabCommandsAnswer, CollabConnectionInput, CollabConnectionView, CollabForgetAnswer, CollabInvitationAnswer, CollabInvitationView, CollabInviteRole, CollabJoinAnswer,
  CollabJoinPreview, CollabLeaveAnswer, CollabOpenAnswer, CollabProjectDetail, CollabProjectsAnswer, CollabShareAnswer, CollabSharePreview, CollabReconnectAnswer, CollabReconnectLink,
} from '@shared/collab/api';
import type {
  IdentityAuthoriseResult, IdentityConfirm, IdentityDevices, IdentityFloorConfirm, IdentityFloorPreview, IdentityImportPreview, IdentityRecoverDeviceResult,
  IdentityRestoreResult, IdentityRevokeResult, IdentityStatus,
} from '@shared/collab/identity-api';
import type { SignedStatement } from '@shared/collab/protocol';

/**
 * The page's typed client for Shared projects (package 3A; the routes are 2E's and 1D's, docs/collab/progress/2E.md and
 * 1D.md). Reads are the app's ordinary GETs (the page key rides in its cookie). Every change also carries this start's
 * approval token, fetched once and fetched again after a refusal, as the issues client does: a refused change is never
 * sent again by itself.
 *
 * Nothing here keeps what it sends or gets back: an invitation's text and code, a passphrase or a backup file pass
 * through these functions to the caller and are held nowhere in this module (the "shown once" rule, tested).
 */
let token: string | undefined;
async function change<T>(method: string, url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
/** A change with this start's approval token, for the shared project's own tabs (package 3E's room client uses it). */
export const collabChange = change;
const e = encodeURIComponent;
const project = (id: string) => `/api/collab/projects/${e(id)}`;

/** A fresh request key (8 to 64 letters, digits, dashes): the same key again after a lost answer makes nothing twice. */
export const newRequestKey = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);

export type ForgetAnswer = CollabForgetAnswer;
export type JoinDestination = { kind: 'new'; name: string; folder: string } | { kind: 'attach'; localProjectId: string };

export const collabApi = {
  // ---------------------------------------------------------------- reads
  projects: () => request<CollabProjectsAnswer>('GET', '/api/collab/projects'),
  project: (id: string) => request<CollabProjectDetail>('GET', project(id)),
  /** The next page of a project's members: the detail again, its `people` starting after `peopleAfter` (a `peopleNext`). */
  projectPeople: (id: string, peopleAfter: string) => request<CollabProjectDetail>('GET', `${project(id)}?peopleAfter=${e(peopleAfter)}`),
  invitations: (id: string) => request<{ invitations: CollabInvitationView[] }>('GET', `${project(id)}/invitations`),
  commands: (id: string) => request<CollabCommandsAnswer>('GET', `${project(id)}/commands`),
  connection: () => request<CollabConnectionView>('GET', '/api/collab/connection'),
  diagnostics: () => request<Record<string, unknown>>('GET', '/api/collab/diagnostics'),

  // ---------------------------------------------------------------- share, invite, join
  previewShare: (localProjectId: string, name?: string) => change<CollabSharePreview>('POST', '/api/collab/projects/preview', { localProjectId, ...(name ? { name } : {}) }),
  share: (localProjectId: string, name: string | undefined, requestKey: string) => change<CollabShareAnswer>('POST', '/api/collab/projects', { localProjectId, ...(name ? { name } : {}), requestKey }),
  invite: (id: string, input: { role: CollabInviteRole; lifetimeMinutes: number; route: { kind: 'lan'; addresses: string[] } | { kind: 'relay' } | { kind: 'auto' }; requestKey: string }) => change<CollabInvitationAnswer>('POST', `${project(id)}/invitations`, input),
  /** Package Z2: where this PC hosts a project now, for a member whose address changed while this PC's did too. */
  reconnectLink: (id: string) => request<CollabReconnectLink>('GET', `${project(id)}/reconnect-link`),
  /** Package Z2: a host's reconnect link, used on a member's PC. */
  reconnect: (text: string) => change<CollabReconnectAnswer>('POST', '/api/collab/join/reconnect', { text }),
  cancelInvitation: (id: string, invitationId: string) => change<{ cancelled: boolean }>('DELETE', `${project(id)}/invitations/${e(invitationId)}`, undefined),
  previewJoin: (text: string) => change<CollabJoinPreview>('POST', '/api/collab/join/preview', { text }),
  join: (text: string, destination: JoinDestination, requestKey: string) => change<CollabJoinAnswer>('POST', '/api/collab/join', { text, destination, requestKey }),
  leave: (id: string) => change<CollabLeaveAnswer>('POST', `${project(id)}/leave`, {}),
  open: (id: string) => change<CollabOpenAnswer>('POST', `${project(id)}/open`, {}),
  /** A shared project this PC holds that no local project carries (a join whose local side failed): give it one. */
  attach: (id: string, destination: JoinDestination) => change<CollabAttachAnswer>('POST', `${project(id)}/attach`, { destination }),
  retry: (id: string) => change<{ projectId: string; state: string; stateLabel: string }>('POST', `${project(id)}/retry`, {}),
  /** `strand`: the person's other devices a first refusal (devices-stranded) named, sent only after the second confirm. */
  forget: (id: string, strand?: string[]) => change<ForgetAnswer>('POST', `${project(id)}/forget`, { confirm: id, ...(strand?.length ? { strand } : {}) }),
  unlock: () => change<{ unlocked: true; handedOver: boolean }>('POST', '/api/collab/unlock', {}),

  // ---------------------------------------------------------------- connection
  saveConnection: (input: CollabConnectionInput) => change<CollabConnectionView>('POST', '/api/collab/connection', input),
  setGrant: (grant: string | null) => change<{ grant: 'set' | 'not set' }>('POST', '/api/collab/connection/grant', { grant }),

  // ---------------------------------------------------------------- identity (1D)
  identity: () => request<IdentityStatus>('GET', '/api/collab/identity'),
  devices: () => request<IdentityDevices>('GET', '/api/collab/identity/devices'),
  create: (displayName: string, deviceLabel?: string) => change<IdentityStatus>('POST', '/api/collab/identity/create', { displayName, ...(deviceLabel ? { deviceLabel } : {}) }),
  prepareDevice: (input: { displayName?: string; deviceLabel?: string; confirm?: IdentityConfirm }) => change<IdentityStatus>('POST', '/api/collab/identity/prepare-device', input),
  fresh: (input: { displayName: string; deviceLabel?: string; confirm?: IdentityConfirm }) => change<IdentityStatus>('POST', '/api/collab/identity/fresh', input),
  restore: (input: { file: string; passphrase: string; confirm?: IdentityConfirm }) => change<IdentityRestoreResult>('POST', '/api/collab/identity/restore', input),
  recoverDevice: (confirm: IdentityConfirm) => change<IdentityRecoverDeviceResult>('POST', '/api/collab/identity/recover-device', { confirm }),
  profile: (input: { displayName?: string; deviceLabel?: string }) => change<IdentityStatus>('POST', '/api/collab/identity/profile', input),
  authorise: (code: string, label?: string) => change<IdentityAuthoriseResult>('POST', '/api/collab/identity/devices/authorise', { code, ...(label ? { label } : {}) }),
  previewImport: (code: string) => change<IdentityImportPreview>('POST', '/api/collab/identity/devices/import/preview', { code }),
  importDelegation: (code: string, personId: string) => change<IdentityStatus>('POST', '/api/collab/identity/devices/import', { code, personId }),
  revoke: (deviceId: string) => change<IdentityRevokeResult>('POST', '/api/collab/identity/devices/revoke', { deviceId }),
  lock: () => change<{ ok: true }>('POST', '/api/collab/identity/lock', {}),
  previewFloor: (statement: SignedStatement) => change<IdentityFloorPreview>('POST', '/api/collab/identity/raise-floor/preview', { statement }),
  raiseFloor: (statement: SignedStatement, confirm: IdentityFloorConfirm) => change<unknown>('POST', '/api/collab/identity/raise-floor', { statement, confirm }),
  /**
   * The encrypted backup file (POST /backup answers bytes, not JSON, so this is the one change made with fetch itself, as
   * the issues bundle export is): the passphrase goes in the body once and is kept nowhere here.
   */
  async backup(passphrase: string): Promise<{ blob: Blob; fileName: string }> {
    if (!token) token = await approvalToken();
    const res = await fetch('/api/collab/identity/backup', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-agentic-os-approval': token }, body: JSON.stringify({ passphrase }) });
    if (!res.ok) {
      let data: { error?: string; code?: string; issues?: string[] } = {};
      try { data = await res.json(); } catch { /* not JSON */ }
      if (res.status === 403) token = undefined;
      throw new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data.code, data.issues, data);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'lattice-aspect-identity.lattice-identity';
    return { blob: await res.blob(), fileName: name };
  },
  /** The sanitized diagnostics file (package 8A): codes, counts, versions and times only, saved by the caller. */
  async diagnosticsExport(): Promise<{ blob: Blob; fileName: string }> {
    const res = await fetch('/api/collab/diagnostics/export', { credentials: 'same-origin' });
    if (!res.ok) {
      let data: { error?: string; code?: string } = {};
      try { data = await res.json(); } catch { /* not JSON */ }
      throw new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data.code, undefined, data);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'lattice-aspect-shared-projects-diagnostics.json';
    return { blob: await res.blob(), fileName: name };
  },
};

export type CollabApi = typeof collabApi;

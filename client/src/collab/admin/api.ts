import type { AccessView, AdminView, BackupInfo, ExportInfo, ImportInfo, RetentionPolicy } from '@shared/collab/lifecycle';
import type { DurabilityState } from '@shared/collab/protocol';
import { change, enc, projectBase, read, upload } from '../tabkit/client';
import { projectRead } from '../tabkit/reads';

/**
 * The administration tab's client over package 7B's 25 routes (server/collab/lifecycle/routes.ts). Reads: the
 * administration view, ownership and its history, retention, backups, the audit history and "who can access this?".
 * Changes: the seven lifecycle actions, backup and restore, export and import, retention. A backup's passphrase goes into
 * one request (the body for a backup, a header for a restore) and is kept nowhere here.
 */

export interface Written { commandKey: string; durability: DurabilityState; code: string | null }
export interface AuditEntry { seq: number; type: string; actor: { personId: string; deviceId: string; agent: string | null }; target: { type: string; id: string }; issuedAt: number; redacted: boolean }
export interface OwnershipAnswer { owners: string[]; transfer: { from: string; to: string } | null; hostDeviceId: string; history: Array<{ seq: number; type: string; from: string | null; to: string | null; by: string; issuedAt: number }>; historyFrom: 'log' | 'copy' }
export interface RetentionAnswer {
  policy: RetentionPolicy;
  from: 'project' | 'defaults';
  lastRun: { at: number; removed: { content: number; untracked: number; transfers: number; documentEpochs: number }; kept: { referenced: number }; notApplied: Array<{ field: string; reason: string }> } | null;
  offline: { supported: string; needsSnapshot: boolean; draftsKept: number; note: string | null };
}
export interface KeptDrafts { keptId: string | null; commands: number; documents: number }

const l = (id: string) => `${projectBase(id)}/lifecycle`;

export const adminApi = {
  admin: (projectId: string) => read<AdminView>(`${l(projectId)}/admin`),
  ownership: (projectId: string) => read<OwnershipAnswer>(`${l(projectId)}/ownership`),
  retention: (projectId: string) => read<RetentionAnswer>(`${l(projectId)}/retention`),
  backups: (projectId: string) => read<{ backups: BackupInfo[] }>(`${l(projectId)}/backups`),
  audit: (projectId: string, after?: number) => read<{ entries: AuditEntry[]; next: number | null }>(`${l(projectId)}/audit?limit=50${after !== undefined ? `&after=${after}` : ''}`),
  access: (projectId: string, q: { scope: string } | { resource: string }) => read<AccessView>(`${l(projectId)}/access?${'scope' in q ? `scope=${enc(q.scope)}` : `resource=${enc(q.resource)}`}`),
  backupUrl: (projectId: string, backupId: string) => `${l(projectId)}/backups/${enc(backupId)}`,
  exportUrl: (projectId: string, exportId: string) => `${l(projectId)}/exports/${enc(exportId)}`,

  leaveSession: (projectId: string) => change<{ presence: 'away' | 'not-connected' | 'host'; membershipKept: true; hosting: 'this-device' | 'another-device'; ownedRuns: number; notes: string[] }>(`${l(projectId)}/leave-session`, {}),
  leave: (projectId: string, body: { outcome?: 'archive' | 'delete'; keepDrafts: boolean }, requestKey: string) => change<Written & { left: boolean; stillHosting: boolean; keptDrafts: KeptDrafts; notes: string[] }>(`${l(projectId)}/leave`, { ...body, requestKey }),
  stopHosting: (projectId: string, mode: 'unavailable' | 'archive', requestKey: string, note?: string) => change<Written & { mode: 'unavailable' | 'archive'; stopped: boolean; peersConnected: number; otherMembers: number; notes: string[] }>(`${l(projectId)}/stop-hosting`, { mode, ...(note ? { note } : {}), requestKey }),
  resumeHosting: (projectId: string, requestKey: string) => change<Written & { notes: string[] }>(`${l(projectId)}/resume-hosting`, { requestKey }),
  offerOwnership: (projectId: string, to: string, requestKey: string) => change<Written>(`${l(projectId)}/ownership/offer`, { to, requestKey }),
  acceptOwnership: (projectId: string, requestKey: string) => change<Written>(`${l(projectId)}/ownership/accept`, { requestKey }),
  cancelOwnership: (projectId: string, requestKey: string) => change<Written>(`${l(projectId)}/ownership/cancel`, { requestKey }),
  archive: (projectId: string, requestKey: string, note?: string) => change<Written>(`${l(projectId)}/archive`, { ...(note ? { note } : {}), requestKey }),
  restore: (projectId: string, requestKey: string, note?: string) => change<Written>(`${l(projectId)}/restore`, { ...(note ? { note } : {}), requestKey }),
  delete: (projectId: string, body: { confirmName: string; retainDays: number; export: boolean }, requestKey: string) => change<Written & { exportId: string | null; devicesWithCopies: number; notes: string[] }>(`${l(projectId)}/delete`, { ...body, requestKey }),
  removeCopy: (projectId: string, keepDrafts: boolean, strand?: string[]) => change<{ removed: boolean; keptDrafts: KeptDrafts; notes: string[] }>(`${l(projectId)}/remove-copy`, { projectId, keepDrafts, ...(strand?.length ? { strand } : {}) }),
  backup: (projectId: string, passphrase: string) => change<BackupInfo>(`${l(projectId)}/backups`, { passphrase }),
  restoreBackup: (projectId: string, file: Blob, passphrase: string) => upload<{ restored: { projectId: string; headSeq: number; headHash: string | null; events: number; blobs: number; documents: number }; notes: string[] }>(`${l(projectId)}/restore-backup`, file, { 'x-lattice-passphrase': passphrase }),
  export: (projectId: string) => change<ExportInfo>(`${l(projectId)}/export`, {}),
  import: (projectId: string, file: Blob) => upload<ImportInfo>(`${l(projectId)}/import`, file),
  setRetention: (projectId: string, policy: RetentionPolicy, requestKey: string) => change<Written>(`${l(projectId)}/retention`, { policy, requestKey }),
  runRetention: (projectId: string) => change<NonNullable<RetentionAnswer['lastRun']>>(`${l(projectId)}/retention/run`, {}),
};
export type AdminApi = typeof adminApi;

export const adminRead = projectRead((id) => adminApi.admin(id), 8_000, 45_000);
export const ownershipRead = projectRead((id) => adminApi.ownership(id), 10_000, 60_000);
export const retentionRead = projectRead((id) => adminApi.retention(id), 15_000, 90_000);
export const auditRead = projectRead((id) => adminApi.audit(id), 10_000, 60_000);

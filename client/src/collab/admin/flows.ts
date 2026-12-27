import type { AdminView, RetentionPolicy } from '@shared/collab/lifecycle';
import { ApiError } from '../../api';
import type { AdminApi } from './api';
import { RETENTION_FIELDS } from './words';

/**
 * The administration tab's steps as plain functions (package P3). Who may do what is decided by the host; these decide
 * what the page offers and say why something is not offered, so a control is never shown that would only be refused.
 */

type Api = Pick<AdminApi, keyof AdminApi>;

export const BACKUP_PASSPHRASE_MIN = 12;
export const BACKUP_PASSPHRASE_MAX = 1024;

/** This PC's person in the administration view: the member one of whose devices is this one. */
export const meIn = (a: AdminView): string | null => a.members.find((m) => m.devices.some((d) => d.thisDevice))?.personId ?? null;
export const isOwner = (a: AdminView, me: string | null): boolean => !!me && a.owners.includes(me);
/** The last active owner can leave only with the project archived or deleted. */
export const lastOwner = (a: AdminView, me: string | null): boolean => isOwner(a, me) && a.owners.filter((o) => a.members.some((m) => m.personId === o && m.status === 'active')).length <= 1;
export const hosts = (a: AdminView): boolean => a.project.role === 'host';

/** What a backup passphrase still needs (empty: it can be used). Never kept: the caller clears it once it is sent. */
export function backupPassphraseProblems(pass: string, again: string): string[] {
  const out: string[] = [];
  if ([...pass].length < BACKUP_PASSPHRASE_MIN) out.push(`At least ${BACKUP_PASSPHRASE_MIN} characters (${[...pass].length} so far).`);
  if (pass.length > BACKUP_PASSPHRASE_MAX) out.push(`At most ${BACKUP_PASSPHRASE_MAX} characters.`);
  if (again !== pass) out.push(again ? 'The two passphrases differ.' : 'Enter it a second time.');
  return out;
}

/** What is wrong with a retention form (empty: it can be saved). */
export function retentionProblems(p: RetentionPolicy): string[] {
  const out: string[] = [];
  for (const f of RETENTION_FIELDS) {
    const v = p[f.key];
    if (!Number.isInteger(v) || v < f.min || v > f.max) out.push(`${f.label}: a whole number from ${f.min} to ${f.max} ${f.unit}.`);
  }
  return out;
}

/** The delete form: the name typed exactly, the days the host keeps the history, an export first or not. */
export function deleteProblems(name: string, typed: string, retainDays: number): string[] {
  const out: string[] = [];
  if (typed !== name) out.push('Type the project’s name exactly as shown.');
  if (!Number.isInteger(retainDays) || retainDays < 0 || retainDays > 3650) out.push('Days kept: a whole number from 0 to 3650.');
  return out;
}

/**
 * Removing this PC's copy: the first request, and when the service names devices of the person's own that hold the project
 * through this PC (DEVICES_STRANDED), the second confirm sends them as `strand`. Any other refusal is passed back as it is.
 */
export async function removeCopy(api: Api, projectId: string, keepDrafts: boolean, confirmStranded: (devices: string[]) => Promise<boolean>) {
  try {
    return await api.removeCopy(projectId, keepDrafts);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'DEVICES_STRANDED') throw error;
    const devices = Array.isArray(error.payload?.devices) ? (error.payload.devices as unknown[]).filter((d): d is string => typeof d === 'string').slice(0, 64) : [];
    if (!devices.length || !(await confirmStranded(devices))) return null;
    return api.removeCopy(projectId, keepDrafts, devices);
  }
}

/** Reads a chosen file whole (a backup to restore, an export to import), within the bound the routes take. */
export const UPLOAD_MAX = 256 * 1024 * 1024;
export function fileProblem(file: File | null): string | null {
  if (!file) return 'Choose a file.';
  if (file.size === 0) return 'That file is empty.';
  if (file.size > UPLOAD_MAX) return 'That file is larger than 256 MB.';
  return null;
}

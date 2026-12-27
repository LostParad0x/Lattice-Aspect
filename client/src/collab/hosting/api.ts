import type { HostingStatus, ReconcileItem, RecoveryReport } from '@shared/collab/hosting';
import { change, enc, projectBase, read } from '../tabkit/client';
import { projectRead } from '../tabkit/reads';

/**
 * What the Hosting tab reads and sends (package 7C, on 7A's routes under `/api/collab/projects/:id/hosting` and
 * `/recovery`). Reads are the app's ordinary GETs; every change carries this start's approval token (the tabkit client).
 * A move or a recovery is a durable state machine in the engine: the tab reads where it stands and never keeps it itself.
 */

export interface Done { done: boolean; code: string | null; detail: string | null }

/** Read often while a move runs (its steps take seconds), otherwise every few seconds; pushed changes read at once. */
export const statusRead = projectRead<HostingStatus>(async (projectId) => (await read<{ status: HostingStatus }>(`${projectBase(projectId)}/hosting`)).status, 1_500, 15_000);
export const recoveryRead = projectRead<RecoveryReport>(async (projectId) => (await read<{ report: RecoveryReport }>(`${projectBase(projectId)}/recovery`)).report, 10_000, 30_000);
export const reconcileRead = projectRead<ReconcileItem[]>(async (projectId) => (await read<{ items: ReconcileItem[] }>(`${projectBase(projectId)}/recovery/reconcile`)).items, 5_000, 30_000);

export const hostingApi = {
  ready: (projectId: string) => change<Done>(`${projectBase(projectId)}/hosting/ready`, {}),
  standby: (projectId: string, deviceId: string | null) => change<Done>(`${projectBase(projectId)}/hosting/standby`, { deviceId }),
  move: (projectId: string, to: string) => change<Done & { moveId: string | null }>(`${projectBase(projectId)}/hosting/move`, { to }),
  cancel: (projectId: string) => change<Done>(`${projectBase(projectId)}/hosting/move/cancel`, {}),
  recover: (projectId: string) => change<{ done: boolean; reasons: string[]; incarnationId: string | null }>(`${projectBase(projectId)}/recovery/recover`, { confirm: true }),
  recognise: (projectId: string, incarnationId: string) => change<Done>(`${projectBase(projectId)}/recovery/recognise`, { incarnationId }),
  repoint: (projectId: string, peerId: string, addrs: string[]) => change<Done>(`${projectBase(projectId)}/recovery/repoint`, { peerId, addrs }),
  decide: (projectId: string, id: string, accept: boolean) => change<Done>(`${projectBase(projectId)}/recovery/reconcile/${enc(id)}`, { accept }),
  join: (projectId: string) => change<Done>(`${projectBase(projectId)}/recovery/join`, {}),
};

export const refreshHosting = (projectId: string): void => { statusRead.refresh(projectId); recoveryRead.refresh(projectId); reconcileRead.refresh(projectId); };

import type { ComputeJob, PreviewShareView, TerminalAccess, TerminalShareView } from '@shared/collab/share';
import type { ComputeReport } from '@shared/compute';
import type { DurabilityState } from '@shared/collab/protocol';
import { wsApi, type TerminalRecord } from '../../workspaces/api';
import { change, enc, projectBase, read } from '../tabkit/client';
import { projectRead } from '../tabkit/reads';

/**
 * The terminals and previews tabs' client over package 6B's sixteen routes (server/collab/share/routes.ts). A share is
 * one particular terminal session or one local port its owner offered; watching, typing and opening are separate grants
 * The owner gives each person, and a role alone never reaches one. This PC's own Terminal sessions come from the Terminal
 * panel's own list (GET /api/terminals): only a live one can be offered.
 */

export type ShareLink = { status: 'connecting' | 'live' | 'disconnected'; reason: string | null };
export type TerminalItem = TerminalShareView & { offeredHere: boolean; watch: ShareLink | null };
export type PreviewItem = PreviewShareView & { offeredHere: boolean; tunnel: (ShareLink & { port: number | null }) | null };
export interface Written { commandKey: string; durability: DurabilityState; code: string | null }
export interface Output { watch: ShareLink | null; from: number; offset: number; reset: boolean; data: string }

const t = (id: string, tid?: string) => `${projectBase(id)}/terminals${tid ? `/${enc(tid)}` : ''}`;
const p = (id: string, pid?: string) => `${projectBase(id)}/previews${pid ? `/${enc(pid)}` : ''}`;

export const shareApi = {
  terminals: (projectId: string) => read<{ terminals: TerminalItem[] }>(t(projectId)),
  localSessions: (): Promise<TerminalRecord[]> => wsApi.terminals().then((r) => r.sessions.filter((s) => s.live)),
  offerTerminal: (projectId: string, terminalId: string, label: string, requestKey: string) => change<Written & { terminalId: string }>(t(projectId), { terminalId, label, requestKey }),
  grantTerminal: (projectId: string, tid: string, personId: string, access: TerminalAccess, requestKey: string) => change<Written>(`${t(projectId, tid)}/grants`, { personId, access, requestKey }),
  control: (projectId: string, tid: string, take: boolean, requestKey: string) => change<Written>(`${t(projectId, tid)}/control`, { take, requestKey }),
  reclaim: (projectId: string, tid: string, requestKey: string) => change<Written & { immediate: boolean }>(`${t(projectId, tid)}/reclaim`, { requestKey }),
  stopTerminal: (projectId: string, tid: string, requestKey: string) => change<Written & { immediate: boolean }>(`${t(projectId, tid)}/stop`, { requestKey }),
  watch: (projectId: string, tid: string, on: boolean) => change<{ watch: ShareLink | null }>(`${t(projectId, tid)}/watch`, { on }),
  output: (projectId: string, tid: string, after?: number) => read<Output>(`${t(projectId, tid)}/output${after !== undefined ? `?after=${after}` : ''}`),
  input: (projectId: string, tid: string, data: string) => change<{ sent: boolean }>(`${t(projectId, tid)}/input`, { data }),
  attribution: (projectId: string, tid: string) => read<{ entries: Array<{ personId: string; deviceId: string; at: number; chars: number }> }>(`${t(projectId, tid)}/attribution`),

  previews: (projectId: string) => read<{ previews: PreviewItem[] }>(p(projectId)),
  offerPreview: (projectId: string, port: number, label: string, requestKey: string) => change<Written & { previewId: string }>(p(projectId), { port, label, requestKey }),
  grantPreview: (projectId: string, pid: string, personId: string, interact: boolean, requestKey: string) => change<Written>(`${p(projectId, pid)}/grants`, { personId, interact, requestKey }),
  stopPreview: (projectId: string, pid: string, requestKey: string) => change<Written & { immediate: boolean }>(`${p(projectId, pid)}/stop`, { requestKey }),
  openPreview: (projectId: string, pid: string) => change<{ port: number; url: string }>(`${p(projectId, pid)}/open`, {}),
  closePreview: (projectId: string, pid: string) => change<{ closed: boolean }>(`${p(projectId, pid)}/close`, {}),

  computers: (projectId: string) => read<ComputeReport>(`${projectBase(projectId)}/compute`),
  /** Let one person use these computers for these jobs; no job at all takes it back. */
  letUse: (projectId: string, personId: string, jobs: ComputeJob[], computers: string[]) => change<ComputeReport>(`${projectBase(projectId)}/compute/people`, { personId, jobs, computers }),
  stopWork: (projectId: string, id: string) => change<ComputeReport>(`${projectBase(projectId)}/compute/work/${enc(id)}/stop`, {}),
};
export type ShareApi = typeof shareApi;

export const terminalsRead = projectRead((id) => shareApi.terminals(id), 4_000, 20_000);
export const previewsRead = projectRead((id) => shareApi.previews(id), 4_000, 20_000);
export const computersRead = projectRead((id) => shareApi.computers(id), 4_000, 10_000);

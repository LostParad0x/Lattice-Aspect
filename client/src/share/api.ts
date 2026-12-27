import { request } from '../api';
import { approved } from '../setup/api';
import type { ShareFile, ShareKind, ShownText } from '@shared/share';
import type { StarterCreateInput, StarterResult } from '@shared/starters';
import type { WorkspaceRecord } from '@shared/workspaces';

/** Share a setup (upgrade plan, addition D; server/share/routes.ts). */
export interface ShareExport { file: ShareFile; fileName: string; says: string[]; left: string[]; shown: ShownText[]; paths?: string[]; draft?: { available: boolean; included: boolean } }
export interface ShareCheck {
  kind: ShareKind;
  name: string;
  about?: string;
  says: string[];
  shown: ShownText[];
  file: ShareFile;
  team?: { roles: Array<{ key: string; title: string; may: string; prefers?: string; found: boolean }> };
  workspace?: { panels: string[] };
  skills?: Array<{ name: string; description?: string; files: Array<{ path: string; bytes: number; script: boolean }>; scripts: string[]; network: string[]; shell: string[]; exists: boolean }>;
}
export type ExportTarget = { kind: 'team'; id: string; draft?: boolean } | { kind: 'workspace'; id: string } | { kind: 'skills'; ids: string[] };

const query = (t: ExportTarget) => (t.kind === 'skills' ? `kind=skills&ids=${encodeURIComponent(t.ids.join(','))}` : `kind=${t.kind}&id=${encodeURIComponent(t.id)}${t.kind === 'team' && t.draft ? '&draft=1' : ''}`);

export const shareApi = {
  /** What the file will hold, what was left out and what importing it makes; nothing is written. */
  preview: (t: ExportTarget) => request<ShareExport>('GET', `/api/share/export?${query(t)}`),
  /** What importing a file will make, before anything is made. */
  check: (file: unknown) => request<ShareCheck>('POST', '/api/share/check', { file }),
  team: (input: Omit<StarterCreateInput, 'starter'> & { file: unknown; objective?: string; firstMessage?: string }) => approved<StarterResult>('/api/share/team', input),
  workspace: (file: unknown) => approved<{ workspace: WorkspaceRecord; message: string }>('/api/share/workspace', { file }),
  skills: (file: unknown) => approved<{ added: string[]; message: string }>('/api/share/skills', { file }),
};

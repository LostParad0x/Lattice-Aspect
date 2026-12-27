import { createContext, useContext } from 'react';
import { isPlanTool } from '@shared/plan';
import { toolKind, type StepRun } from './steps';
import type { AppliedFile } from '../panels/changes-work';
import type { Source } from '../panels/side-work';

/**
 * Where the work went (2026-12-01, slice 3; docs/UI-STANDARD.md, "The side panel, tasks and sources"): when the
 * conversation's side panel opened by itself for a turn, the conversation tabs (panels/ConversationTabs.tsx) say so here,
 * and the managed conversation draws one quiet line under that turn's fold line that opens the panel, as Beautiful UI's
 * harness agent says "I put the checklist in the side panel". Display only: pressing it opens a panel of the conversation.
 */
export interface SidePointer { section: 'tasks' | 'sources'; at: number; label: string }
export interface SideWork { pointer?: SidePointer; show: (section: 'tasks' | 'sources') => void; changes?: ChangesWork }

/**
 * The work view's link with the thread (2026-12-01, slice 4; docs/UI-STANDARD.md, "The work view and changes"). The
 * managed conversation reports the files its transcript shows changed (report); the conversation tabs answer with the
 * quiet line for the run that changed them ("4 files changed · Review", pointer) and a way to open the changes at a file's
 * row (review): the work view in a panel wide enough, else the existing Changes inspector. review returns false when it
 * opened nothing, and the file chip then does what it did before. Display only: nothing here sends, starts or grants.
 */
/** sources: the files the conversation read and changed, from its own transcript by the rows' reader table (side-work.ts
 * transcriptSources, 2026-12-01); the side panel's Sources for this conversation. */
export interface ChangesReport { sessionId: string; files: AppliedFile[]; at?: string; cwd?: string; projectId?: string; who?: string; sources?: Source[] }
export interface ChangesWork { pointer?: string; review: (file?: string) => boolean; report: (r: ChangesReport) => void }

export const SideWorkContext = createContext<SideWork | undefined>(undefined);
export const useSideWork = (): SideWork | undefined => useContext(SideWorkContext);

/**
 * The run the pointer goes under (pure): for a plan, the newest run that called a plan tool (TodoWrite, update_plan, the
 * desktop app's plan tool); for sources, the newest run that read or changed a file. Undefined when no run qualifies, so
 * nothing is drawn. (Run times are the agent's clock and the opening time this PC's, so they are not compared.)
 */
export function pointerRunKey(rows: ReadonlyArray<object>, pointer: Pick<SidePointer, 'section' | 'at'> | undefined): string | undefined {
  if (!pointer) return undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as Partial<StepRun> & { key?: string };
    if (!Array.isArray(r.steps) || !r.key) continue;
    if (pointer.section === 'tasks') { if (r.steps.some((s) => isPlanTool(s.name))) return r.key; continue; }
    if (r.steps.some((s) => { const k = toolKind(s); return k === 'read' || k === 'edit'; })) return r.key;
  }
  return undefined;
}

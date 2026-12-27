import { create } from 'zustand';

/**
 * The focused editor's state for the status bar (2026-10-11): which file, the cursor, the language, the encoding and
 * the line endings it will be saved with. Each Editor panel publishes while it is the active one; the status bar shows
 * the last one published. Presentation only.
 */
export interface EditorStatus {
  panelId: string;
  root: string;
  path: string;
  line: number;
  col: number;
  sel: number;
  language: string;
  encoding?: string;
  eol?: string;
  mixedEol?: boolean;
  dirty: boolean;
}

export const useEditorStatus = create<{ status?: EditorStatus; publish: (s: EditorStatus) => void; clear: (panelId: string) => void }>((set, get) => ({
  status: undefined,
  publish: (s) => {
    const cur = get().status;
    if (cur && cur.panelId === s.panelId && cur.line === s.line && cur.col === s.col && cur.sel === s.sel && cur.encoding === s.encoding && cur.eol === s.eol && cur.dirty === s.dirty && cur.path === s.path) return;
    set({ status: s });
  },
  clear: (panelId) => {
    if (get().status?.panelId === panelId) set({ status: undefined });
  },
}));

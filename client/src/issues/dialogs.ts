/**
 * The palette's way to package F's two dialogs (2026-11-20, package B2): a command opens or focuses an Issues panel and
 * leaves a request for that panel to open "Export as bundle" or "Import results". The request is kept in page memory
 * only (never in a layout or a saved workspace), taken once by the panel it names, and opening a dialog changes nothing:
 * each dialog acts only when the owner presses its own button.
 */

/** `import-issues` (2026-11-20): "Import issues from a file…", which needs no project first (the file names it). */
export interface IssueDialogRequest { kind: 'export' | 'import' | 'import-issues'; panelId: string; projectId?: string }
let pending: IssueDialogRequest | undefined;
const listeners = new Set<() => void>();

export function requestIssueDialog(r: IssueDialogRequest): void {
  pending = r;
  for (const l of listeners) l();
}
/** The request for this panel, taken (so it is acted on once), or undefined. */
export function takeIssueDialog(panelId: string): IssueDialogRequest | undefined {
  if (pending?.panelId !== panelId) return undefined;
  const r = pending;
  pending = undefined;
  return r;
}
export function onIssueDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

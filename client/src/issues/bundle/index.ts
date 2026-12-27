/**
 * Package F's two dialogs (2026-11-19; docs/issues/notes/F.md "Mounting the dialogs"): self-contained, each opened by its
 * caller with a project id and closed through onClose. Neither changes anything until the owner presses its action.
 */
export { IssueBundleExportDialog, type IssueBundleExportDialogProps } from './ExportBundleDialog';
export { IssueResultsImportDialog, type IssueResultsImportDialogProps } from './ImportResultsDialog';
// new issues from a file (2026-11-20; server/issues/import-issues.ts): opened with no project (the file names it)
export { IssueFileImportDialog, type IssueFileImportDialogProps } from './ImportIssuesDialog';

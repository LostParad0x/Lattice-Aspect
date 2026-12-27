/**
 * The document layer of shared projects (package 4A; docs/collab/progress/4A.md). A library: no files, sockets, timers
 * or clock of its own. The engine holds `DocumentSession`s and supplies the update log, the access hook and the
 * transport; the disk bridge calls `reconcileExternalSave`; the editor binding reads anchors and authorship.
 */
export * from './text.js';
export * from './diff.js';
export * from './record.js';
export * from './updates.js';
export * from './log.js';
export * from './checkpoint.js';
export * from './conflicts.js';
export * from './session.js';
export * from './comments.js';
export * from './reconcile.js';

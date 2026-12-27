import path from 'node:path';
import type { ServerModule } from '../modules/registry.js';
import { backupsFolder } from '../system/build-records.js';
import { userPaths } from '../lib/user-paths.js';
import { registerIssueRoutes } from './routes.js';
import { registerIssueBundleRoutes } from './bundle-routes.js';
import { registerIssueFileImportRoutes } from './import-issues-routes.js';
import { registerIngestRoutes } from './ingest-routes.js';
import { registerDropFolderRoutes } from './drop-folder-routes.js';
import { IssuesWiring } from './wiring.js';
import { IssuesDropFolder } from './drop-folder.js';

/**
 * The Issues and Releases module (2026-11-19; docs/issues/BUILD-RECORD.md rule 7, docs/MODULES.md): project issues,
 * attempts, verification, evidence, planned versions, builds, releases, receipts and observations. Its service is made
 * through the registry (createContext, modules.make), so with "modules": { "issues": false } there is none: its routes say
 * the module is off, nothing of data/issues/ is read or written, no outbox is recovered and no event is sent. Its data
 * stays on disk. The build manifest, the loaded identity and the installer's checks are core and do not depend on it.
 *
 * The release-record wiring (A3, issues/wiring.ts) is made here too, only while the module is on: on the real service it
 * reads the release controller's records into the domain service once at start and records the service's own loaded
 * identity on a timer; elsewhere (tests, stand-ins) it waits for POST /api/issues/release-records. Off, the records wait
 * in the controller's folder.
 *
 * So is the issues drop folder (2026-11-20, issues/drop-folder.ts): on the real service it is read at start and every
 * minute while its switch is on; elsewhere it waits for POST /api/issues/drop-folder. The service on the app's own data
 * folder reads the per-user default (<home>/.agentic-os/issues-inbox); a copy on another data folder reads only a folder
 * AOS_ISSUES_INBOX names for it, so a stand-in never takes the owner's files.
 */
export const issuesModule: ServerModule = {
  id: 'issues',
  routes(api, ctx) {
    registerIngestRoutes(api, ctx);
    // the drop folder's three, before the issue routes' /issues/:projectId/:issueId patterns
    registerDropFolderRoutes(api, ctx);
    registerIssueRoutes(api, ctx);
    // package F: release-notes drafts and renderings, the export bundle and the result import (docs/issues/notes/F.md)
    registerIssueBundleRoutes(api, ctx);
    // new issues from a file, previewed first (2026-11-20; server/issues/import-issues.ts)
    registerIssueFileImportRoutes(api, ctx);
  },
  start(ctx, { real }) {
    // a Work on this an interruption left is finished or abandoned, and evidence a crash left without a record let go
    const done = ctx.issues?.recover();
    if (done && (done.finished || done.abandoned)) console.log(`[issues] recovered Work on this: ${done.finished} finished, ${done.abandoned} abandoned`);
    if (!ctx.issues) return;
    ctx.issuesWiring = new IssuesWiring({ issues: ctx.issues, dataDir: ctx.config.dataDir, backups: () => backupsFolder(ctx.config), projects: () => ctx.store.state.projects, appRoot: ctx.config.appRoot });
    if (real) ctx.issuesWiring.start();
    const paths = ctx.config.paths ?? userPaths({ appRoot: ctx.config.appRoot });
    const from = paths.from.issuesInbox === 'environment' ? 'environment' : 'default';
    const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const ours = from === 'environment' || same(ctx.config.dataDir, path.join(ctx.config.appRoot, 'data'));
    ctx.issuesDropFolder = new IssuesDropFolder({
      issues: ctx.issues, dataDir: ctx.config.dataDir, folder: paths.issuesInbox, from,
      ...(ours ? {} : { notOurs: 'This copy of Lattice Aspect runs on another data folder than the app\'s own, so it does not read the shared drop folder (the owner\'s app does). Set AOS_ISSUES_INBOX to a folder of its own to give it one.' }),
      enabled: () => ctx.config.issues?.dropFolder !== false,
      // the feature's notices, only while the notifications module runs; its Needs you switch applies (notifications/center.ts)
      notify: (due) => { ctx.notifications?.issues(due); },
    });
    if (real) ctx.issuesDropFolder.start();
  },
};

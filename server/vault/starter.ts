import fs from 'node:fs';
import path from 'node:path';
import { VaultService } from '../vault.js';
import type { VaultLayout } from './layout.js';
import type { VaultLayout as AreaLayout } from '../../shared/vault-areas.js';
import { VAULT_WHO, type VaultWho } from './types.js';

/**
 * A starter vault for a new user (upgrade plan 2.1, 2026-11-10): a small, neutral skeleton in an empty folder the user
 * chose, with the layout that reads it. Nothing of the first owner's vault: a start-here note, a projects folder, a
 * decisions folder and a timeline folder, each with one note that explains what goes there. The notes say `type: guide`,
 * so project discovery does not take the projects folder's own guide for a project. Each note is written through the
 * vault service's one write, so even the skeleton's creation is in the history store. Made from the first-run setup and
 * from Vault settings, through one function (server/setup/routes.ts, saveVaultChoice).
 */

export const STARTER_LAYOUT: VaultLayout = { projects: 'Projects', decisions: 'Decisions', timeline: 'Timeline', essentials: ['Start Here.md'] };

/**
 * The areas a starter vault is saved with (upgrade plan 2.6; shared/vault-areas.ts): its start-here note is what every
 * agent reads first, and a project's notes are its note in Projects (with its sub-folder) and its decisions note,
 * "<Name> Decisions.md", as the guides below say. Without these a starter vault was read with the first owner's folder
 * names, so no note in it was an essential or a project's. A fresh copy each call.
 */
export function starterAreas(): AreaLayout {
  return { essentials: [{ path: 'Start Here.md', part: 'shared' }], projects: [{ folder: 'Projects' }, { folder: 'Decisions', suffix: ' Decisions' }] };
}

const guide = (title: string, body: string) => `---\ntype: guide\n---\n# ${title}\n\n${body.trim()}\n`;

export const STARTER_NOTES: ReadonlyArray<{ path: string; content: string }> = [
  {
    path: 'Start Here.md',
    content: guide('Start here', `
This vault is your shared memory: plain markdown notes that you, Lattice Aspect and your agents all read. Obsidian is optional;
any editor works.

- **Projects/**: one note per project, at the top of the folder. A project's own sub-folder holds its deeper notes.
- **Decisions/**: decisions worth keeping, with the date and the reason. Name a project's decisions after it.
- **Timeline/**: one note per month (such as 2026-11.md) for what happened when.

Keep this note short: every new agent is given it first.`),
  },
  {
    path: 'Projects/About projects.md',
    content: guide('About projects', `
Each note at the top of this folder is one project: what it is, where it stands and where its files are (a line such as
"Path: C:\\Work\\my-project"). Lattice Aspect lists every project note it finds here.

Longer notes about one project go in a sub-folder named after it, such as Projects/My project/.`),
  },
  {
    path: 'Decisions/About decisions.md',
    content: guide('About decisions', `
Write down decisions you want every agent to follow: the date, what was decided, who decided and why. A decision that
replaces an older one says so, and the older one stays as history.

A project's decisions go in a note named after it, such as "My project Decisions.md".`),
  },
  {
    path: 'Timeline/About the timeline.md',
    content: guide('About the timeline', `
One note per month, named by date (2026-11.md), with a dated line for each thing worth remembering. Names that sort by
date keep the newest easy to find.`),
  },
];

/**
 * Creates the starter vault in `folder` (made if it does not exist) and returns the layout that reads it. Refuses a
 * folder that is not empty, or a path that is a file. `historyDir` is the app's history store.
 */
export function createStarterVault(folder: string, opts: { historyDir: string; who?: VaultWho }): { root: string; layout: VaultLayout; created: string[] } {
  const root = path.resolve(folder);
  let entries: string[] = [];
  try {
    const st = fs.statSync(root);
    if (!st.isDirectory()) throw Object.assign(new Error(`${root} is a file, not a folder. Choose an empty folder.`), { code: 'BAD_REQUEST' });
    entries = fs.readdirSync(root);
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err;
    fs.mkdirSync(root, { recursive: true });
  }
  if (entries.length) throw Object.assign(new Error(`${root} is not empty. Choose an empty folder for a new vault; nothing was written.`), { code: 'CONFLICT' });
  const vault = new VaultService(root, { historyDir: opts.historyDir, layout: STARTER_LAYOUT });
  const who = opts.who ?? VAULT_WHO.app('starter-vault');
  const created: string[] = [];
  for (const n of STARTER_NOTES) {
    const r = vault.write(who, { path: n.path, content: n.content, baseHash: null, why: 'Starter vault', makeParents: true });
    if (!r.ok) throw Object.assign(new Error(`The starter vault could not be written (${n.path}: ${r.message}).`), { code: 'UNAVAILABLE' });
    created.push(r.path);
  }
  return { root, layout: { ...STARTER_LAYOUT, essentials: [...STARTER_LAYOUT.essentials] }, created };
}

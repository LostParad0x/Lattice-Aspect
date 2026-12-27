import { z } from 'zod/v3';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { isAppPage, trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { readConfigFile, writeConfigValues } from '../config/file.js';
import { userPaths } from '../lib/user-paths.js';
import { createStarterVault, STARTER_LAYOUT, starterAreas } from '../vault/starter.js';
import { VAULT_WHO } from '../vault/types.js';
import { setupDue, setupStateSchema, setupVaultSchema, type SetupStatus, type SetupVaultInput, type SetupVaultResult } from '../../shared/setup.js';
import type { BeginnerView } from '../../shared/beginner.js';
import { gitExecutable, resetGitExecutable } from '../lib/git-safety.js';
import { sameKey } from '../lib/page-key.js';

import { createPickerFolder, pickerChild, pickerListing, pickedGit } from './picker.js';
import { savePickedGit } from './picked-git.js';

import { appActionBody, appActionClosed, APP_ACTION_TYPE } from '../../shared/components-app-action.js';
import { projectProposal } from '../workspaces/sitting-actions.js';

const runGit = promisify(execFile);

async function probeGitVersion(file: string) {
  try {
    const { stdout } = await runGit(file, ['--version'], { cwd: os.tmpdir(), windowsHide: true, timeout: 3000, maxBuffer: 8192 });
    if (/^git version \d+\.\d+/i.test(stdout.trim())) return { gitAvailable: true };
  } catch { /* Windows can reject an invalid executable before a process starts. */ }
  return { gitAvailable: false, gitProblem: 'Git was found but could not report its version. Choose a working installation or run Git Setup again.' };
}

/**
 * The first-run setup's routes (upgrade plan 5.3, 2026-11-10; shared/setup.ts). GET says whether the setup is due on
 * this start and what is already set up. The two changes it makes itself hold what every change holds: the page key
 * (the app's origin guard, before any route) plus the app's own Origin and this start's approval token, like every
 * confirmation. Each is made only when the person confirms that step on the page. The first project is registered
 * through the existing projects route, and the AI tools step only reads the existing detection routes.
 *
 * The notes step writes "vaultPath" (and, for a starter vault, the two layouts that read it: "vault.layout" and the
 * areas, "vaultLayout") to data/config.json through the config writer, which copies the file first (saveVaultChoice,
 * which Vault settings shares, upgrade plan 2.6). The vault service is made once per start, so the vault is read from the
 * next start, and the answer says so; nothing here swaps a running service.
 */
export function registerSetupRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { return c.json(await fn(c)); } catch (error) { return fail(c, error); }
  };
  const guard = (c: Context) => requireOwnerPage(c, ctx);
  // Whether this start began fresh: only then does ending the setup turn the beginner's view on (upgrade plan 5.4). Asked
  // once, as the routes are made at start; every setup that existed before keeps the full workspace.
  const freshAtStart = beganFresh(ctx);
  let checked: { file: string; at: number; result: Promise<{ gitAvailable: boolean; gitProblem?: string }> } | undefined;
  function checkGit(force = false) {
    if (force) resetGitExecutable();
    const file = gitExecutable();
    if (!file) { checked = undefined; return { gitAvailable: false }; }
    if (!force && checked?.file === file && Date.now() - checked.at < 60_000) return checked.result;
    const result = probeGitVersion(file);
    checked = { file, at: Date.now(), result };
    return result;
  }

  api.post('/setup/project-proposal-folder', wrap(async c => {
    guard(c);
    if (c.get('listener')?.door) throw coded('Review this action on the PC.', 'FORBIDDEN');
    const input = await body(c, z.object({ sessionId: z.string().max(120), componentId: z.string().uuid(), rev: z.number().int().positive(), folder: z.string().min(1).max(1000), newFolder: z.string().min(1).max(255).optional() }).strict());
    const managed = ctx.agents.managed;
    if (!managed) throw coded('Managed conversations are unavailable.', 'UNAVAILABLE');
    const record = managed.component(input.sessionId, input.componentId);
    if (!record.drawable || record.type !== APP_ACTION_TYPE || record.origin.kind !== 'agent' || record.origin.tool !== 'lattice_app' || record.acting || appActionClosed(record)) throw coded('Choose an open project proposal.', 'CONFLICT');
    const caller = managed.get(input.sessionId);
    const prev = appActionBody.parse(record.body);
    if (prev.operation !== 'new_project' || caller.archivedAt || caller.projectId !== record.scope?.projectId || record.rev !== input.rev) throw coded('The project proposal changed.', 'STALE');
    const folder = input.newFolder === undefined ? input.folder : pickerChild(ctx.config, input.folder, input.newFolder);
    const next = await projectProposal(ctx, caller, prev.targetName, prev.targetId, folder, input.newFolder === undefined ? 'owner' : 'picker-child');
    return managed.reviseComponent({ sessionId: caller.id, componentId: record.id, rev: input.rev, body: next });
  }));
  api.post('/setup/picker/folder', wrap(async c => {
    guard(c);
    const { parent, name } = await body(c, z.object({ parent: z.string().min(1).max(1000), name: z.string().min(1).max(255) }).strict());
    return createPickerFolder(ctx.config, parent, name);
  }));
  api.get('/setup/picker', wrap(c => {
    if (!isAppPage(c, ctx)) throw coded('Open Browse on the current Lattice Aspect page.', 'FORBIDDEN');
    const kind = z.enum(['git', 'folder']).parse(c.req.query('kind'));
    const initial = c.req.query('initial');
    const showSystem = c.req.query('showSystem') === '1' || c.req.query('showSystem') === 'true';
    return pickerListing(ctx.config, kind, c.req.query('path'), { ...(initial !== undefined ? { initial } : {}), ...(showSystem ? { showSystem: true } : {}) });
  }));
  api.post('/setup/picked-git', wrap(async c => {
    guard(c);
    const { path } = await body(c, z.object({ path: z.string().min(1).max(2048) }).strict());
    return { path: savePickedGit(ctx.config.dataDir, pickedGit(ctx.config, path)) };
  }));
  api.get('/setup', wrap(async () => {
    // Only read the owning services' saved jobs. Opening Set up need not scan for hardware, installers or models.
    const local = ctx.localOneClick?.view(), voice = ctx.voice?.setup.downloader.view(), media = ctx.localMedia?.installer.view();
    return { ...setupStatus(ctx), ...await checkGit(), jobs: {
      ...(local ? { 'local-models': { state: local.state, step: local.step ?? undefined } } : {}),
      ...(voice ? { voice: { state: voice.state, step: voice.steps.find(s => s.state === 'running' || s.state === 'failed')?.name } } : {}),
      ...(media ? { 'local-media': { state: media.state, step: media.step } } : {}),
    } };
  }));

  api.post('/setup/check-git', wrap(async c => {
    guard(c);
    await body(c, z.object({}).strict());
    return checkGit(true);
  }));
  api.post('/setup/enable-guide', wrap(async c => {
    guard(c);
    const { confirm } = await body(c, z.object({ confirm: z.boolean().optional() }).strict());
    const current = ctx.workspaces.state.prefs.beginner;
    if (current?.on) return current;
    // An existing workspace or an explicit “Show all tools” choice requires an in-place opt-in.
    if ((current || !freshAtStart) && !confirm) return { needsConfirmation: true };
    return ctx.workspaces.patchPrefs({ beginner: { on: true } }).beginner;
  }));

  api.post('/setup/vault', wrap(async (c): Promise<SetupVaultResult> => {
    guard(c);
    const input = await body(c, setupVaultSchema);
    return saveVaultChoice(ctx, input, { by: 'first-run-setup' });
  }));

  api.post('/setup/state', wrap(async (c) => {
    guard(c);
    const input = await body(c, setupStateSchema);
    const at = nowIso();
    const first = !ctx.store.state.preferences.setup;
    ctx.store.mutate((s) => { s.preferences.setup = { outcome: input.outcome, at }; });
    // The beginner's view (upgrade plan 5.4): on when the setup of a fresh start ends the first time, finished or skipped
    // alike, so the newcomer lands on the plain first screen. A workspaces file the app cannot write (a newer build's)
    // keeps what it has.
    let beginner: BeginnerView | undefined;
    if (first && freshAtStart && !ctx.workspaces.state.prefs.beginner) {
      try { beginner = ctx.workspaces.patchPrefs({ beginner: { on: true } }).beginner; } catch { beginner = undefined; }
    }
    return { ...setupStatus(ctx), ...(beginner ? { beginner } : {}) };
  }));
}

/**
 * A data folder in which nothing of the person's exists yet (upgrade plan 5.4): the setup is due (no notes folder, no
 * project, never ended) and there is no workspace, no managed agent (archived ones count), no team and no conversation. A
 * copied data folder that holds any of these (a share packet, say) is not fresh, so it keeps the full workspace.
 */
export function beganFresh(ctx: Pick<AppContext, 'config' | 'store' | 'vault' | 'workspaces' | 'agents' | 'rooms'>): boolean {
  if (!setupStatus(ctx).due) return false;
  if (ctx.workspaces.state.workspaces.length || ctx.workspaces.state.removed.length) return false;
  const managed = ctx.agents.managed;
  if (managed && (managed.list().length || managed.archived().length)) return false;
  if (ctx.rooms && (ctx.rooms.list().length || ctx.rooms.teams.list({ archived: true }).length || ctx.rooms.teams.list({ archived: false }).length)) return false;
  return true;
}

/**
 * What every change these routes make holds beyond the page key (the app's origin guard, before any route): the app's
 * own Origin and this start's approval token, like every confirmation. Vault settings (vault/setup-routes.ts) holds the same.
 */
export function requireOwnerPage(c: Context, ctx: Pick<AppContext, 'orchestration'>): void {
  if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
}

/** One setting written beside the vault folder, by a key path the caller fixes (config/file.ts writeConfigValues). */
export type ConfigEntry = { keys: readonly string[]; value: unknown };

/**
 * The folder named for a vault, checked: a full path; for an existing vault, a folder that is there. Throws with the
 * reason in words, before anything is written. A starter vault's folder is checked by createStarterVault itself.
 */
export function checkVaultFolder(input: SetupVaultInput): string {
  const folder = input.folder.replace(/^"(.*)"$/, '$1');
  if (!path.win32.isAbsolute(folder) && !path.posix.isAbsolute(folder)) throw coded('Give the full path of the folder, starting at a drive (such as C:\\Notes). Nothing was saved.', 'BAD_REQUEST');
  const abs = path.resolve(folder);
  if (input.kind === 'existing') {
    let st: fs.Stats;
    try { st = fs.statSync(abs); } catch { throw coded(`${abs} was not found on this PC. Choose a folder that exists, or let the app make a starter one. Nothing was saved.`, 'BAD_REQUEST'); }
    if (!st.isDirectory()) throw coded(`${abs} is a file, not a folder. Nothing was saved.`, 'BAD_REQUEST');
  }
  return abs;
}

/**
 * Saves a vault folder: the notes step's one implementation, used by the first-run setup and by Vault settings (upgrade
 * plan 2.6). An existing folder is only named; nothing in it is touched. A starter vault is made in an empty folder
 * (vault/starter.ts refuses one that is not, before anything is written) and saved with the two layouts that read it.
 * `extra` are settings written in the same change (Vault settings' layouts for an existing folder). data/config.json is
 * copied first and written once; the vault is read from the next start, and the answer says so.
 */
export function saveVaultChoice(ctx: Pick<AppContext, 'config' | 'store'>, input: SetupVaultInput, opts: { by: string; extra?: readonly ConfigEntry[] }): SetupVaultResult {
  const abs = checkVaultFolder(input);
  let created: string[] | undefined;
  if (input.kind === 'starter') {
    const historyDir = ctx.config.paths?.vaultHistory ?? userPaths({ appRoot: ctx.config.appRoot, set: { data: ctx.config.dataDir } }).vaultHistory;
    // refuses a folder that is not empty, or a file, before anything is written (vault/starter.ts)
    created = createStarterVault(abs, { historyDir, who: VAULT_WHO.app(opts.by) }).created;
  }
  const starter: ConfigEntry[] = input.kind === 'starter' ? [{ keys: ['vault', 'layout'], value: { ...STARTER_LAYOUT, essentials: [...STARTER_LAYOUT.essentials] } }, { keys: ['vaultLayout'], value: starterAreas() }] : [];
  let backup: string | undefined;
  try {
    backup = writeConfigValues(ctx.config.dataDir, [{ keys: ['vaultPath'], value: abs }, ...starter, ...(opts.extra ?? [])]).backup;
  } catch (error) {
    throw coded(`${(error as Error).message}${created ? ` The starter notes were made in ${abs}; name that folder again once the file is fixed.` : ''}`, 'CONFLICT');
  }
  ctx.store.appendEvent({ type: 'setup.vault', entityType: 'preference', entityId: 'vault', actor: { kind: 'user', name: 'user' }, summary: input.kind === 'starter' ? `Starter notes folder made and saved as the vault: ${abs}` : `Notes folder saved as the vault: ${abs}` });
  return { path: abs, kind: input.kind, ...(created ? { created } : {}), ...(backup ? { backup } : {}), message: `Saved. Lattice Aspect reads ${abs} from its next start: restart it once to see your notes.` };
}

/** What GET /api/setup answers: whether the setup is due on this start, and what is already set up. */
export function setupStatus(ctx: Pick<AppContext, 'config' | 'store' | 'vault'>): SetupStatus {
  const file = readConfigFile(ctx.config.dataDir).config.vaultPath?.trim() || undefined;
  const env = process.env.AGENTIC_OS_VAULT?.trim() || undefined;
  const current = ctx.config.vaultPath;
  const saved = file && (!current || path.resolve(file) !== path.resolve(current)) ? file : undefined;
  const projects = ctx.store.state.projects.length;
  const state = ctx.store.state.preferences.setup;
  const { due, reason } = setupDue({ vaultConfigured: !!(current || file || env), projects, state });
  return { due, reason, vault: { path: current, available: ctx.vault.available, ...(saved ? { saved } : {}) }, projects, ...(state ? { state } : {}) };
}

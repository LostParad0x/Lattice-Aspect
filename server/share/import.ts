import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { climbsOut } from '../lib/paths.js';
import { NETWORK_RE, SHELL_RE, readSkillFolder } from '../connections/skills.js';
import { RUNTIME_KEYS } from '../../shared/runtimes.js';
import { RUNTIME_SHORT } from '../../shared/starters.js';
import { arrangementFromTemplate, WORKSPACES_SCHEMA_VERSION, type WorkspaceRecord } from '../../shared/workspaces.js';
import { validateManifest, type ConnectionManifest } from '../../shared/connections.js';
import { permissionWords, scriptLike, shareSays, shareShown, type ShareFile, type ShownText, type SkillsShare, type WorkspaceShare } from '../../shared/share.js';

/**
 * Importing a shared setup (upgrade plan, addition D). The file has already been read by shared/share.ts loadShare (the
 * routes refuse anything it refuses); nothing here runs anything from it or follows any path it names.
 * - check: what the file will make, in plain words, before anything is made: for a team, each role with what it may do at
 *   most and whether this PC has the runtime it suggests; for a workspace, its panels; for skills, each skill's files, which
 *   are scripts, and what a plain scan of its text found (the same scan Connections shows before an install).
 * - a team is made by the starters' own creation path (server/starters/routes.ts createFromShape), in routes.ts.
 * - a workspace is added through the workspaces' own import (a new arrangement, marked imported, nothing referenced).
 * - skills are written into the app's own data folder (data/connections/shared/<name>) and recorded in Connections as
 *   off. None goes into any AI tool's skill folder: installing one for a tool is the owner's own act in Connections, after
 *   the look that says what it can do. Nothing is written until every skill can be; a name already there refuses the file.
 */
export const sharedSkillsRoot = (ctx: Pick<AppContext, 'config'>): string => path.join(ctx.config.dataDir, 'connections', 'shared');
export const sharedSkillId = (name: string): string => `skill:shared:${name}`;

export interface ShareCheck {
  kind: ShareFile['kind'];
  name: string;
  about?: string;
  says: string[];
  /** Every text the file carries that someone wrote, word for word (the objective and first message among them). */
  shown: ShownText[];
  /** The file as it will be used (the team dialog builds its form from it). */
  file: ShareFile;
  team?: { roles: Array<{ key: string; title: string; may: string; prefers?: string; found: boolean }> };
  workspace?: { panels: string[] };
  skills?: Array<{ name: string; description?: string; files: Array<{ path: string; bytes: number; script: boolean }>; scripts: string[]; network: string[]; shell: string[]; exists: boolean }>;
}


/** What a file will make, before anything is made. Reads the detection the service last made; runs nothing. */
export function checkShare(ctx: AppContext, file: ShareFile, installed: ReadonlySet<string>): ShareCheck {
  const head = { kind: file.kind, name: file.name, ...(file.about ? { about: file.about } : {}), says: shareSays(file), shown: shareShown(file), file };
  if (file.kind === 'team') {
    return { ...head, team: { roles: file.team.roles.map((r) => ({ key: r.key, title: r.title, may: permissionWords(r), ...(r.prefer?.runtime ? { prefers: RUNTIME_SHORT[r.prefer.runtime] } : {}), found: !!r.prefer?.runtime && installed.has(r.prefer.runtime) })) } };
  }
  if (file.kind === 'workspace') return { ...head, workspace: { panels: file.workspace.panels.map((p) => p.type) } };
  const recorded = new Set(ctx.connections.list().filter((r) => r.id.startsWith('skill:shared:')).map((r) => r.id.toLowerCase()));
  return {
    ...head,
    skills: file.skills.map((s) => {
      const network: string[] = [], shell: string[] = [];
      for (const f of s.files) f.text.split(/\r?\n/).forEach((line, i) => {
        const shown = `${f.path}:${i + 1}: ${line.trim().slice(0, 160)}`;
        if (NETWORK_RE.test(line) && network.length < 20) network.push(shown);
        if (SHELL_RE.test(line) && shell.length < 20) shell.push(shown);
      });
      return { name: s.name, ...(s.description ? { description: s.description } : {}), files: s.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.text), script: scriptLike(f) })), scripts: s.files.filter(scriptLike).map((f) => f.path), network, shell, exists: recorded.has(sharedSkillId(s.name).toLowerCase()) };
    }),
  };
}

/** The runtimes detection last found on this PC (nothing is run to look). */
export function installedRuntimes(report: { runtimes: Array<{ key: string; installed: boolean }> } | undefined): Set<string> {
  return new Set((report?.runtimes ?? []).filter((r) => r.installed && (RUNTIME_KEYS as readonly string[]).includes(r.key)).map((r) => r.key));
}

/** Adds a shared workspace as a new arrangement through the workspaces' own import: new ids, marked imported, nothing referenced. */
export function importWorkspace(ctx: AppContext, file: WorkspaceShare): { workspace: WorkspaceRecord; message: string } {
  const now = nowIso();
  let n = 0;
  const t = { id: 'shared', name: file.workspace.name, ...(file.workspace.icon ? { icon: file.workspace.icon } : {}), panels: file.workspace.panels, layout: file.workspace.layout, ...(file.workspace.portraitLayout ? { portraitLayout: file.workspace.portraitLayout } : {}), createdAt: now, updatedAt: now };
  const arr = arrangementFromTemplate(t, () => `p_${randomUUID().replace(/-/g, '').slice(0, 12)}_${++n}`, now, null);
  const out = ctx.workspaces.importBundle({ schemaVersion: WORKSPACES_SCHEMA_VERSION, workspaces: [{ id: 'shared', name: file.workspace.name, ...(file.workspace.icon ? { icon: file.workspace.icon } : {}), projectId: null, ...arr, createdAt: now }] });
  const added = out.added[0];
  if (!added) throw coded(`Nothing was made: ${out.skipped[0] ?? 'the workspace could not be added'}.`, out.skipped[0]?.includes('limit') ? 'CONFLICT' : 'BAD_REQUEST');
  ctx.store.appendEvent({ type: 'share.workspace.imported', entityType: 'preference', entityId: added.id, actor: { kind: 'user', name: 'user' }, summary: `Shared workspace "${added.name}" added with ${Object.keys(added.panels).length} panels. Nothing was sent, started or granted.` });
  return { workspace: added, message: `Added the workspace “${added.name}” with ${Object.keys(added.panels).length} panels. It shows nothing until you open something in it; nothing was sent, started or granted.` };
}

/**
 * What an import stopped part-way left in the shared skills' folder (a crash between placing a skill's folder and recording
 * it): `.incoming-*` folders, and a skill folder no record names, which no row shows and which would block importing it
 * again. Each is removed when it is a folder directly in that folder and not a link; nothing else is touched.
 */
export function sweepShared(ctx: Pick<AppContext, 'config' | 'connections'>): string[] {
  const root = sharedSkillsRoot(ctx);
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const recorded = new Set(ctx.connections.list().filter((r) => r.id.startsWith('skill:shared:')).map((r) => r.id.slice('skill:shared:'.length).toLowerCase()));
  const swept: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (e.name.startsWith('.incoming-') || !recorded.has(e.name.toLowerCase())) {
      try { fs.rmSync(path.join(root, e.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); swept.push(e.name); } catch { /* left for the next import */ }
    }
  }
  return swept;
}

/**
 * Adds shared skills to Connections as available and off, all or nothing: each is written whole into a folder of its own
 * under the app's data folder, beside its final place first, then moved into place; any failure takes back what this
 * import wrote. A skill whose name is already there refuses the file before anything is written.
 */
export function importSkills(ctx: AppContext, file: SkillsShare, by: string): { added: string[]; message: string } {
  const root = sharedSkillsRoot(ctx);
  sweepShared(ctx);
  // names compared as Windows compares folder names: without regard to case
  const known = new Set(ctx.connections.list().filter((r) => r.id.startsWith('skill:shared:')).map((r) => r.id.toLowerCase()));
  const clash = file.skills.filter((s) => known.has(sharedSkillId(s.name).toLowerCase()) || fs.existsSync(path.join(root, s.name)));
  if (clash.length) throw coded(`${clash.map((s) => s.name).join(', ')} ${clash.length === 1 ? 'is' : 'are'} already among the skills shared with you. Remove ${clash.length === 1 ? 'it' : 'them'} in Connections first, or keep the one there. Nothing was added.`, 'CONFLICT');
  fs.mkdirSync(root, { recursive: true });
  const building: Array<{ name: string; temp: string; dest: string }> = [];
  const placed: string[] = [], recorded: string[] = [];
  try {
    for (const s of file.skills) {
      const temp = path.join(root, `.incoming-${randomUUID()}`), dest = path.join(root, s.name);
      building.push({ name: s.name, temp, dest });
      for (const f of s.files) {
        const to = path.join(temp, ...f.path.split('/'));
        // every path was checked by the loader; this is the folder's own check that it stays inside
        const rel = path.relative(temp, to);
        if (!rel || climbsOut(rel) || path.isAbsolute(rel)) throw coded(`${s.name}: ${f.path} would land outside its folder. Nothing was added.`, 'BAD_REQUEST');
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, f.text, { flag: 'wx' });
      }
    }
    for (const b of building) { fs.renameSync(b.temp, b.dest); placed.push(b.dest); }
    for (const b of building) {
      const read = readSkillFolder(b.dest, { runtime: 'shared', level: 'user' });
      const scripts = read.facts.scan.scripts.length > 0 || read.facts.scan.shell.length > 0;
      // what a skill declares: only what the scan found; what it reads and whether it acts are never declared by a skill, so
      // they stay out of the declaration and the registry reads them the cautious way, marked as assumed (shared/connections.ts)
      const declared = { schema: 1, id: sharedSkillId(b.name), kind: 'skill', name: read.name || b.name, description: read.description, version: read.version, origin: { type: 'folder', path: b.dest }, needs: { runtimes: [] }, may: { scripts, network: read.facts.scan.network.length > 0 } };
      const { manifest } = validateManifest(declared);
      if (!manifest) throw coded(`${b.name} could not be recorded. Nothing was added.`, 'BAD_REQUEST');
      ctx.connections.add(declared as unknown as ConnectionManifest, by, { on: false, summary: `${manifest.name} added from a shared file, off and not installed in any tool (${read.facts.files.length} files${read.facts.scan.scripts.length ? `; scripts: ${read.facts.scan.scripts.join(', ')}` : ''}).` });
      recorded.push(manifest.id);
    }
  } catch (error) {
    for (const id of recorded) { try { ctx.connections.remove(id, by, 'Taken back: the shared file could not be added whole.'); } catch { /* gone */ } }
    for (const dest of placed) fs.rmSync(dest, { recursive: true, force: true });
    for (const b of building) fs.rmSync(b.temp, { recursive: true, force: true });
    throw error;
  }
  const names = file.skills.map((s) => s.name);
  return { added: recorded, message: `Added ${names.length} skill${names.length === 1 ? '' : 's'} to Connections, off: ${names.join(', ')}. None is in any AI tool's skill folder yet; look at each and install it for a tool in Connections when you want it.` };
}

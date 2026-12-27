import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { ROLE_LABEL, roleOf } from '../../shared/access.js';
import { localRuntimeOf } from '../../shared/local-runtimes.js';
import { folderNameProblem, type ShapeRole, type TeamShape } from '../../shared/starters.js';
import type { RuntimeKey } from '../../shared/runtimes.js';
import { templateFromWorkspace, type JsonValue } from '../../shared/workspaces.js';
import { SHARE_LIMITS, SHARE_SCHEMA, SHARE_VERSION, loadShare, pathsIn, shareFileName, shareSays, shareShown, sharedArrangement, sharedPermissionsOf, sharedSkillNameProblem, skillPathProblem, type ShareFile, type SharedSkill, type SharedSkillFile, type ShownText } from '../../shared/share.js';
import { personalProblems, personalValuesOf, withoutProfilePaths, type PersonalValues } from './personal.js';

/**
 * Exports for sharing (upgrade plan, addition D; shared/share.ts has the format). Each builds one file from named fields
 * only, never by copying a record and deleting what should not travel, so nothing new in a record can slip into a file:
 * - a team: its name and objective, and for each teammate its handle, role title, working role, the runtime and model it
 *   runs on (a suggestion), and its permissions as the file's terms have them (shared/share.ts sharedPermissionsOf). The
 *   team conversation's unsent draft goes in as the first message only when the person ticks it (`includeDraft`), never
 *   by default. Never its conversations, tasks, decisions, context, project, folders, approved locations, MCP servers,
 *   grants of network, sessions or usage.
 * - a workspace: panel types, how each follows a project, and where they sit (a saved starting point's rules), without
 *   panel windows. Never a panel's session, file, folder, URL, team, note, draft or title.
 * - skills: each skill's text files (SKILL.md and the rest). Left out, and said: binaries, oversized files, where secrets
 *   are kept (.env files, .npmrc, .netrc, .pypirc, keys, credentials), instructions or settings for AI tools and Windows
 *   shell files (shared/share.ts skillFileRefusal); a skill whose text holds a personal value or what looks like a secret
 *   is left out whole, with why. In a path under a user profile the user's name is written "you"; the rest of every path
 *   travels as written, and every path found is shown before Save (pathsIn).
 * Every file is then read back through the importer's own loader (so an export is always importable) and checked by
 * personal.ts; one that holds anything personal or secret is refused, with what and where, and never offered. What is
 * offered comes with every text it carries (shareShown), so the page shows all of it before Save and saves exactly that.
 */
export interface ShareExport {
  file: ShareFile;
  fileName: string;
  says: string[];
  left: string[];
  /** Every text the file carries that someone wrote, word for word. */
  shown: ShownText[];
  /** Skills: every path found in their text, with its file and line. */
  paths?: string[];
  /** A team: whether its conversation holds an unsent draft, and whether this file carries it (only when ticked). */
  draft?: { available: boolean; included: boolean };
}

const firstSentence = (s: string) => (/^[\s\S]*?[.!?](?=\s|$)/.exec(s.trim())?.[0] ?? s.trim()).slice(0, 300);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** The file as the importer will read it, refused when it is not importable or holds anything personal or secret. */
async function finish(raw: ShareFile, values: PersonalValues, left: string[], extra: Pick<ShareExport, 'paths' | 'draft'> = {}): Promise<ShareExport> {
  const loaded = loadShare(JSON.parse(JSON.stringify(raw)), JSON.stringify(raw).length);
  if (!loaded.file) throw coded(`Not exported: ${loaded.problems.slice(0, 4).join(' ')}`, 'BAD_REQUEST');
  const personal = await personalProblems(loaded.file, values);
  if (personal.length) throw coded(`Not exported, because the file would carry something of yours: ${personal.slice(0, 6).join('; ')}. Rename or reword it and export again.`, 'CONFLICT', { issues: personal });
  return { file: loaded.file, fileName: shareFileName(loaded.file), says: shareSays(loaded.file), left, shown: shareShown(loaded.file), ...extra };
}

/** A team's shape for sharing; the unsent draft only when asked for. */
export async function exportTeam(ctx: AppContext, teamId: string, values: PersonalValues = personalValuesOf(ctx), opts: { includeDraft?: boolean } = {}): Promise<ShareExport> {
  const snap = ctx.rooms.teams.snapshot(teamId);
  const team = snap.team;
  const left: string[] = ['its conversations, tasks, decisions and shared context', 'its project and the project\'s folder'];
  const roles: ShapeRole[] = [];
  let leftOrchestrator = false;
  for (const p of snap.participants) {
    if (p.removedAt || p.state === 'removed') continue;
    if (p.orchestrator) { leftOrchestrator = true; continue; }
    let config;
    try { config = ctx.agents.managed?.get(p.sessionId).config; } catch { config = undefined; }
    if (!config) { left.push(`@${p.handle}, whose agent is gone`); continue; }
    const work = roleOf(config);
    const kind = work === 'coordinate' ? 'review' : work;
    if (work === 'coordinate') left.push(`@${p.handle}'s Coordinate role (shared as Review)`);
    const runtime: RuntimeKey = p.provider === 'local' ? `local-${localRuntimeOf(config)}` : p.provider;
    const { permissions, left: narrowed } = sharedPermissionsOf(p.provider, config);
    for (const n of narrowed) left.push(`@${p.handle}: ${n}`);
    roles.push({
      key: p.handle, title: (p.role || ROLE_LABEL[kind]).slice(0, 60), handle: p.handle, role: kind,
      does: kind === 'review' ? 'Reads the work and says what to change; does not write.' : kind === 'test' ? 'Writes and runs the tests in the project folder.' : 'Writes in the project folder.',
      prefer: { runtime, ...(config.model ? { model: config.model } : {}), ...(config.effort ? { effort: config.effort } : {}) },
      permissions,
    });
  }
  if (leftOrchestrator || team.orchestrator) left.push('its Orchestrator (make one after the import if you want it)');
  if (team.isolation === 'worktree') left.push('each editor\'s own worktree (a shared team works in its project\'s folder)');
  if (!roles.length) throw coded('This team has no agent to share.', 'BAD_REQUEST');
  // the team conversation's unsent draft, without the @mention the importer adds again: carried only when ticked
  let draft = '';
  const roomId = team.conversations[0];
  if (roomId) { try { draft = ctx.rooms.draft(roomId).text.replace(/^(?:\s*@[a-z][a-z0-9-]{0,23}\b)+\s*/, '').trim().slice(0, 4000); } catch { /* no draft */ } }
  const included = !!opts.includeDraft && !!draft;
  if (draft && !included) left.push('the unsent message in its conversation (tick it to carry it as the first message)');
  const project = team.projectId ? ctx.store.state.projects.find((p) => p.id === team.projectId) : undefined;
  const folderName = slug(team.name);
  const shape: TeamShape = {
    name: team.name.slice(0, 120), what: firstSentence(team.objective), folder: 'new', folderName: folderName && !folderNameProblem(folderName) ? folderName : 'shared-team', projectName: team.name.slice(0, 120),
    projectKind: project?.kind === 'non-code' ? 'non-code' : 'code', objective: team.objective.slice(0, 1000), roles, firstMessage: included ? draft : '',
  };
  return finish({ schema: SHARE_SCHEMA, version: SHARE_VERSION, kind: 'team', name: shape.name, team: shape }, values, left, { draft: { available: !!draft, included } });
}

/** A workspace's arrangement for sharing. */
export async function exportWorkspace(ctx: AppContext, workspaceId: string, values: PersonalValues = personalValuesOf(ctx)): Promise<ShareExport> {
  const ws = ctx.workspaces.get(workspaceId);
  if (!ws) throw coded('Workspace not found', 'NOT_FOUND');
  if (!Object.keys(ws.panels).length) throw coded('This workspace has no panels yet, so there is nothing to share.', 'BAD_REQUEST');
  const view = (rec: { params: Record<string, JsonValue> }) => (typeof rec.params.view === 'string' ? rec.params.view : undefined);
  const t = templateFromWorkspace(ws, { id: 'shared', name: ws.name, now: nowIso() }, view);
  const { arrangement } = sharedArrangement({ name: ws.name, ...(t.icon ? { icon: t.icon } : {}), panels: t.panels, layout: t.layout, portraitLayout: t.portraitLayout });
  if (!arrangement) throw coded('This workspace\'s panels could not be read for sharing.', 'BAD_REQUEST');
  const left = ['what each panel shows (its conversation, file, folder, page, team or note) and every panel\'s title', ...(ws.projectId ? ['the project it follows'] : [])];
  if (ws.layout?.popoutGroups?.length || ws.portraitLayout?.popoutGroups?.length) left.push('its panel windows (their places name your monitors); those panels come back as tabs');
  return finish({ schema: SHARE_SCHEMA, version: SHARE_VERSION, kind: 'workspace', name: ws.name, workspace: arrangement }, values, left);
}

/** A skill folder's files as a shared skill: text only, plain paths, the user's name in a profile path written "you". */
async function readSkill(folder: string, name: string, description: string | undefined, values: PersonalValues, slice: LoopSlice): Promise<{ skill?: SharedSkill; left: string[] }> {
  const left: string[] = [];
  const files: SharedSkillFile[] = [];
  let total = 0, rewritten = 0;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > SHARE_LIMITS.depth) { left.push(`${name}: folders deeper than ${SHARE_LIMITS.depth}`); return; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name), rel = path.relative(folder, abs).split(path.sep).join('/');
      if (e.isSymbolicLink() || e.name === '.git') continue;
      if (e.isDirectory()) { await visit(abs, depth + 1); continue; }
      if (!e.isFile()) continue;
      if (files.length >= SHARE_LIMITS.skillFiles) { left.push(`${name}: files past the first ${SHARE_LIMITS.skillFiles}`); return; }
      // never shared, whatever they hold: where secrets are kept, AI tools' instructions or settings, Windows shell files
      const bad = skillPathProblem(rel);
      if (bad) { left.push(`${name}: ${bad}`); continue; }
      let buf: Buffer;
      try { buf = fs.readFileSync(abs); } catch { continue; }
      if (buf.length > SHARE_LIMITS.fileBytes) { left.push(`${name}: ${rel} (larger than ${SHARE_LIMITS.fileBytes / 1024} KB)`); continue; }
      if (buf.includes(0)) { left.push(`${name}: ${rel} (not text)`); continue; }
      const scrubbed = withoutProfilePaths(buf.toString('utf8').replace(/^\uFEFF/, ''));
      rewritten += scrubbed.count;
      total += scrubbed.text.length;
      files.push({ path: rel, text: scrubbed.text });
      await slice.pauseIfDue();
    }
  };
  await visit(folder, 0);
  if (!files.some((f) => f.path === 'SKILL.md')) return { left: [...left, `${name}: it has no SKILL.md`] };
  if (total > SHARE_LIMITS.skillBytes) return { left: [`${name}: its text files together are larger than ${SHARE_LIMITS.skillBytes / 1024} KB`] };
  const personal = await personalProblems({ files }, values);
  if (personal.length) return { left: [...left, `${name}, whole: ${personal.slice(0, 3).map((p) => p.replace(/^files\[\d+\]\.text/, (m) => files[Number(/\d+/.exec(m)![0])]!.path)).join('; ')}. Reword it and export again`] };
  if (rewritten) left.push(`${name}: in ${rewritten} path${rewritten === 1 ? '' : 's'} under your user folder the user name is written "you" (C:\\Users\\you\\...); the rest of each path, and every other path, travels as written: see "Paths in the text"`);
  return { skill: { name, ...(description ? { description: description.replace(/\p{Cc}/gu, ' ').slice(0, 300) } : {}), files }, left };
}

/** Skills for sharing, by their Connections ids. A preinstalled skill is not shared; one that cannot be is said, with why. */
export async function exportSkills(ctx: AppContext, ids: readonly string[], values: PersonalValues = personalValuesOf(ctx)): Promise<ShareExport> {
  if (!ids.length || ids.length > SHARE_LIMITS.skills) throw coded(`Choose one to ${SHARE_LIMITS.skills} skills.`, 'BAD_REQUEST');
  const rows = ctx.skills.rows();
  const skills: SharedSkill[] = [], left: string[] = [];
  const slice = new LoopSlice();
  for (const id of ids) {
    const row = rows.find((r) => r.id === id && r.manifest.kind === 'skill');
    if (!row?.skill || !fs.existsSync(row.skill.folder)) { left.push(`${id.split(':').pop()}: it is not found`); continue; }
    if (row.skill.level === 'built-in') { left.push(`${row.manifest.name}: preinstalled with its tool, so it is not shared`); continue; }
    const name = (path.basename(row.skill.folder).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').replace(/[. ]+$/, '') || 'skill').slice(0, 64);
    const badName = sharedSkillNameProblem(name);
    if (badName) { left.push(`${row.manifest.name}: ${badName}`); continue; }
    if (skills.some((s) => s.name.toLowerCase() === name.toLowerCase())) { left.push(`${row.manifest.name}: another skill in this file has its name`); continue; }
    const read = await readSkill(row.skill.folder, name, row.manifest.description, values, slice);
    left.push(...read.left);
    if (read.skill) skills.push(read.skill);
  }
  if (!skills.length) throw coded(`No skill could be shared: ${left.join('; ')}.`, 'BAD_REQUEST', { issues: left });
  const label = skills.length === 1 ? skills[0]!.name : `${skills.length} skills`;
  return finish({ schema: SHARE_SCHEMA, version: SHARE_VERSION, kind: 'skills', name: label, skills }, values, left, { paths: skills.flatMap((s) => pathsIn(s)).slice(0, 100) });
}

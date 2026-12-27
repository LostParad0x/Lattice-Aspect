import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { isInside, realpathLenient } from '../lib/paths.js';
import { requireOwnerPage } from '../setup/routes.js';
import { createProject } from '../projects/create.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import { configSchema } from '../agents/managed/routes.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import { usableEndpoints } from '../local/routes.js';
import { ROLE_POLICY } from '../../shared/access.js';
import { RUNTIME_SHORT, STARTERS, backendOf, folderNameProblem, starter, starterCreateSchema, sharedReadme, starterDraft, starterReadme, type FolderState, type StarterCreateInput, type StarterMember, type StarterResult, type StartersInfo, type TeamShape } from '../../shared/starters.js';
import { withinShared } from '../../shared/share.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';

/**
 * Starter projects (upgrade plan, addition C, with 5.4; shared/starters.ts).
 *
 * GET /api/starters: the shapes and the folder new ones are suggested in. GET /api/starters/folder: what the chosen folder
 * is now (refused and why, not there, empty, holding files, already a project), so the dialog says what Create will make
 * before anything is made. It looks at nothing on a drive that is not this PC's own: the drive is asked first, off the
 * event loop and with a time limit, and the answer is kept a while (driveProblem).
 *
 * POST /api/starters makes one, on the owner's confirmation on the page (the page key, the app's own Origin and this
 * start's approval token, as every setup change), all or nothing:
 * 1. Everything that can be refused is checked before the first write, with the services' own rules: the folder by the
 *    managed work-location rules (managed.workLocationProblemAhead: an ordinary local path, no protected or secret-looking
 *    part, outside the app's code, data and indexes and the vault, by spelling and by real path, links followed only after
 *    their targets passed the spelling rules, so a network path is never opened), plus plain-word name rules, a drive of
 *    this PC, no whole drive and no home folder; each teammate's runtime as detection last found it (nothing is run to
 *    look); each configuration as the dialog built it with the New team form's own functions, parsed with the managed
 *    route's own schema, its role's policy as it will be stored, its model against the runtime's own list when that list
 *    has been read, a Local · Strata server that is set up, and admitted by managed.checkCreate (trust, access, MCP, tools,
 *    the ledger's room); the team by teams.checkCreate (a writable store, the team limit, names, handles). The trust
 *    acknowledgement is the owner's own tick in the dialog; the service never supplies it.
 * 2. Then, in order: the folder (made when it is not there), its README (written only when the folder was empty, never over
 *    a file), the project (the one this folder already is, else made through the project route's own function, at the
 *    folder's real path), a managed agent per role and the team around them (as New team makes them, editors in the
 *    shared folder), and the suggested first message, as it is written, as the team conversation's draft.
 *    Each step's undo is registered before the step runs, so a step that fails part-way is taken back too.
 * 3. If a step fails, what this request itself made is taken back (never a folder, file or project that was there before,
 *    nor a file someone else wrote meanwhile), and the answer says what is still there, read from the disk and the stores
 *    afterwards, never assumed.
 * Requests run one at a time, so two Creates on one folder never write the same README: the second finds the first's
 * project and adds its own team to it, which the dialog says beforehand. Nothing is sent and no agent starts (registering
 * the project asks git about the folder, as POST /api/projects does).
 */
export function registerStarterRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { return c.json(await fn(c)); } catch (error) { return fail(c, error); }
  };
  api.get('/starters', wrap((): StartersInfo => ({ starters: STARTERS, folderRoot: starterRoot() })));
  api.get('/starters/folder', wrap((c): Promise<FolderState> => {
    // a shared team (addition D) has no starter id: it says whether its folder is a new one or one that holds the work
    const s = starter(c.req.query('starter') ?? '') ?? (c.req.query('folder') === 'existing' ? { folder: 'existing' as const } : STARTERS[0]!);
    return folderState(ctx, s, (c.req.query('path') ?? '').slice(0, 1000));
  }));
  api.post('/starters', wrap(async (c) => {
    requireOwnerPage(c, ctx);
    const input = await body(c, starterCreateSchema);
    return oneAtATime(ctx, () => createStarter(ctx, input));
  }));
}

const queues = new WeakMap<object, Promise<unknown>>();
/** One starter (or shared team) at a time per service: the second of two at once sees what the first made. */
export function oneAtATime<T>(ctx: AppContext, work: () => Promise<T>): Promise<T> {
  const before = queues.get(ctx) ?? Promise.resolve();
  const run = before.then(work, work);
  queues.set(ctx, run.catch(() => undefined));
  return run;
}

/** Where new starter folders are suggested: the person's Documents folder, under "Agentic OS". */
export function starterRoot(home = os.homedir()): string {
  return home ? path.join(home, 'Documents', 'Agentic OS') : '';
}

/**
 * Whether a drive letter is one of this PC's own drives, asked once in a while and never on the event loop: the drive's
 * root is resolved by the operating system on a worker thread (a mapped network drive resolves to its \\server\share), with
 * a time limit, so a disconnected share cannot hold the service. A local drive is believed for five minutes, a refusal for
 * thirty seconds. Tests replace `resolve` and `limitMs`.
 */
export const starterDrives = {
  resolve: promisify(fs.realpath.native) as (p: string) => Promise<string>,
  limitMs: 2000,
  kept: new Map<string, { until: number; problem?: string }>(),
};
export async function driveProblem(abs: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  const root = path.parse(abs).root, drive = root.slice(0, 2).toUpperCase();
  const kept = starterDrives.kept.get(drive);
  if (kept && kept.until > Date.now()) return kept.problem;
  let problem: string | undefined, timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('late'), { code: 'ETIMEDOUT' })), starterDrives.limitMs); timer.unref?.(); });
    const real = await Promise.race([starterDrives.resolve(root), late]);
    if (!/^[a-z]:[\\/]/i.test(real)) problem = `${drive} is a network drive, not a drive of this PC. Choose a folder on a local drive.`;
  } catch (error) {
    problem = (error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? `${drive} did not answer in time (a network drive that is not connected?). Choose a folder on a local drive.` : `There is no drive ${drive} on this PC.`;
  } finally { if (timer) clearTimeout(timer); }
  starterDrives.kept.set(drive, { until: Date.now() + (problem ? 30_000 : 300_000), ...(problem ? { problem } : {}) });
  return problem;
}

/**
 * The folder rules, before any filesystem call on the folder: a full drive path, names Windows accepts, an ordinary local
 * path (no network, device or short name: supportedManagedPath), not a whole drive, not a home folder or around one, a
 * drive of this PC (driveProblem), then the managed work-location rules (they look at the real path of what exists,
 * following links only to local targets). Returns the folder's real path and the path as written, or the refusal.
 */
async function folderRules(ctx: AppContext, raw: string): Promise<{ abs: string; typed: string } | { reason: string }> {
  const folder = raw.trim().replace(/^"(.*)"$/, '$1');
  if (!folder) return { reason: 'Give the folder’s full path.' };
  const drive = process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(folder) : path.posix.isAbsolute(folder);
  if (!drive) return { reason: 'Give the full path of the folder, starting at a drive (such as C:\\Projects\\my-web-app). A network or device path is not used.' };
  const named = folderNameProblem(folder);
  if (named) return { reason: named };
  if (!supportedManagedPath(folder)) return { reason: `${folder} is not an ordinary folder on this PC (a network path, a device or a short name). Choose a folder on a local drive.` };
  const typed = path.resolve(folder);
  if (path.parse(typed).root.toLowerCase() === typed.toLowerCase() || path.parse(typed).root.toLowerCase() === `${typed}${path.sep}`.toLowerCase()) return { reason: `${typed} is a whole drive. Choose or name a folder inside it.` };
  const home = realpathLenient(os.homedir());
  if (isInside(typed, home)) return { reason: `${typed} is ${typed.toLowerCase() === home.toLowerCase() ? 'your home folder' : 'a folder that holds your home folder'}, which holds your settings and other apps’ data. Choose a folder inside it, such as Documents.` };
  const away = await driveProblem(typed);
  if (away) return { reason: away };
  const managed = ctx.agents.managed;
  if (!managed) return { reason: 'Managed agents are not available in this build, so no folder can be checked for them.' };
  const problem = managed.workLocationProblemAhead(typed);
  if (problem) return { reason: `${typed} cannot be used: ${problem}` };
  // the folder's real path (a link on the way followed, as the rules just checked it): the project is registered there, so
  // its agents' folders and the team's folder are one and the same path
  const abs = localManagedPath(typed, true);
  if (!abs) return { reason: `${typed} cannot be used: the folder could not be read.` };
  if (isInside(abs, home)) return { reason: `${typed} leads to ${abs}, which holds your home folder. Choose a folder inside it, such as Documents.` };
  return { abs, typed };
}

/** What the folder is now (only after the rules passed it): not there, empty, holding files; whether it is a project. */
export async function folderState(ctx: AppContext, s: Pick<TeamShape, 'folder'>, raw: string): Promise<FolderState> {
  const rules = await folderRules(ctx, raw);
  if ('reason' in rules) return { path: raw.trim(), state: 'refused', reason: rules.reason };
  const { abs, typed } = rules, via = abs.toLowerCase() !== typed.toLowerCase() ? { typed } : {};
  let st: fs.Stats | undefined;
  try { st = fs.statSync(abs); } catch { st = undefined; }
  if (st && !st.isDirectory()) return { path: abs, state: 'refused', reason: `${abs} is a file, not a folder.` };
  const project = projectAt(ctx, abs, typed);
  if (!st) return s.folder === 'existing' ? { path: abs, state: 'refused', reason: `${abs} was not found on this PC. Choose the folder your code is in.` } : { path: abs, ...via, state: 'missing' };
  const entries = fs.readdirSync(abs);
  return { path: abs, ...via, state: entries.length ? 'files' : 'empty', ...(entries.includes('.git') ? { git: true } : {}), ...(project ? { project: { id: project.id, name: project.name } } : {}) };
}

/** The registered project whose folder this is: its recorded folder against the real path and the path as written, read
 * from the store only (no project's folder is looked at, so a keystroke in the dialog costs nothing per project). */
function projectAt(ctx: AppContext, abs: string, typed = abs) {
  const want = new Set([abs.toLowerCase(), typed.toLowerCase()]);
  return ctx.store.state.projects.find((p) => !p.archived && p.rootPath && want.has(path.resolve(p.rootPath).toLowerCase()));
}

/** How long ago, in words. */
function ago(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return min < 1 ? 'just now' : min < 90 ? `${min} minute${min === 1 ? '' : 's'} ago` : min < 36 * 60 ? `${Math.round(min / 60)} hours ago` : `${Math.round(min / 1440)} days ago`;
}

/**
 * One write's undo, registered before the write runs: `undo` takes back what this request made (true when it removed
 * something), `left` says, from the disk or the stores as they are afterwards, what of it is still there.
 */
interface Undo { undo: () => boolean; left: () => string | undefined }

/** Makes a starter project (see the routes' note). */
export async function createStarter(ctx: AppContext, input: StarterCreateInput, beforeWrite?: (state: FolderState) => void, exclusiveChild = false): Promise<StarterResult> {
  const s = starter(input.starter);
  if (!s) throw coded('No such starter project.', 'NOT_FOUND');
  return createFromShape(ctx, s, input, { from: 'starter', label: s.name }, beforeWrite, exclusiveChild);
}

/**
 * Where a team shape came from (addition D): a starter that ships with the app, or a file someone shared. A shared shape's
 * roles carry a ceiling: each teammate's configuration is held to it (shared/share.ts withinShared) on top of every rule a
 * starter keeps, so a file never makes an agent wider than it says, never Trusted, with no MCP server and no folder of its
 * own beyond the project's.
 */
export interface ShapeOrigin {
  from: 'starter' | 'shared';
  label: string;
  /** A shared shape's objective and first message as the person left them in the dialog (shown word for word, editable). */
  objective?: string;
  firstMessage?: string;
}
export type ShapeCreateInput = Omit<StarterCreateInput, 'starter'>;

/** Makes a project and a team from a team shape: the one creation path for starters and shared teams (see the routes' note). */
export async function createFromShape(ctx: AppContext, given: TeamShape, input: ShapeCreateInput, origin: ShapeOrigin, beforeWrite?: (state: FolderState) => void, exclusiveChild = false): Promise<StarterResult> {
  const shared = origin.from === 'shared';
  const refuse = (text: string, code = 'BAD_REQUEST') => coded(`${text} Nothing was made.`, code);
  // a shared shape with the objective and first message the person left; an objective he left as the file wrote it is
  // marked as the file's, and every agent is told so (server/orchestration/teams.ts brief) until he edits or saves it
  const objective = shared && origin.objective !== undefined ? origin.objective.trim() : given.objective;
  const firstMessage = shared && origin.firstMessage !== undefined ? origin.firstMessage.trim() : given.firstMessage;
  if (shared && (/(?![\t\n\r])\p{Cc}/u.test(objective) || /(?![\t\n\r])\p{Cc}/u.test(firstMessage))) throw refuse('The objective or the first message holds a control character.');
  const s: TeamShape = { ...given, objective, firstMessage };
  const objectiveFrom = shared && objective && objective === given.objective.trim() ? 'file' as const : undefined;

  // ---------------------------------------------------------------- 1. everything that can be refused, before any write
  const state = await folderState(ctx, s, input.folder);
  if (state.state === 'refused') throw refuse(state.reason);
  const abs = state.path;
  const managed = ctx.agents.managed;
  const seen = new Set<string>();
  const members = input.members.map((m) => {
    const role = s.roles.find((r) => r.key === m.role);
    if (!role) throw refuse(`"${m.role}" is not a role of ${s.name}.`);
    if (seen.has(m.role)) throw refuse(`${role.title} is named twice.`);
    seen.add(m.role);
    return { ...m, def: role };
  });
  const known = runtimeDetector(ctx).lastKnown();
  const lookedLongAgo = !!known && Date.now() - Date.parse(known.checkedAt) > 15 * 60_000;
  let agents: Array<{ def: TeamShape['roles'][number]; runtime: StarterCreateInput['members'][number]['runtime']; provider: Backend; config: ManagedConfig }> = [];
  if (members.length) {
    if (!managed || !ctx.rooms) throw refuse('Managed agents and teams are not available in this build, so the team cannot be made.', 'UNAVAILABLE');
    if (!input.trust) throw refuse('Tick “I trust these AI tools and the chosen folder” first. It confirms you accept the limits each agent gets.', 'NOT_APPROVED');
    if (!known) throw refuse('Lattice Aspect has not looked for AI tools since it started. Open the first screen or press Check again, then Create.', 'CONFLICT');
    agents = members.map((m) => {
      const found = known.runtimes.find((r) => r.key === m.runtime);
      if (!found?.installed) throw refuse(`${RUNTIME_SHORT[m.runtime]} was not found on this PC when Lattice Aspect last looked (${ago(known.checkedAt)}). Choose a tool it found, or click Check again.`);
      const parsed = configSchema.safeParse(m.config);
      if (!parsed.success) throw refuse(`${m.def.title}’s settings are not complete: ${parsed.error.issues[0]?.message ?? 'they could not be read'}.`);
      const config = parsed.data as ManagedConfig;
      const { backend, localRuntime } = backendOf(m.runtime);
      // the policy as it will be stored: a role field sets it (the managed service stamps ROLE_POLICY[role] over it)
      const policy = config.role ? ROLE_POLICY[config.role] : config.policy;
      if (config.policy !== ROLE_POLICY[m.def.role] || policy !== ROLE_POLICY[m.def.role]) throw refuse(`${m.def.title} ${ROLE_POLICY[m.def.role] === 'workspace' ? 'writes in the folder' : 'only reviews'}, so its settings must say so.`);
      // a shared role's ceiling (addition D): never wider than the file says, never Trusted, no MCP server or folder of its own
      if (shared) {
        const beyond = withinShared(backend, config, m.def);
        if (beyond.length) throw refuse(`${m.def.title} on ${RUNTIME_SHORT[m.runtime]} would get more than this file allows: ${beyond.join('; ')}. Choose another tool for it, narrow it under Change permissions, or make the team without it.`);
      }
      if (backend === 'local' && (config.localRuntime ?? 'strata') !== localRuntime) throw refuse(`${m.def.title}’s settings are for the other Local runtime.`);
      const listed = managed.knownModels(backend);
      if (backend !== 'opencode' && listed && !listed.includes(config.model)) throw refuse(`${RUNTIME_SHORT[m.runtime]} does not list the model “${config.model}” for ${m.def.title}. Choose one from its list.`);
      if (localRuntime === 'strata') {
        const servers = usableEndpoints(ctx);
        if (!servers.length) throw refuse('No Local model server is set up on this PC, so Local · Strata cannot take a role. Choose another tool, or set up a server first.');
        if (config.localEndpoint && !servers.some((e) => e.id === config.localEndpoint)) throw refuse(`The Local server “${config.localEndpoint}” chosen for ${m.def.title} is not set up on this PC. Choose one of its servers.`);
      }
      return { def: m.def, runtime: m.runtime, provider: backend, config };
    });
    try {
      managed.checkCreate(abs, agents.map((a) => ({ provider: a.provider, config: a.config })));
      ctx.rooms.teams.checkCreate({ name: input.name, objective: s.objective, participants: agents.map((a) => ({ handle: a.def.handle })) });
    } catch (error) {
      throw refuse((error as Error).message, (error as { code?: string }).code ?? 'BAD_REQUEST');
    }
  }

  // ---------------------------------------------------------------- 2. the writes, each undo registered before its write
  beforeWrite?.(state);
  const done: Undo[] = [];
  const at = nowIso();
  try {
    let folderMade = false;
    if (state.state === 'missing') {
      // every folder this will make, deepest first (each taken back only while it is empty)
      const made: string[] = [];
      for (let d = abs; !fs.existsSync(d) && d !== path.dirname(d); d = path.dirname(d)) made.push(d);
      done.push({
        undo: () => { if (exclusiveChild && !folderMade) return false; let removed = false; for (const d of made) { if (fs.existsSync(d) && fs.readdirSync(d).length === 0) { fs.rmdirSync(d); removed = true; } } return removed; },
        left: () => {
          const top = made.at(-1);
          if (!top || !fs.existsSync(top)) return undefined;
          const names = fs.readdirSync(top);
          return `the folder ${top}${names.length ? ` (it holds ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''})` : ''}`;
        },
      });
      fs.mkdirSync(abs, { recursive: !exclusiveChild });
      folderMade = true;
    }
    let readme: StarterResult['folder']['readme'] = fs.existsSync(path.join(abs, 'README.md')) ? 'existed' : 'none';
    if (s.folder === 'new' && (state.state === 'missing' || state.state === 'empty') && !state.project) {
      const file = path.join(abs, 'README.md'), text = shared ? sharedReadme(s, input.name, at, origin.label) : starterReadme(s, input.name, at);
      let fd: number | undefined;
      try { fd = fs.openSync(file, 'wx'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; readme = 'existed'; }
      if (fd !== undefined) {
        // the file is this request's from the moment it exists: a write that stops part-way leaves a part of the text,
        // which the undo also takes back; a file someone else changed meanwhile is left and said
        const ours = () => { try { const now = fs.readFileSync(file, 'utf8'); return text.startsWith(now); } catch { return false; } };
        done.push({
          undo: () => { if (fs.existsSync(file) && ours()) { fs.unlinkSync(file); return true; } return false; },
          left: () => (fs.existsSync(file) ? `its README${ours() ? '' : ' (changed while this attempt ran)'}` : undefined),
        });
        try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
        readme = 'written';
      }
    }
    const prior = state.project ? ctx.store.state.projects.find((p) => p.id === state.project!.id) : projectAt(ctx, abs);
    let project = prior;
    if (!project) {
      // createProject adds path.resolve(folder) to the roots unless that exact spelling is there: only that entry is taken back
      const root = path.resolve(abs), hadRoot = ctx.config.roots.includes(root);
      const before = new Set(ctx.store.state.projects.map((p) => p.id));
      // a project this request registered: by its folder and not there before (createProject can fail after storing it)
      const mine = () => ctx.store.state.projects.filter((p) => !before.has(p.id) && p.rootPath?.toLowerCase() === abs.toLowerCase());
      done.push({
        undo: () => {
          const ids = new Set(mine().map((p) => p.id));
          if (ids.size) ctx.store.mutate((st) => { st.projects = st.projects.filter((p) => !ids.has(p.id)); });
          if (!hadRoot) ctx.config.roots = ctx.config.roots.filter((r) => r !== root);
          for (const id of ids) { try { ctx.store.appendEvent({ type: 'project.removed', entityType: 'project', entityId: id, projectId: id, actor: { kind: 'user', name: 'user' }, summary: `Project taken back: ${shared ? 'the shared setup' : 'the starter'} "${origin.label}" did not finish` }); } catch { /* the record is a log line; the project is gone either way */ } }
          return ids.size > 0;
        },
        left: () => { const p = mine()[0]; return p ? `the project ${p.name}` : undefined; },
      });
      project = createProject(ctx, { name: input.name, kind: s.projectKind ?? 'code', description: s.what, rootPath: abs, tags: [shared ? 'shared' : 'starter'] }, `Project created from ${shared ? 'the shared setup' : 'the starter'} "${origin.label}": ${input.name}`);
    }

    let team: StarterResult['team'];
    if (agents.length) {
      const teamMembers = () => new Set(ctx.rooms.teams.members().map((m) => m.sessionId));
      const made: StarterMember[] = [];
      for (const a of agents) {
        const key = `${origin.from}:${input.key}:${a.def.key}`;
        if (!managed!.sessionForKey(key)) {
          done.push({
            undo: () => { const x = managed!.sessionForKey(key); return x ? managed!.withdraw(x.id, teamMembers()) : false; },
            left: () => (managed!.sessionForKey(key) ? `the agent ${a.def.title}` : undefined),
          });
        }
        const session = managed!.create({ idempotencyKey: key, provider: a.provider, title: `${input.name} · ${a.def.title}`, projectId: project.id, config: a.config });
        made.push({ handle: a.def.handle, title: a.def.title, runtime: a.runtime, model: a.config.model, sessionId: session.id });
      }
      const teamKey = `${origin.from}:${input.key}`;
      if (!ctx.rooms.teams.keyed(teamKey)) {
        done.push({
          undo: () => ctx.rooms.withdrawTeam(teamKey),
          left: () => { const t = ctx.rooms.teams.keyed(teamKey); return t ? `the team ${t.name}` : undefined; },
        });
      }
      const snap = ctx.rooms.teams.create({ idempotencyKey: teamKey, name: input.name, objective: s.objective, ...(objectiveFrom ? { objectiveFrom } : {}), participants: made.map((m) => ({ sessionId: m.sessionId, handle: m.handle, role: m.title })), projectId: project.id, isolation: 'shared' });
      const roomId = snap.team.conversations[0];
      // the suggested first message waits in the team conversation's composer, written to the first role; sending it is
      // the person's own click (the draft goes with the team if the team is taken back)
      let draft = false;
      if (roomId) {
        try {
          const d = ctx.rooms.draft(roomId);
          const text = starterDraft(s);
          if (text && !d.text.trim()) ctx.rooms.putDraft(roomId, { text, version: d.version });
          draft = !!text;
        } catch { /* the team is made; the composer starts empty */ }
      }
      team = { id: snap.team.id, name: snap.team.name, ...(roomId ? { roomId } : {}), members: made, draft };
    }

    ctx.store.appendEvent({ type: shared ? 'share.team.imported' : 'starter.created', entityType: 'project', entityId: project.id, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: `${shared ? 'Shared setup' : 'Starter project'} "${origin.label}" made in ${abs}${team ? `, with a team of ${team.members.length}` : ''}. Nothing was sent.` });
    const result: StarterResult = { project: { id: project.id, name: project.name, rootPath: project.rootPath ?? abs, made: !prior }, folder: { path: abs, made: folderMade, readme }, ...(team ? { team } : {}), message: '' };
    result.message = madeSentence(result, !members.length && !!known && !known.runtimes.some((r) => r.installed)) + (team && lookedLongAgo ? ` Lattice Aspect last looked for AI tools ${ago(known!.checkedAt)}; if one was removed since, its first turn says so.` : '');
    return result;
  } catch (error) {
    // ---------------------------------------------------------------- 3. take back what this attempt made, and say what is left
    let removed = false;
    for (const step of [...done].reverse()) {
      try { removed = step.undo() || removed; } catch { /* what stays is read below */ }
    }
    const left: string[] = [];
    for (const step of done) {
      let still: string | undefined;
      try { still = step.left(); } catch { still = 'something this attempt made (it could not be checked)'; }
      if (still) left.push(still);
    }
    const why = (error as Error).message.replace(/ Nothing was made\.$/, '');
    const list = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : left[0];
    const tail = left.length ? `What this attempt made was taken back except ${list}, which ${left.length > 1 ? 'are' : 'is'} still there.` : removed ? 'What this attempt had made was taken back; nothing is left behind.' : 'Nothing was made.';
    // the app's own codes keep their answer; a system error (ENOSPC, EPERM…) answers as unavailable, not as a fault
    const code = (error as { code?: string }).code;
    throw coded(`${why} ${tail}`, code && !/^E[A-Z]+$/.test(code) ? code : 'UNAVAILABLE');
  }
}

/** What was made and what already existed, in words. */
export function madeSentence(r: StarterResult, noToolFound = false): string {
  const folder = r.folder.made ? `Made the folder ${r.folder.path}` : `Used the folder ${r.folder.path}`;
  const readme = r.folder.readme === 'written' ? ' and wrote its README' : r.folder.readme === 'existed' ? ' (its README was already there and was left as it was)' : '';
  const project = r.project.made ? `registered it as the project ${r.project.name}` : `used the project ${r.project.name}, which it already was`;
  const team = r.team ? ` Made a team of ${r.team.members.length}: ${r.team.members.map((m) => `${m.title} (${RUNTIME_SHORT[m.runtime]})`).join(' and ')}. ${r.team.draft ? `Nothing was sent; your first message waits in the team conversation.` : 'Nothing was sent and no agent started; write to the team in its conversation to begin.'}` : noToolFound ? ' No team was made: no AI tool was found on this PC.' : ' No team was made: no AI tool was chosen.';
  return `${folder}${readme}, and ${project}.${team}`;
}

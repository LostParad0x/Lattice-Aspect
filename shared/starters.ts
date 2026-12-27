import { z } from 'zod/v3';
import type { Backend } from './unified.js';
import type { RuntimeDetectionReport, RuntimeStatus } from './runtime-contract.js';
import { RUNTIME_KEYS, type RuntimeKey } from './runtimes.js';
import type { LocalRuntime } from './local-runtimes.js';
import { DEV_TOOLS, normalDomain, type AccessMode, type DevTool, type NetworkMode } from './access.js';
import { AGENT_TOOL_GRANTS, type AgentToolGrant } from './tools.js';
import { EVERYONE, HANDLE_RE } from './rooms.js';
import { managedOnly } from './crew-runtimes.js';

/** Handles a teammate cannot have: they address everyone, the person or the app (server/orchestration/teams.ts RESERVED). */
export const RESERVED_HANDLES: readonly string[] = [...EVERYONE, 'user', 'system', 'agentic-os'];
/** Whether a runtime can take a Test role. OpenCode's native command tool is available through its ACP session, so it
 * supports the same test policy even though it is a managed-only runtime. */
export const takesTestRole = (key: RuntimeKey): boolean => backendOf(key).backend === 'opencode' || !managedOnly(backendOf(key).backend);

/**
 * Starter projects (upgrade plan, addition C, with 5.4; 2026-11-10): ready-made shapes so a newcomer has a first thing to
 * do. Making one makes a project in a folder (a new or empty one gets a short README saying what it is for) and, where the
 * PC has an AI tool, a team of new managed agents with roles, as the Team panel's New team makes one, and puts a suggested
 * first message in the team's conversation as its draft. It sends nothing and starts no agent: the first message is the
 * person's own click on Send. Every runtime the app runs can take every role (TEAM_RUNTIMES), so the shapes work with
 * whichever tools detection found, one of them or several, a local model included.
 */

export type StarterId = 'web-app' | 'research' | 'writing' | 'existing-code';
export const STARTER_IDS: readonly StarterId[] = ['web-app', 'research', 'writing', 'existing-code'];

export interface StarterRole {
  key: string;
  /** The role's name as the team shows it. */
  title: string;
  /** The teammate's handle (@builder). */
  handle: string;
  /** What it may do: edit writes in the project's folder, review only reads (shared/access.ts ROLE_POLICY). */
  role: 'edit' | 'review';
  /** What it does, in one line. */
  does: string;
  /**
   * It looks things up on the web (the Researcher): it starts with the runtime's "Ask when needed" network where the
   * runtime offers it (off until the person grants it, offered when the agent asks), and its card says so; where the
   * runtime cannot ask, the card says to turn the network on under Change permissions. Never on by itself.
   */
  looksUp?: boolean;
}

/**
 * A team shape (addition D, 2026-11-11): a project to make and a team of roles to make in it, with nothing of anyone's PC
 * in it. A starter project is a team shape that ships with the app; a shared team (shared/share.ts, kind "team") is a team
 * shape someone exported. Both are read by one loader (loadTeamShape) and made by one creation path (POST /api/starters
 * and POST /api/share/team both run server/starters/routes.ts createFromShape): all or nothing, nothing sent, no agent
 * started. A shared role may also say which runtime and model its maker used (`prefer`, a suggestion the person importing
 * can change) and the most it may do (`permissions`, a ceiling: the import never makes it wider, shared/share.ts
 * withinShared). A starter's roles say neither: their permissions are New team's own seed.
 */
export type ShapeRoleKind = 'edit' | 'review' | 'test';
/**
 * The most a shared role may do, in the permissions editor's own terms and in no runtime's: its filesystem mode, network
 * (with the destinations it was limited to), approvals and tool groups. Trusted is never one: a file cannot set it, and
 * the person importing chooses it himself afterwards. No folder and no MCP server is ever named (they are one PC's own).
 */
export interface SharedPermissions {
  access: AccessMode;
  network: NetworkMode;
  approvals: 'ask' | 'scoped';
  /** Public host names its web tools were limited to (only where its runtime enforces a limit). */
  domains?: string[];
  /** Codex Project Restricted's read-only development tools. */
  tools?: DevTool[];
  grants?: AgentToolGrant[];
}
/** A shared role that declares nothing may do the least: its folder only, no network, asks for everything. */
export const NARROWEST: SharedPermissions = { access: 'restricted', network: 'off', approvals: 'ask' };
export interface ShapeRole extends Omit<StarterRole, 'role'> {
  role: ShapeRoleKind;
  /** What its maker ran it on: a suggestion, offered when this PC has that runtime. */
  prefer?: { runtime?: RuntimeKey; model?: string; effort?: string };
  /** The most it may do here (a shared role; NARROWEST when absent). A starter's role has none. */
  permissions?: SharedPermissions;
}
export interface TeamShape {
  name: string;
  /** What it is for, in one sentence. */
  what: string;
  /** 'new': a new or empty folder, which gets a README; 'existing': a folder that already holds the work, left as it is. */
  folder: 'new' | 'existing';
  /** The folder's suggested name under the suggested root (new folders only). */
  folderName: string;
  /** The project's suggested name. */
  projectName: string;
  /** Whether the project is code (absent: code). */
  projectKind?: 'code' | 'non-code';
  /** The team's objective. */
  objective: string;
  roles: ShapeRole[];
  /** The suggested first message, left as the team conversation's draft (starterDraft); may be empty. */
  firstMessage: string;
}

export interface Starter extends TeamShape {
  id: StarterId;
  roles: StarterRole[];
}

export const STARTERS: readonly Starter[] = [
  {
    id: 'web-app', name: 'Build a web app', what: 'A small website or web app, made by a builder and checked by a reviewer.', folder: 'new', folderName: 'my-web-app', projectName: 'My web app', projectKind: 'code',
    objective: 'Build a small web app that does what the owner describes, one working step at a time, each step reviewed before the next.',
    roles: [
      { key: 'builder', title: 'Builder', handle: 'builder', role: 'edit', does: 'Writes the code in the project folder.' },
      { key: 'reviewer', title: 'Reviewer', handle: 'reviewer', role: 'review', does: 'Reads the changes and says what to fix.' },
    ],
    firstMessage: 'Hello. I want to build a small web app. Before writing any code, ask me what it should do and who will use it, then suggest a simple first version.',
  },
  {
    id: 'research', name: 'Research a topic', what: 'Find out about something and keep what you learn as notes in one folder.', folder: 'new', folderName: 'my-research', projectName: 'My research', projectKind: 'non-code',
    objective: 'Research the topic the owner names and keep the findings, with their sources, as plain notes in the project folder.',
    roles: [
      { key: 'researcher', title: 'Researcher', handle: 'researcher', role: 'edit', does: 'Looks things up and writes the findings as notes.', looksUp: true },
      { key: 'checker', title: 'Checker', handle: 'checker', role: 'review', does: 'Reads the notes and points out gaps and weak sources.' },
    ],
    firstMessage: 'Hello. I want to research a topic. Ask me what the topic is and what I want to know, then propose a short plan before you start.',
  },
  {
    id: 'writing', name: 'Write a document', what: 'A piece of writing, such as a guide, an essay or a plan, drafted and edited.', folder: 'new', folderName: 'my-document', projectName: 'My document', projectKind: 'non-code',
    objective: 'Write the document the owner describes as a plain text file in the project folder, drafted and then edited.',
    roles: [
      { key: 'writer', title: 'Writer', handle: 'writer', role: 'edit', does: 'Drafts the document in the project folder.' },
      { key: 'editor', title: 'Editor', handle: 'editor', role: 'review', does: 'Reads the draft and suggests changes.' },
    ],
    firstMessage: 'Hello. I want to write a document. Ask me what it is for and who will read it, then suggest an outline before drafting.',
  },
  {
    id: 'existing-code', name: 'Improve code you already have', what: 'Work on a folder of code that is already on this PC, with a builder and a reviewer.', folder: 'existing', folderName: '', projectName: 'My code', projectKind: 'code',
    objective: 'Improve the code in the project folder as the owner asks, one reviewed change at a time, without breaking what works.',
    roles: [
      { key: 'builder', title: 'Builder', handle: 'builder', role: 'edit', does: 'Makes the changes in the project folder.' },
      { key: 'reviewer', title: 'Reviewer', handle: 'reviewer', role: 'review', does: 'Reads the changes and says what to fix.' },
    ],
    firstMessage: 'Hello. Please look through this project and tell me in plain words what it does and how it is laid out. Do not change anything yet.',
  },
];

export const starter = (id: string): Starter | undefined => STARTERS.find((s) => s.id === id);

/**
 * The draft a starter leaves in its team conversation: the first message as it is written, with no leading @mention
 * (the owner, 2026-11-13). The composer's tick boxes choose who it goes to (every agent
 * starts ticked); the person sends it, or not.
 */
export const starterDraft = (s: Pick<TeamShape, 'firstMessage'>): string => (!s.firstMessage.trim() ? '' : s.firstMessage);

/** One runtime detection found on this PC, as a starting point offers it: what to run and its name. */
export interface RuntimeChoice {
  localModel?: string;
  localEndpoint?: string;
  key: RuntimeKey;
  backend: Backend;
  localRuntime?: LocalRuntime;
  label: string;
  signedIn: RuntimeStatus['signedIn'];
  signInCommand?: string;
}

/** A runtime's name as the app's places and cards say it (the provider's name; Local with its sub-runtime). */
export const RUNTIME_SHORT: Record<RuntimeKey, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', 'local-strata': 'Local · Strata', 'local-hermes': 'Local · Hermes' };

/** The runtime a detection key runs on (local-strata and local-hermes are Local with its sub-runtime). */
export function backendOf(key: RuntimeKey): { backend: Backend; localRuntime?: LocalRuntime } {
  return key === 'local-strata' ? { backend: 'local', localRuntime: 'strata' } : key === 'local-hermes' ? { backend: 'local', localRuntime: 'hermes' } : { backend: key };
}

const SIGNED_ORDER: Record<RuntimeStatus['signedIn'], number> = { yes: 0, 'not-needed': 1, unknown: 2, no: 3 };

/**
 * The runtimes found on this PC, in the order to offer them: signed in first, then those that need no sign-in or cannot
 * say, then those that said they are not signed in; within each, detection's own order. Every runtime the app runs is
 * here when found: Claude, Codex, Gemini, Grok, Local · Strata and Local · Hermes alike.
 */
export function runtimeChoices(report: Pick<RuntimeDetectionReport, 'runtimes'> | undefined): RuntimeChoice[] {
  const found = (report?.runtimes ?? []).filter((r) => r.installed && RUNTIME_KEYS.includes(r.key));
  return found
    .map((r, i) => ({ r, i }))
    .sort((a, b) => SIGNED_ORDER[a.r.signedIn] - SIGNED_ORDER[b.r.signedIn] || a.i - b.i)
    .map(({ r }) => ({ key: r.key, ...backendOf(r.key), label: r.label, signedIn: r.signedIn, ...(r.signInCommand ? { signInCommand: r.signInCommand } : {}) }));
}

/**
 * A runtime for each role: the first choice builds; a reviewer takes the next one found that is not known to be signed
 * out (a second pair of eyes from another tool), else the builder's. With one runtime every role uses it; with none, no
 * role has one. Choices come signed in first (runtimeChoices), so a tool that said it is not signed in is picked only
 * when nothing else was found, and the dialog says so beside it.
 */
export function assignRuntimes(roles: ReadonlyArray<Pick<ShapeRole, 'role'>>, choices: readonly RuntimeChoice[]): Array<RuntimeKey | undefined> {
  if (!choices.length) return roles.map(() => undefined);
  const usable = choices.filter((c) => c.signedIn !== 'no');
  const pool = usable.length ? usable : choices;
  let next = 0;
  return roles.map((r) => {
    if (r.role !== 'review') return pool[0]!.key;
    next = Math.min(next + 1, pool.length - 1);
    return pool[next]!.key;
  });
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\..*)?$/i;
/**
 * Why Windows would refuse or mishandle a folder name, in plain words, or undefined. Each part of the path is checked:
 * characters Windows does not allow, a name ending in a dot or a space (it is made but Explorer cannot open or delete it),
 * the reserved device names, and short 8.3 names. The managed work-location rules (supportedManagedPath) still decide.
 */
export function folderNameProblem(folder: string): string | undefined {
  const body = folder.replace(/^[a-z]:[\\/]/i, '');
  for (const part of body.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..') return 'Write the folder without "..": give its full path.';
    const bad = /[<>:"|?*\p{Cc}]/u.exec(part);
    if (bad) return `"${part}" has a character Windows does not allow in a folder name (${bad[0] === '\t' ? 'a tab' : bad[0]}). Use letters, digits, spaces, dashes or underscores.`;
    if (/[. ]$/.test(part)) return `"${part}" ends in a ${part.endsWith('.') ? 'dot' : 'space'}. Windows makes such a folder but Explorer cannot open or delete it: remove the trailing ${part.endsWith('.') ? 'dot' : 'space'}.`;
    if (DEVICE_NAME.test(part)) return `"${part}" is a name Windows keeps for a device. Choose another name.`;
    if (/~\d(?:\.|$)/.test(part)) return `"${part}" looks like a short (8.3) name. Write the folder's full name.`;
  }
  return undefined;
}

/**
 * What the folder chosen for a starter is now, read before anything is made (GET /api/starters/folder). `path` is the
 * folder's real path, the one the project is registered at; `typed`, when it differs (a link on the way), is the path as
 * written.
 */
export type FolderState =
  | { path: string; state: 'refused'; reason: string }
  | { path: string; typed?: string; state: 'missing' | 'empty' | 'files'; git?: boolean; project?: { id: string; name: string } };

const COUNT = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];

/**
 * What Create will make, in one plain sentence, from the folder as it is now: a folder that is not there is made with a
 * README; an empty one gets the README; one that holds files is added as it is; one that is already a project is used
 * under that project's name and nothing in it changes. Then the team, or why there is none.
 */
export function starterSays(s: Pick<TeamShape, 'folder'>, folder: FolderState | undefined, members: ReadonlyArray<{ title: string; label?: string }>, toolFound = true): string {
  if (folder?.state === 'refused') return `Nothing can be made in that folder: ${folder.reason.replace(/ Nothing was made\.$/, '')}`;
  const where = folder?.path ? `${folder.path}${folder.typed ? ` (where ${folder.typed} leads)` : ''}` : 'the folder you name';
  if (folder?.state === 'missing' && s.folder === 'existing') return `${where} was not found: choose the folder your code is in.`;
  const place = !folder ? `Uses ${where}` : folder.project ? `Uses ${where}, which is already the project “${folder.project.name}” (nothing in the folder changes)` : folder.state === 'missing' ? `Makes the folder ${where} with a README saying what it is for and adds it as a project` : folder.state === 'empty' ? `Writes a README saying what it is for into the empty folder ${where} and adds it as a project` : `Adds ${where} as a project as it is (nothing in it changes)`;
  const team = members.filter((m) => m.label);
  if (!team.length) return toolFound ? `${place}. No AI tool was chosen, so no team is made. You can add one later from the Team panel.` : `${place}. No AI tool was found on this PC, so no team is made yet. Once one is installed, add teammates from the Team panel.`;
  const names = team.map((m) => `${m.title} (${m.label})`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `${place}, then ${folder?.project ? 'adds' : 'makes'} a team of ${COUNT[team.length] ?? team.length} agent${team.length === 1 ? '' : 's'}: ${list}. Nothing is sent and no agent starts yet. A first message waits in the team conversation for you to send.`;
}

const keySchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const starterCreateSchema = z.object({
  /** One per filled-in form and attempt: a changed form or a failed attempt gets a new one (the dialog). */
  key: keySchema,
  starter: z.enum(STARTER_IDS as unknown as [StarterId, ...StarterId[]]),
  name: z.string().trim().min(1).max(120),
  folder: z.string().trim().min(1).max(1000),
  /** The owner's own acknowledgement in the dialog ("I trust these AI tools and the chosen folder"); never supplied. */
  trust: z.boolean().default(false),
  /**
   * One per role of the starter: its runtime and the configuration the dialog built with the New team form's own
   * functions (newDraft, configFrom), checked by the service as POST /api/managed/sessions checks it. None: no team.
   */
  members: z.array(z.object({ role: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), runtime: z.enum(RUNTIME_KEYS as unknown as [RuntimeKey, ...RuntimeKey[]]), config: z.record(z.unknown()) }).strict()).max(6).default([]),
}).strict();
export type StarterCreateInput = z.infer<typeof starterCreateSchema>;

export interface StarterMember { handle: string; title: string; runtime: RuntimeKey; model: string; sessionId: string }

export interface StarterResult {
  /** made: this request registered it; false: the folder already was this project. */
  project: { id: string; name: string; rootPath: string; made: boolean };
  /** made: this request made the folder; readme: written by this request, already there, or none written. */
  folder: { path: string; made: boolean; readme: 'written' | 'existed' | 'none' };
  team?: { id: string; name: string; roomId?: string; members: StarterMember[]; draft: boolean };
  /** What was made and what already existed, in words. */
  message: string;
}

/** What GET /api/starters answers: the shapes, and where new folders are suggested. */
export interface StartersInfo {
  starters: readonly Starter[];
  /** The folder new starter folders are suggested in (the person can change it). */
  folderRoot: string;
}

/** The folder a new starter is suggested at. */
export function suggestedFolder(root: string, s: Pick<TeamShape, 'folder' | 'folderName'>): string {
  if (s.folder === 'existing' || !root) return '';
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${s.folderName}`;
}

/** The README a new or empty starter folder gets: what the project is for and how it was made. */
export function starterReadme(s: TeamShape, name: string, at: string, from = `the starter project "${s.name}"`): string {
  return `# ${name}\n\n${s.objective}\n\n## The team\n\n${s.roles.map((r) => `- **${r.title}** (@${r.handle})${r.does ? `: ${r.does}` : ''}`).join('\n')}\n\nMade from ${from} in Lattice Aspect on ${at.slice(0, 10)}. Nothing was sent to any agent when it was made: write to the team in its conversation to begin.\n`;
}

/**
 * The README a shared team's new or empty folder gets (addition D): the file's own words (its name, the objective and each
 * role) as plain text in a fenced block longer than any run of backticks in them, so nothing a stranger wrote is read as
 * markdown (no link, image or heading of theirs); only the project's name, which the person typed or kept, is a heading.
 */
export function sharedReadme(s: TeamShape, name: string, at: string, label: string): string {
  const body = [`Shared setup: ${label}`, `Objective: ${s.objective}`, 'The team:', ...s.roles.map((r) => `- ${r.title} (@${r.handle})${r.does ? `: ${r.does}` : ''}`)].join('\n');
  const fence = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `# ${name.replace(/[\r\n]+/g, ' ')}\n\nMade in Lattice Aspect on ${at.slice(0, 10)} from a file someone shared. What the file says, as plain text:\n\n${fence}text\n${body}\n${fence}\n\nNothing was sent to any agent when it was made: write to the team in its conversation to begin.\n`;
}

// ---------------------------------------------------------------- the one loader for team shapes (addition D)

const SHAPE_KEYS = ['name', 'what', 'folder', 'folderName', 'projectName', 'projectKind', 'objective', 'roles', 'firstMessage'];
const ROLE_KEYS = ['key', 'title', 'handle', 'role', 'does', 'looksUp', 'prefer', 'permissions'];
const PERMISSION_KEYS = ['access', 'network', 'approvals', 'domains', 'tools', 'grants'];
export const SHAPE_ROLES_MAX = 6;
/** A model or effort as a runtime names one: no spaces, no path separators beyond a slash, short. */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const EFFORT_RE = /^[A-Za-z0-9-]{1,30}$/;
/** Host names that only mean something on one network (a home router, a tailnet, a company's own), and addresses. */
const PRIVATE_HOST = /(?:^|\.)(?:local|lan|home|internal|intranet|corp|localdomain|localhost|home\.arpa|ts\.net)$|^[0-9.]+$/i;
/** A destination a shared file may name: a public host name (never one that only means something on one network). */
export const publicDomain = (value: unknown): string | undefined => { const d = typeof value === 'string' ? normalDomain(value) : undefined; return d && !PRIVATE_HOST.test(d.replace(/^\*\./, '')) ? d : undefined; };

/** Plain text a shape may carry: no control characters but new lines and tabs where `lines` allows them. */
function text(v: unknown, what: string, max: number, problems: string[], opts: { min?: number; lines?: boolean } = {}): string {
  if (v === undefined && !opts.min) return '';
  if (typeof v !== 'string') { problems.push(`${what} must be text.`); return ''; }
  const t = v.trim();
  if (t.length < (opts.min ?? 0)) problems.push(`${what} is missing.`);
  if (t.length > max) problems.push(`${what} is longer than ${max} characters.`);
  if ((opts.lines ? /(?![\t\n\r])\p{Cc}/u : /\p{Cc}/u).test(t)) problems.push(`${what} holds a control character.`);
  return t;
}
const unknownKeys = (o: Record<string, unknown>, known: readonly string[], what: string, problems: string[]) => { for (const k of Object.keys(o)) if (!known.includes(k)) problems.push(`${what} has a field this Lattice Aspect does not know ("${k.slice(0, 40)}").`); };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** A shared role's permissions, checked: known values only, Trusted refused, public destinations only, no repeats. */
export function loadPermissions(raw: unknown, what: string, problems: string[]): SharedPermissions | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) { problems.push(`${what}: its permissions must be a set of fields.`); return undefined; }
  unknownKeys(raw, PERMISSION_KEYS, `${what}'s permissions`, problems);
  const access = raw.access === 'restricted' || raw.access === 'standard' ? raw.access : undefined;
  if (!access) problems.push(`${what}: its filesystem access must be "restricted" or "standard".`);
  const network = raw.network === 'off' || raw.network === 'ask' || raw.network === 'on' ? raw.network : undefined;
  if (!network) problems.push(`${what}: its network must be "off", "ask" or "on".`);
  const approvals = raw.approvals === 'ask' || raw.approvals === 'scoped' ? raw.approvals : undefined;
  if (raw.approvals === 'trusted') problems.push(`${what}: Trusted cannot come from a shared file. The person importing it chooses Trusted himself, afterwards, under Change permissions.`);
  else if (!approvals) problems.push(`${what}: its approvals must be "ask" or "scoped".`);
  const list = <T extends string>(v: unknown, allowed: readonly T[] | ((x: unknown) => T | undefined), name: string, max: number): T[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > max) { problems.push(`${what}: ${name} must be a list of at most ${max}.`); return undefined; }
    const out: T[] = [];
    for (const x of v) {
      const ok = typeof allowed === 'function' ? allowed(x) : (allowed as readonly unknown[]).includes(x) ? (x as T) : undefined;
      if (!ok) { problems.push(`${what}: ${name} holds "${String(x).slice(0, 60)}", which is not one${typeof allowed === 'function' ? ' (a public host name)' : ` of ${(allowed as readonly string[]).join(', ')}`}.`); continue; }
      if (out.includes(ok)) { problems.push(`${what}: ${name} names "${ok}" twice.`); continue; }
      out.push(ok);
    }
    return out;
  };
  const domains = list(raw.domains, publicDomain, 'its destinations', 20);
  const tools = list(raw.tools, DEV_TOOLS, 'its development tools', DEV_TOOLS.length);
  const grants = list(raw.grants, AGENT_TOOL_GRANTS, 'its tool groups', AGENT_TOOL_GRANTS.length);
  if (domains?.length && network === 'off') problems.push(`${what}: destinations apply only when its network is on or asked for.`);
  if (!access || !network || !approvals) return undefined;
  return { access, network, approvals, ...(domains?.length ? { domains } : {}), ...(tools?.length ? { tools } : {}), ...(grants?.length ? { grants } : {}) };
}

/**
 * A team shape from anything that claims to be one: the built-in starters and a shared file's "team" alike (addition D).
 * Strict: every field known and of its kind, text bounded and free of control characters, at most six roles with handles
 * the teams accept and none twice, a new folder's name one Windows accepts, permissions as loadPermissions reads them.
 * Returns the shape as it will be used (text trimmed), or the reasons it is refused; nothing is guessed.
 */
export function loadTeamShape(raw: unknown): { shape?: TeamShape; problems: string[] } {
  const problems: string[] = [];
  if (!isObject(raw)) return { problems: ['The team must be a set of fields.'] };
  unknownKeys(raw, SHAPE_KEYS, 'The team', problems);
  const name = text(raw.name, 'The team\'s name', 120, problems, { min: 1 });
  const what = text(raw.what, 'What it is for', 300, problems);
  const objective = text(raw.objective, 'Its objective', 1000, problems, { min: 1, lines: true });
  const projectName = text(raw.projectName, 'The project\'s name', 120, problems, { min: 1 });
  const folder = raw.folder === 'new' || raw.folder === 'existing' ? raw.folder : undefined;
  if (!folder) problems.push('"folder" must be "new" or "existing".');
  const folderName = text(raw.folderName, 'The folder\'s name', 80, problems, { min: folder === 'new' ? 1 : 0 });
  if (folderName && (/[\\/]/.test(folderName) || folderNameProblem(folderName))) problems.push(`The folder's name: ${/[\\/]/.test(folderName) ? 'a name, not a path.' : folderNameProblem(folderName)}`);
  const projectKind = raw.projectKind === undefined ? undefined : raw.projectKind === 'code' || raw.projectKind === 'non-code' ? raw.projectKind : (problems.push('"projectKind" must be "code" or "non-code".'), undefined);
  const firstMessage = text(raw.firstMessage, 'The first message', 4000, problems, { lines: true });
  const roles: ShapeRole[] = [];
  if (!Array.isArray(raw.roles) || !raw.roles.length || raw.roles.length > SHAPE_ROLES_MAX) problems.push(`A team has one to ${SHAPE_ROLES_MAX} roles.`);
  for (const [i, r] of (Array.isArray(raw.roles) ? raw.roles.slice(0, SHAPE_ROLES_MAX) : []).entries()) {
    const at = `Role ${i + 1}`;
    if (!isObject(r)) { problems.push(`${at} must be a set of fields.`); continue; }
    unknownKeys(r, ROLE_KEYS, at, problems);
    const key = typeof r.key === 'string' && HANDLE_RE.test(r.key) ? r.key : (problems.push(`${at}: its key must be lower case letters, digits and dashes, starting with a letter.`), '');
    const handle = typeof r.handle === 'string' && HANDLE_RE.test(r.handle) ? r.handle : (problems.push(`${at}: its handle must be lower case letters, digits and dashes, starting with a letter.`), '');
    const title = text(r.title, `${at}'s title`, 60, problems, { min: 1 });
    const kind = r.role === 'edit' || r.role === 'review' || r.role === 'test' ? r.role : (problems.push(`${at}: its role must be "edit", "review" or "test".`), undefined);
    const does = text(r.does, `What ${title || at} does`, 300, problems);
    if (r.looksUp !== undefined && typeof r.looksUp !== 'boolean') problems.push(`${at}: "looksUp" must be true or false.`);
    let prefer: ShapeRole['prefer'];
    if (r.prefer !== undefined) {
      if (!isObject(r.prefer)) problems.push(`${at}: "prefer" must be a set of fields.`);
      else {
        unknownKeys(r.prefer, ['runtime', 'model', 'effort'], `${at}'s preference`, problems);
        const runtime = r.prefer.runtime === undefined ? undefined : (RUNTIME_KEYS as readonly unknown[]).includes(r.prefer.runtime) ? (r.prefer.runtime as RuntimeKey) : (problems.push(`${at}: it prefers a runtime this Lattice Aspect does not know.`), undefined);
        const model = r.prefer.model === undefined ? undefined : typeof r.prefer.model === 'string' && MODEL_RE.test(r.prefer.model) ? r.prefer.model : (problems.push(`${at}: its model is not a model name.`), undefined);
        const effort = r.prefer.effort === undefined ? undefined : typeof r.prefer.effort === 'string' && EFFORT_RE.test(r.prefer.effort) ? r.prefer.effort : (problems.push(`${at}: its reasoning effort is not one.`), undefined);
        if (runtime || model || effort) prefer = { ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      }
    }
    const permissions = loadPermissions(r.permissions, title || at, problems);
    if (handle && RESERVED_HANDLES.includes(handle)) problems.push(`${at}: @${handle} addresses ${handle === 'user' ? 'you' : handle === 'system' || handle === 'agentic-os' ? 'the app' : 'everyone'}, so no teammate can have it.`);
    if (kind === 'test' && prefer?.runtime && !takesTestRole(prefer.runtime)) problems.push(`${title || at} is a Test role, which ${RUNTIME_SHORT[prefer.runtime]} cannot take (it has no command tool Lattice Aspect can give a teammate).`);
    if (key && roles.some((x) => x.key === key)) problems.push(`${at}: the key "${key}" is used twice.`);
    if (handle && roles.some((x) => x.handle === handle)) problems.push(`${at}: @${handle} is used twice.`);
    if (key && handle && title && kind) roles.push({ key, title, handle, role: kind, does, ...(r.looksUp === true ? { looksUp: true } : {}), ...(prefer ? { prefer } : {}), ...(permissions ? { permissions } : {}) });
  }
  if (problems.length || !folder) return { problems };
  return { shape: { name, what, folder, folderName, projectName, ...(projectKind ? { projectKind } : {}), objective, roles, firstMessage }, problems };
}

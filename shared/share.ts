import { ACCESS_LABEL, APPROVALS_LABEL, NETWORK_LABEL, ROLE_LABEL, ROLE_POLICY, effectiveAccess, effectiveApprovals, effectiveNetwork, permissionOptions, roleOf, type AccessMode, type Approvals, type DevTool, type NetworkMode, type WorkRole } from './access.js';
import { OUTSIDE_THE_CONTAINER, TOOL_GRANTS, grantAvailable, type AgentToolGrant } from './tools.js';
import { RUNTIME_SHORT, NARROWEST, folderNameProblem, loadTeamShape, publicDomain, type ShapeRole, type SharedPermissions, type TeamShape } from './starters.js';
import { LINK_GROUPS, layoutPanelIds, sanitizeUserTemplates, type SerializedLayout, type UserTemplatePanel } from './workspaces.js';
import type { Backend, ManagedConfig } from './unified.js';
import { localRuntimeOf } from './local-runtimes.js';

/**
 * Share a setup (upgrade plan, addition D, 2026-11-11): one thing (a team shape, a workspace arrangement or a set of
 * skills) as one file someone else can import. The file is data, never code: nothing in it runs, no path in it is
 * followed, no script it carries is executed, and it is validated strictly before anything is shown (loadShare).
 *
 * The format. One JSON object: `schema` ("agentic-os.share"), `version` (1), `kind` ("team" | "workspace" | "skills"),
 * `name`, an optional `about`, and one body named after its kind:
 * - `team`: a team shape (shared/starters.ts TeamShape), the same object a starter project is, read by the same loader
 *   (loadTeamShape) and made by the same creation code (server/starters/routes.ts createFromShape). Each role may add the
 *   runtime and model its maker used (a suggestion) and the most it may do (a ceiling, never widened on import).
 * - `workspace`: an arrangement as a saved starting point holds it (shared/workspaces.ts UserTemplate): panel types, how
 *   each follows a project, and where they sit. No parameters (a panel's session, file, folder, URL, team, note or draft),
 *   no titles, no panel windows (their place names a monitor).
 * - `skills`: skills as their files' text (SKILL.md first), each file a relative path and its text.
 *
 * What never goes in, whatever the kind: conversation content, notes, vault paths, project folders or any path under a
 * user's profile, account names, keys, tokens or credentials, gateway clients, machine names, usage figures. The export
 * is built from named fields only (server/share/export.ts), and every text it carries is checked against this PC's own
 * values and the kinds of personal and secret value before the file is offered (server/share/personal.ts).
 */
export const SHARE_SCHEMA = 'agentic-os.share' as const;
export const SHARE_VERSION = 1;
export const SHARE_KINDS = ['team', 'workspace', 'skills'] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];
export const SHARE_KIND_LABEL: Record<ShareKind, string> = { team: 'a team', workspace: 'a workspace', skills: 'a set of skills' };
export const SHARE_LIMITS = {
  /** The whole file, as read. */
  bytes: 2 * 1024 * 1024,
  skills: 20,
  /** Files in one skill. */
  skillFiles: 60,
  /** One skill's files together. */
  skillBytes: 512 * 1024,
  /** One file of a skill. */
  fileBytes: 256 * 1024,
  /** Folders deep inside a skill. */
  depth: 6,
} as const;

export interface SharedArrangement {
  name: string;
  icon?: string;
  panels: UserTemplatePanel[];
  layout: SerializedLayout | null;
  portraitLayout?: SerializedLayout;
}
export interface SharedSkillFile { path: string; text: string }
export interface SharedSkill { name: string; description?: string; files: SharedSkillFile[] }

interface ShareHead { schema: typeof SHARE_SCHEMA; version: number; name: string; about?: string }
export type TeamShare = ShareHead & { kind: 'team'; team: TeamShape };
export type WorkspaceShare = ShareHead & { kind: 'workspace'; workspace: SharedArrangement };
export type SkillsShare = ShareHead & { kind: 'skills'; skills: SharedSkill[] };
export type ShareFile = TeamShare | WorkspaceShare | SkillsShare;

const HEAD_KEYS = ['schema', 'version', 'kind', 'name', 'about'];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const CONTROL = /\p{Cc}/u;

/** A skill's name in a shared file: a plain folder name with no spaces, and one Windows takes (see sharedSkillNameProblem). */
export const SHARED_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Why a skill's name is refused: not a plain folder name, a name Windows keeps for a device, or one ending in a dot (the
 * folder would be another than the one Explorer shows). */
export function sharedSkillNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !SHARED_SKILL_NAME_RE.test(name)) return 'its name must be letters, digits, dots, dashes and underscores, up to 64';
  return folderNameProblem(name);
}
const SEGMENT_RE = /^[A-Za-z0-9._ -]{1,100}$/;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
/** Why a path inside a shared skill is refused (undefined: it is a plain relative path inside the skill). */
export function skillPathProblem(p: unknown): string | undefined {
  if (typeof p !== 'string' || !p) return 'a file has no path';
  if (p.includes('\\') || p.startsWith('/') || p.includes(':')) return `"${p.slice(0, 80)}" is not a plain relative path (use / between folders; no drive, no leading /)`;
  const parts = p.split('/');
  if (parts.length > SHARE_LIMITS.depth + 1) return `"${p.slice(0, 80)}" is more than ${SHARE_LIMITS.depth} folders deep`;
  for (const s of parts) {
    if (s === '.' || s === '..' || !s) return `"${p.slice(0, 80)}" has an empty, "." or ".." part`;
    if (!SEGMENT_RE.test(s) || /[. ]$/.test(s) || DEVICE.test(s) || s.toLowerCase() === '.git') return `"${p.slice(0, 80)}" has a part Windows or git would not take ("${s.slice(0, 40)}")`;
  }
  return skillFileRefusal(p);
}

/**
 * Files a shared skill never carries, whatever they hold, and why (undefined: none of them). Export leaves them out and
 * says so; import refuses a file that carries one.
 * - Where secrets are kept: `.env` files, `.npmrc`, `.netrc`, `.pypirc`, keys and certificates (`*.pem`, `*.key`, `id_*`),
 *   `credentials*`.
 * - Instructions or settings for AI tools (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mcp.json`, anything under `.claude/`,
 *   `.codex/`, `.cursor/` or `.gemini/`): the data folder can sit inside a folder an AI tool works in, and the tool would
 *   take them as its own.
 * - Windows shell files that act when a folder is opened or a file is clicked (`.url`, `.lnk`, `.scf`, `.library-ms`,
 *   `.searchConnector-ms`, `desktop.ini`, `.hta`, `.reg`, `.wsf`, `.jse`, `.vbe`).
 */
export function skillFileRefusal(p: string): string | undefined {
  const parts = p.toLowerCase().split('/'), base = parts.at(-1) ?? '';
  if (/^\.env(?:\..*)?$/.test(base) || ['.npmrc', '.netrc', '.pypirc'].includes(base) || /\.(?:pem|key)$/.test(base) || /^id_/.test(base) || /^credentials/.test(base)) return `"${p.slice(0, 80)}" is where secrets are kept, so it is never shared`;
  if (['claude.md', 'agents.md', 'gemini.md', '.mcp.json'].includes(base) || parts.slice(0, -1).some((d) => ['.claude', '.codex', '.cursor', '.gemini'].includes(d))) return `"${p.slice(0, 80)}" is instructions or settings for an AI tool, which a tool working near the app's data folder would take as its own, so it is never shared`;
  if (/\.(?:url|lnk|scf|library-ms|searchconnector-ms|hta|reg|wsf|jse|vbe)$/.test(base) || base === 'desktop.ini') return `"${p.slice(0, 80)}" is a Windows shell file that can act when its folder is opened, so it is never shared`;
  return undefined;
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|vbs|py|js|mjs|cjs|ts|rb|pl|php|lua)$/i;
/** Whether a skill's file is a script: by its name, or a first line that names an interpreter. */
export const scriptLike = (file: SharedSkillFile): boolean => SCRIPT_EXT.test(file.path) || file.text.startsWith('#!');

/** The layout without panel windows (their place names a monitor of one PC); their panels come back as tabs. */
function withoutPopouts(layout: SerializedLayout | null | undefined): SerializedLayout | null {
  if (!layout) return null;
  const out: SerializedLayout = { ...layout };
  delete out.popoutGroups;
  const shown = new Set([...layoutPanelIds(out), ...(out.floatingGroups ?? []).flatMap((f) => (f.data ? f.data.views : f.grid ? layoutPanelIds({ grid: f.grid, panels: {} }) : []))]);
  out.panels = Object.fromEntries(Object.entries(out.panels).filter(([id]) => shown.has(id)));
  if (out.activeGroup) delete out.activeGroup;
  return out;
}

/** An arrangement for a shared file: the starting point's rules, no panel windows, no title or parameter anywhere. */
export function sharedArrangement(raw: { name: string; icon?: string; panels: unknown; layout: unknown; portraitLayout?: unknown }): { arrangement?: SharedArrangement; dropped: number } {
  const given = Array.isArray(raw.panels) ? raw.panels.length : 0;
  const kept = sanitizeUserTemplates([{ id: 'shared', name: raw.name, ...(raw.icon ? { icon: raw.icon } : {}), panels: raw.panels, layout: raw.layout, portraitLayout: raw.portraitLayout, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }])[0];
  if (!kept) return { dropped: given };
  const portrait = withoutPopouts(kept.portraitLayout);
  return { arrangement: { name: kept.name, ...(kept.icon ? { icon: kept.icon } : {}), panels: kept.panels, layout: withoutPopouts(kept.layout), ...(portrait ? { portraitLayout: portrait } : {}) }, dropped: given - kept.panels.length };
}

/**
 * A shared file from what was read, checked strictly: its size, that it says it is one, a version this build reads (a
 * newer one refused with a plain reason), a kind it knows, every field known and of its kind, and the body by its own
 * rules. Returns the file as it will be used, or the reasons it is refused, in plain words. Nothing in it is run.
 */
export function loadShare(raw: unknown, bytes = 0): { file?: ShareFile; problems: string[]; newer?: number } {
  if (bytes > SHARE_LIMITS.bytes) return { problems: [`The file is larger than ${SHARE_LIMITS.bytes / 1024 / 1024} MB, so it is not read.`] };
  if (!isObject(raw) || raw.schema !== SHARE_SCHEMA) return { problems: ['This is not a shared Lattice Aspect setup.'] };
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return { problems: ['The file does not say which version of the format it is.'] };
  if (raw.version > SHARE_VERSION) return { problems: [`It was made by a newer Lattice Aspect (format version ${raw.version}); this one reads version ${SHARE_VERSION}. Update Lattice Aspect to import it. Nothing was made.`], newer: raw.version };
  const problems: string[] = [];
  const kind = (SHARE_KINDS as readonly unknown[]).includes(raw.kind) ? (raw.kind as ShareKind) : undefined;
  if (!kind) return { problems: [`It holds a kind of setup this Lattice Aspect does not know ("${String(raw.kind).slice(0, 40)}").`] };
  for (const k of Object.keys(raw)) if (!HEAD_KEYS.includes(k) && k !== kind) problems.push(`The file has a field this Lattice Aspect does not know ("${k.slice(0, 40)}").`);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 120 || CONTROL.test(name)) problems.push('Its name must be one line of 1 to 120 characters.');
  const about = raw.about === undefined ? undefined : typeof raw.about === 'string' && raw.about.length <= 500 && !/(?!\n)\p{Cc}/u.test(raw.about) ? raw.about.trim() : (problems.push('"about" must be text of up to 500 characters.'), undefined);
  const head: ShareHead = { schema: SHARE_SCHEMA, version: SHARE_VERSION, name, ...(about ? { about } : {}) };
  if (kind === 'team') {
    const loaded = loadTeamShape(raw.team);
    problems.push(...loaded.problems);
    return problems.length || !loaded.shape ? { problems } : { file: { ...head, kind, team: loaded.shape }, problems };
  }
  if (kind === 'workspace') {
    const w = raw.workspace;
    if (!isObject(w)) return { problems: [...problems, 'The workspace must be a set of fields.'] };
    for (const k of Object.keys(w)) if (!['name', 'icon', 'panels', 'layout', 'portraitLayout'].includes(k)) problems.push(`The workspace has a field this Lattice Aspect does not know ("${k.slice(0, 40)}").`);
    const wsName = typeof w.name === 'string' ? w.name.trim() : '';
    if (!wsName || wsName.length > 80 || CONTROL.test(wsName)) problems.push('The workspace\'s name must be one line of 1 to 80 characters.');
    if (!Array.isArray(w.panels) || !w.panels.length) problems.push('The workspace has no panels.');
    for (const p of Array.isArray(w.panels) ? w.panels : []) {
      if (!isObject(p)) continue;
      for (const k of Object.keys(p)) if (!['key', 'type', 'context', 'group', 'view'].includes(k)) problems.push(`A panel has a field this Lattice Aspect does not know ("${k.slice(0, 40)}"): a shared workspace holds panel types and places only.`);
      if (p.group !== undefined && !(LINK_GROUPS as readonly unknown[]).includes(p.group)) problems.push('A panel names a link group this Lattice Aspect does not know.');
    }
    if (problems.length) return { problems };
    const { arrangement, dropped } = sharedArrangement({ name: wsName, icon: typeof w.icon === 'string' ? w.icon : undefined, panels: w.panels, layout: w.layout, portraitLayout: w.portraitLayout });
    if (!arrangement || dropped) return { problems: [`${dropped || 'Its'} panel${dropped === 1 ? ' was' : 's were'} not understood (each needs a key and a panel type, and no key twice).`] };
    if (w.layout != null && !arrangement.layout) return { problems: ['Its layout was not understood.'] };
    return { file: { ...head, kind, workspace: arrangement }, problems };
  }
  // skills
  const list = raw.skills;
  if (!Array.isArray(list) || !list.length || list.length > SHARE_LIMITS.skills) return { problems: [...problems, `A set of skills holds one to ${SHARE_LIMITS.skills} skills.`] };
  const skills: SharedSkill[] = [];
  for (const [i, s] of list.entries()) {
    const at = `Skill ${i + 1}`;
    if (!isObject(s)) { problems.push(`${at} must be a set of fields.`); continue; }
    for (const k of Object.keys(s)) if (!['name', 'description', 'files'].includes(k)) problems.push(`${at} has a field this Lattice Aspect does not know ("${k.slice(0, 40)}").`);
    const badName = sharedSkillNameProblem(s.name);
    const sname = !badName ? (s.name as string) : (problems.push(`${at}: ${badName.replace(/.$/, '')}.`), '');
    if (sname && skills.some((x) => x.name.toLowerCase() === sname.toLowerCase())) problems.push(`${at}: "${sname}" is in the file twice.`);
    const description = s.description === undefined ? undefined : typeof s.description === 'string' && s.description.length <= 300 && !CONTROL.test(s.description) ? s.description.trim() : (problems.push(`${at}: its description must be one line of up to 300 characters.`), undefined);
    const files: SharedSkillFile[] = [];
    let total = 0;
    if (!Array.isArray(s.files) || !s.files.length || s.files.length > SHARE_LIMITS.skillFiles) problems.push(`${sname || at}: a skill holds one to ${SHARE_LIMITS.skillFiles} files.`);
    for (const f of Array.isArray(s.files) ? s.files.slice(0, SHARE_LIMITS.skillFiles) : []) {
      if (!isObject(f) || Object.keys(f).some((k) => k !== 'path' && k !== 'text')) { problems.push(`${sname || at}: each file is a path and its text, nothing else.`); continue; }
      const bad = skillPathProblem(f.path);
      if (bad) { problems.push(`${sname || at}: ${bad}.`); continue; }
      if (typeof f.text !== 'string' || f.text.includes('\u0000')) { problems.push(`${sname || at}: ${String(f.path)} is not text.`); continue; }
      if (f.text.length > SHARE_LIMITS.fileBytes) { problems.push(`${sname || at}: ${String(f.path)} is larger than ${SHARE_LIMITS.fileBytes / 1024} KB.`); continue; }
      if (files.some((x) => x.path.toLowerCase() === String(f.path).toLowerCase())) { problems.push(`${sname || at}: ${String(f.path)} is in the file twice.`); continue; }
      total += f.text.length;
      files.push({ path: f.path as string, text: f.text });
    }
    if (total > SHARE_LIMITS.skillBytes) problems.push(`${sname || at}: its files together are larger than ${SHARE_LIMITS.skillBytes / 1024} KB.`);
    if (files.length && !files.some((f) => f.path === 'SKILL.md')) problems.push(`${sname || at}: it has no SKILL.md at its top, so it is not a skill.`);
    if (sname) skills.push({ name: sname, ...(description ? { description } : {}), files });
  }
  return problems.length ? { problems } : { file: { ...head, kind, skills }, problems };
}

// ---------------------------------------------------------------- the permissions ceiling (shared roles)

const NETWORK_RANK: Record<NetworkMode, number> = { off: 0, ask: 1, on: 2 };
const APPROVAL_RANK: Record<Approvals, number> = { ask: 0, scoped: 1, trusted: 2 };
const ACCESS_RANK: Record<AccessMode, number> = { restricted: 0, standard: 1 };

/** The narrowest approval a runtime offers in a filesystem mode, Trusted never counted. */
export function narrowestApproval(provider: Backend, access: AccessMode): Approvals | undefined {
  return permissionOptions(provider, access).approvals.find((c) => c.available && c.value !== 'trusted')?.value;
}

/** The fields of a permissions draft this needs (client/src/teams/permissions.tsx PermissionDraft has them all). */
export interface DraftFields { role: WorkRole; access: AccessMode; network: NetworkMode; domains: string[]; locations: Array<{ path: string; write: boolean }>; approvals: Approvals; tools?: DevTool[]; mcp: string[]; grants: AgentToolGrant[] }

/**
 * Why a configuration for a shared role is wider than the file allows, in plain words; empty when it is not. The ceiling
 * is the file's, in the editor's own terms and in no runtime's, compared with what this runtime will actually do:
 * - the working role is the role's own;
 * - filesystem access no wider (a runtime that always reads beyond its folder, such as Grok and Cursor, whose sandbox is not
 *   enforced on Windows, cannot take a role shared as Project Restricted);
 * - network no wider, and no more destinations than it was limited to (where the runtime cannot limit them, its network
 *   must be off: Ask when needed or On would reach any destination);
 * - approvals no wider, Trusted never; where the runtime offers nothing as narrow as Ask (Codex, Gemini in Project
 *   Restricted, Cursor), its narrowest setting is accepted, and the card says so (approvalNote);
 * - development tools and tool groups only those the file names; no MCP server and no folder beyond its own (a file
 *   names neither).
 */
export function withinShared(provider: Backend, config: Partial<ManagedConfig> & Pick<ManagedConfig, 'policy'>, role: Pick<ShapeRole, 'role' | 'permissions'>): string[] {
  const p = role.permissions ?? NARROWEST, out: string[] = [];
  const work = roleOf({ role: config.role, policy: config.policy });
  if (work !== role.role) out.push(`its working role is ${ROLE_LABEL[work]}, and this file's role is ${ROLE_LABEL[role.role]}`);
  const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime });
  // Local · Strata's Standard Local (its command tool) never comes from a shared file (2026-11-11), as Trusted does not
  if (provider === 'local' && localRuntimeOf(config) === 'strata' && access === 'standard') out.push(STRATA_NOT_SHARED);
  else if (ACCESS_RANK[access] > ACCESS_RANK[p.access]) out.push(`it would run in ${ACCESS_LABEL[access]} (${provider === 'grok' || provider === 'cursor' ? `${RUNTIME_SHORT[provider]}'s sandbox is not enforced on Windows, so it always reads beyond its folder` : provider === 'local' ? 'Local · Hermes runs as you' : 'it reads beyond its folder'}), and this file allows ${ACCESS_LABEL[p.access]} only`);
  const net = effectiveNetwork(config);
  if (NETWORK_RANK[net] > NETWORK_RANK[p.network]) out.push(`its network would be ${NETWORK_LABEL[net]}, and this file allows ${NETWORK_LABEL[p.network]}`);
  else if (net !== 'off' && p.domains?.length && (!config.domains?.length || config.domains.some((d) => !p.domains!.includes(d)))) out.push(config.domains?.length ? 'it would reach destinations this file does not name' : `it would reach any destination, and this file limits it to ${p.domains.join(', ')}`);
  const appr = effectiveApprovals(provider, config);
  if (appr === 'trusted') out.push('Trusted never comes from a shared file: choose it yourself after the import, under Change permissions');
  else if (APPROVAL_RANK[appr] > APPROVAL_RANK[p.approvals] && appr !== narrowestApproval(provider, access)) out.push(`its approvals would be ${APPROVALS_LABEL[appr]}, and this file allows ${APPROVALS_LABEL[p.approvals]}`);
  if (access === 'restricted' && provider === 'codex') for (const t of config.tools ?? []) if (!(p.tools ?? []).includes(t)) out.push(`it would add ${t === 'node' ? 'the Node.js toolchain' : 'Git inspection'}, which this file does not name`);
  for (const g of config.grants ?? []) if (!(p.grants ?? []).includes(g)) out.push(`it would add ${TOOL_GRANTS[g].label}, which this file does not name`);
  if (config.mcp?.length || config.mcpRead?.length) out.push('a shared file names no MCP server (they are your own configuration): add them after the import');
  if (config.locations?.length) out.push('a shared file names no folder beyond the project\'s: approve more after the import');
  return out;
}

/**
 * A new teammate's draft for a shared role on one runtime: New team's own draft (the person's starting point, settled as
 * the permissions editor settles it onto what the runtime offers), narrowed by the file, the narrower of each:
 * - filesystem: the narrower mode, where the runtime has a choice;
 * - network and approvals: the highest the runtime offers at or below both (destinations kept only where the runtime
 *   enforces them; where it cannot and the file names some, the network goes down to Off); Trusted never;
 * - tool groups: only those both the draft and the file have. New team ticks none, so a file's tool groups are never
 *   ticked for the person: the card lists them as allowed, for him to tick himself (allowedGrants);
 * - no MCP server and no folder.
 * Where nothing the runtime offers is narrow enough, the nearest is chosen and withinShared says why it cannot be made.
 */
export function fitShared<D extends DraftFields>(provider: Backend, draft: D, role: Pick<ShapeRole, 'role' | 'permissions'>): D {
  const p = role.permissions ?? NARROWEST;
  // Local · Strata has both modes since 2026-11-11 (its command tool in Standard Local), said in its draft; Hermes has one
  const strata = provider === 'local' && (draft.access === 'restricted' || (draft as { localRuntime?: string }).localRuntime === 'strata');
  const sub = provider === 'local' ? (strata ? 'strata' as const : 'hermes' as const) : undefined;
  // the draft as the editor settles it: a network or approval the runtime does not offer in its mode moves as the editor moves it
  const start = permissionOptions(provider, draft.access, undefined, sub);
  const startNet = start.network.find((c) => c.value === draft.network)?.available === false ? (start.network.find((c) => c.available && c.value !== 'off') ?? start.network.find((c) => c.available))?.value ?? draft.network : draft.network;
  const startAppr = start.approvals.find((c) => c.value === draft.approvals)?.available === false ? start.approvals.find((c) => c.available)?.value ?? draft.approvals : draft.approvals;
  const capNet = Math.min(NETWORK_RANK[startNet], NETWORK_RANK[p.network]), capAppr = Math.min(APPROVAL_RANK[startAppr], APPROVAL_RANK[p.approvals]);
  const narrower: AccessMode = ACCESS_RANK[draft.access] <= ACCESS_RANK[p.access] ? draft.access : p.access;
  // Local · Strata never arrives in Standard Local (its command tool) from a shared file, whatever the file and the person's
  // starting point allow (2026-11-11, the coordinator's choice under the owner's rule that imports start narrower)
  const modes: AccessMode[] = strata ? ['restricted'] : provider === 'claude' || provider === 'antigravity' || provider === 'codex' ? (narrower === 'standard' ? ['standard', 'restricted'] : ['restricted']) : [draft.access];
  const domains0 = p.domains?.length ? (draft.domains.length ? draft.domains.filter((d) => p.domains!.includes(d)) : [...p.domains]) : [...draft.domains];
  let best: D | undefined;
  for (const access of modes) {
    const options = permissionOptions(provider, access, undefined, sub);
    const limited = !!p.domains?.length;
    const nets = options.network.filter((c) => c.available && NETWORK_RANK[c.value] <= capNet && (c.value === 'off' || !limited || (options.domains.available && domains0.length > 0)));
    const network = nets.sort((a, b) => NETWORK_RANK[b.value] - NETWORK_RANK[a.value])[0]?.value ?? options.network.find((c) => c.available)?.value ?? draft.network;
    const apprs = options.approvals.filter((c) => c.available && c.value !== 'trusted' && APPROVAL_RANK[c.value] <= capAppr);
    const approvals = apprs.sort((a, b) => APPROVAL_RANK[b.value] - APPROVAL_RANK[a.value])[0]?.value ?? narrowestApproval(provider, access) ?? draft.approvals;
    const grants = draft.grants.filter((g) => (p.grants ?? []).includes(g) && grantAvailable(provider, g).available && !(access === 'restricted' && OUTSIDE_THE_CONTAINER.includes(g)));
    const tools = provider === 'codex' && access === 'restricted' ? (draft.tools ? draft.tools.filter((t) => (p.tools ?? []).includes(t)) : [...(p.tools ?? [])]) : draft.tools;
    const next = { ...draft, role: role.role, access, network, approvals, domains: network !== 'off' && options.domains.available ? domains0 : [], tools, mcp: [], ...('mcpRead' in draft ? { mcpRead: [] } : {}), locations: [], grants, ...(strata ? { localRuntime: access === 'standard' ? 'strata' : undefined } : {}) } as D;
    const fits = nets.length > 0;
    if (!best || fits) best = next;
    if (fits) break;
  }
  return best!;
}

/** Why a Local · Strata teammate is not in Standard Local from a shared file (withinShared), in its card's words. */
export const STRATA_NOT_SHARED = 'Local · Strata\'s Standard Local, where it runs commands as you, never comes from a shared file: turn it on yourself after the import, in this agent\'s permissions';
/** Said on a Local · Strata teammate's card from a shared file (2026-11-11): it arrives in Project Restricted, without its
 * command tool, and the person can turn that on in its permissions. Undefined for any other teammate. */
export function strataSharedNote(provider: Backend, draft: Pick<DraftFields, 'role' | 'access'> & { localRuntime?: string }): string | undefined {
  if (provider !== 'local' || draft.localRuntime === 'hermes' || (draft.access === 'standard' && draft.localRuntime !== 'strata')) return undefined;
  return `Local · Strata arrives from a shared file in Project Restricted, without its command tool, whatever the file allows. To let it run commands, choose Standard Local in this agent's permissions after the import${ROLE_POLICY[draft.role] === 'workspace' ? '' : ' and give it a role that writes'}.`;
}

/** A shared role's tool groups that its teammate does not have ticked: allowed by the file, for the person to tick himself. */
export function allowedGrants(provider: Backend, access: AccessMode, role: Pick<ShapeRole, 'role' | 'permissions'>, ticked: readonly AgentToolGrant[]): AgentToolGrant[] {
  return (role.permissions?.grants ?? []).filter((g) => !ticked.includes(g) && grantAvailable(provider, g).available && !(access === 'restricted' && OUTSIDE_THE_CONTAINER.includes(g)) && (g !== 'notebooks' || role.role !== 'review'));
}
/** Said on the card for those groups: what they are, the ones that act as the person marked, and that ticking is his. */
export function allowedGrantsNote(groups: readonly AgentToolGrant[]): string | undefined {
  if (!groups.length) return undefined;
  return `This file allows ${groups.map((g) => `${TOOL_GRANTS[g].label}${TOOL_GRANTS[g].powerful ? ' (acts as you)' : ''}`).join(', ')}. ${groups.length === 1 ? 'It is' : 'They are'} off: tick ${groups.length === 1 ? 'it' : 'them'} under Change permissions if you want ${groups.length === 1 ? 'it' : 'them'}.`;
}
/** Said on the card when the network is Off because the file limits it to destinations this runtime cannot enforce. */
export function networkNote(provider: Backend, access: AccessMode, role: Pick<ShapeRole, 'permissions'>, network: NetworkMode, label: string): string | undefined {
  const p = role.permissions ?? NARROWEST;
  if (network !== 'off' || p.network === 'off' || !p.domains?.length || permissionOptions(provider, access).domains.available) return undefined;
  return `Its network is Off: this file limits it to ${p.domains.join(', ')}, and ${label} cannot limit destinations, so Ask when needed or On would reach any destination.`;
}

/** Said on a teammate's card when its runtime has no setting as narrow as the file's approvals (undefined: it has). */
export function approvalNote(provider: Backend, access: AccessMode, role: Pick<ShapeRole, 'permissions'>, label: string): string | undefined {
  const p = role.permissions ?? NARROWEST;
  const narrowest = narrowestApproval(provider, access);
  if (!narrowest || APPROVAL_RANK[narrowest] <= APPROVAL_RANK[p.approvals]) return undefined;
  return `This file's role asks before acting. ${label} has no Ask every time here, so it uses ${APPROVALS_LABEL[narrowest]}, its narrowest: ${permissionOptions(provider, access).approvals.find((c) => c.value === narrowest)?.note ?? ''}`.trim();
}

/** What a live agent's configuration shares, in the file's terms, and what it leaves out or narrows (export side). */
export function sharedPermissionsOf(provider: Backend, config: ManagedConfig): { permissions: SharedPermissions; left: string[] } {
  const left: string[] = [];
  const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime });
  let network = effectiveNetwork(config);
  const given = config.domains ?? [];
  const domains = network === 'off' ? [] : given.map(publicDomain).filter((d): d is string => !!d);
  if (given.length && domains.length < given.length) left.push(`${given.length - domains.length} destination${given.length - domains.length === 1 ? '' : 's'} that only mean${given.length - domains.length === 1 ? 's' : ''} something on your own network`);
  if (given.length && !domains.length && network !== 'off') { network = 'off'; left.push('its network, shared as Off because none of its destinations could be shared (On without them would reach any destination)'); }
  const raw = effectiveApprovals(provider, config);
  if (raw === 'trusted') left.push('Trusted, shared as Within scope (the person importing chooses Trusted himself)');
  const approvals: 'ask' | 'scoped' = raw === 'ask' ? 'ask' : 'scoped';
  if (config.locations?.length) left.push(`${config.locations.length} approved folder${config.locations.length === 1 ? '' : 's'} on your PC`);
  if (config.mcp?.length) left.push(`${config.mcp.length} MCP server${config.mcp.length === 1 ? '' : 's'} (your own configuration)`);
  const tools = provider === 'codex' && access === 'restricted' ? (config.tools ?? []) : [];
  return { permissions: { access, network, approvals, ...(domains.length ? { domains } : {}), ...(tools.length ? { tools: [...tools] } : {}), ...(config.grants?.length ? { grants: [...config.grants].sort() } : {}) }, left };
}

/** A shared role's ceiling in the words the agent cards use: role, filesystem, network, approvals, tools. */
export function permissionWords(role: Pick<ShapeRole, 'role' | 'permissions'>): string {
  const p = role.permissions ?? NARROWEST;
  const net = p.network === 'off' ? 'no network' : p.network === 'ask' ? 'network on request' : 'network on';
  const grants = p.grants?.length ? `, ${p.grants.map((g) => TOOL_GRANTS[g].label).join(', ')}` : '';
  // a tool with no Ask setting uses its narrowest (approvalNote): the words say so rather than promise Ask every time
  const appr = p.approvals === 'ask' ? 'asks before acting where the tool can, otherwise the tool\'s narrowest' : APPROVALS_LABEL[p.approvals];
  return `${ROLE_LABEL[role.role]} · ${ACCESS_LABEL[p.access]} (${p.access === 'restricted' ? 'reads its folder' : 'reads beyond its folder'}) · ${net}${p.domains?.length ? ` (${p.domains.join(', ')})` : ''} · ${appr}${grants ? `${grants} (allowed, off until you tick them)` : ''}`;
}

/**
 * Every text a file carries that someone wrote, word for word, with what it is (addition D): what the Export dialog shows
 * before Save and the Import check shows before anything is made. Nothing else in a file is free text: the rest are the
 * format's own words (kinds, modes, runtimes, panel types). A test walks every file and finds each text here.
 */
export interface ShownText { label: string; text: string; long?: boolean; mono?: boolean }
export function shareShown(file: ShareFile): ShownText[] {
  const out: ShownText[] = [{ label: 'Name of the file\'s setup', text: file.name }];
  if (file.about) out.push({ label: 'About', text: file.about, long: true });
  if (file.kind === 'team') {
    const t = file.team;
    out.push({ label: 'Team', text: t.name }, ...(t.what ? [{ label: 'What it is for', text: t.what }] : []), { label: 'Objective (every agent reads it)', text: t.objective, long: true }, { label: 'Project name', text: t.projectName });
    if (t.folderName) out.push({ label: 'Folder name', text: t.folderName, mono: true });
    if (t.firstMessage) out.push({ label: 'First message (waits in the team conversation)', text: t.firstMessage, long: true });
    for (const r of t.roles) {
      out.push({ label: `Role @${r.handle}`, text: r.title });
      if (r.does) out.push({ label: `What @${r.handle} does`, text: r.does });
      if (r.prefer?.model || r.prefer?.effort) out.push({ label: `Model @${r.handle} ran on`, text: [r.prefer.model, r.prefer.effort].filter(Boolean).join(' · '), mono: true });
    }
    return out;
  }
  if (file.kind === 'workspace') {
    out.push({ label: 'Workspace', text: file.workspace.name }, { label: 'Panels', text: file.workspace.panels.map((p) => `${p.type}${p.view ? ` (${p.view})` : ''}`).join(', '), mono: true });
    return out;
  }
  for (const s of file.skills) {
    out.push({ label: 'Skill', text: s.name, mono: true });
    if (s.description) out.push({ label: `What ${s.name} is`, text: s.description });
    for (const f of s.files) out.push({ label: `${s.name}/${f.path}`, text: f.text, long: true, mono: true });
  }
  return out;
}

/** Paths found in a skill's text (a drive, a share, a home folder), each with its file and line: shown before Save. */
export function pathsIn(skill: SharedSkill, max = 60): string[] {
  const found: string[] = [];
  const re = /(?:\b[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]{1,63}\\|~[\\/]|%[A-Za-z_]{1,40}%[\\/]|(?<![\w.])\/(?:home|Users|root)\/)[^\s"'`<>|*?]{0,200}/g;
  for (const f of skill.files) {
    const lines = f.text.split(/\r?\n/);
    for (let i = 0; i < lines.length && found.length < max; i++) for (const m of lines[i]!.matchAll(re)) if (found.length < max) found.push(`${skill.name}/${f.path}:${i + 1}: ${m[0]}`);
  }
  return found;
}

/** What importing a file will make, in plain words, before anything is made. */
export function shareSays(file: ShareFile): string[] {
  if (file.kind === 'team') {
    const t = file.team;
    return [
      `${t.folder === 'existing' ? 'Uses a folder of yours that already holds the work, as a project' : 'Makes a project in a folder you choose (a new or empty folder gets a README)'}, and a team of ${t.roles.length} new agent${t.roles.length === 1 ? '' : 's'}: ${t.roles.map((r) => `${r.title} (@${r.handle})`).join(', ')}.`,
      'Each agent runs on an AI tool of yours: the one the file suggests when this PC has it, otherwise one you choose. Each starts with your usual settings for new agents, limited to what the file allows. It never gets more, never Trusted, and no tool group is ticked.',
      'Every agent reads the team\'s objective. It’s the file’s text, shown below word for word. You can change it before Create. Until you do, the agents are told it came from a shared file, not from you.',
      t.firstMessage ? 'A first message, shown below, waits in the team conversation for you to send. You can change it before Create. Nothing is sent and no agent starts.' : 'Nothing is sent and no agent starts.',
    ];
  }
  if (file.kind === 'workspace') return [`Adds a workspace, “${file.workspace.name}”, with ${file.workspace.panels.length} panel${file.workspace.panels.length === 1 ? '' : 's'} in their places. It shows no conversation, file or page until you open one. Nothing is sent or started, and no access is given.`];
  const scripts = file.skills.filter((s) => s.files.some(scriptLike));
  return [
    `Adds ${file.skills.length} skill${file.skills.length === 1 ? '' : 's'} to Connections as available and off: ${file.skills.map((s) => s.name).join(', ')}. None goes into any AI tool's skill folder. You turn one on (install it for a tool) yourself in Connections, after it says what the skill can do.`,
    scripts.length ? `${scripts.length === 1 ? 'One skill carries' : `${scripts.length} skills carry`} a script: ${scripts.map((s) => `${s.name} (${s.files.filter(scriptLike).map((f) => f.path).join(', ')})`).join('; ')}. Nothing in it is run on import.` : 'No skill carries a script.',
  ];
}

/** The file name a share is saved as: its kind and a plain form of its name. */
export function shareFileName(file: Pick<ShareFile, 'kind' | 'name'>): string {
  const slug = file.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'setup';
  return `${slug}.${file.kind}.agentic-os.json`;
}

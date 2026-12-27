import { z } from 'zod/v3';
import { foldName, vaultSegments, type EssentialsPart, type VaultLayout as AreaLayout } from './vault-areas.js';
import { setupVaultSchema, type SetupVaultResult } from './setup.js';

/**
 * Vault settings (upgrade plan 2.6, 2026-11-10): a vault, not the first owner's vault. The app will be shared, and a
 * newcomer's notes are not laid out like the owner's. The owner points the app at an existing folder of notes (an
 * Obsidian vault or any plain folder of markdown; Obsidian is optional) or lets it make a starter one, and says where
 * things are in it. Two layouts, both settings in data/config.json:
 *
 * - The reading layout, "vault": { "layout": { ... } } (server/vault/layout.ts): the folders of projects, decisions and
 *   the timeline, and the essential notes a new agent is given first.
 * - The areas, "vaultLayout" (shared/vault-areas.ts, docs/TRUST-MODEL.md section 4): which folders and notes every agent
 *   may read as essentials, personal or shared, and which folders hold a project's notes. They decide what an agent
 *   reads by default, so the page shows their effect before anything is saved.
 *
 * The vault service and the trust model are made once per start, so whatever is saved here is read from the next start;
 * every answer says so. Nothing is renamed, moved or created in an existing vault. The guess below is offered, never
 * applied by itself.
 */

/** The reading layout as both sides carry it (the same shape as server/vault/layout.ts's VaultLayout). */
export interface ReadingLayout {
  projects: string | null;
  decisions: string | null;
  timeline: string | null;
  essentials: string[];
}

export interface VaultSetupLayouts {
  /** Where projects, decisions, the timeline and the essential notes are ("vault.layout"). */
  reading: ReadingLayout;
  /** Which folders are essentials and which hold project notes ("vaultLayout"). */
  areas: AreaLayout;
}

export interface VaultSetupStatus {
  vault: {
    /** The vault this start reads, or null. */
    path: string | null;
    available: boolean;
    /** A vault folder saved in data/config.json that this start does not read yet: it is read from the next start. */
    saved?: string;
    /** Whether the saved folder is there now. */
    savedExists?: boolean;
    /** Set when something named before the saved setting chooses the vault (AGENTIC_OS_VAULT, or --vault): while it is set, a saved folder is not read. */
    overriddenBy?: 'environment' | 'caller';
  };
  /** What this start reads, with what was wrong in each layout when it was read. */
  inForce: VaultSetupLayouts & { problems: { reading: string[]; areas: string[] } };
  /** What data/config.json holds now, which the next start reads: present only when it differs from what is in force. */
  next?: VaultSetupLayouts & { problems: { reading: string[]; areas: string[] } };
  /** The vault the layout is edited for: the saved one when one waits for the next start, else the one in use. */
  target: {
    path: string | null;
    exists: boolean;
    /** Its top-level folder names, sorted, without hidden ones (.obsidian, .git). Bounded. */
    folders: string[];
    /** Its top-level markdown notes, by name: an essential note is often one of them (Start Here.md). Bounded. */
    notes: string[];
    truncated: boolean;
    /** Where the layout that the next start reads names something this vault does not have. */
    warnings: string[];
  };
  /** A layout guessed from the target's folder names: offered with "Use this", never applied by itself. */
  guess?: VaultLayoutGuess;
  /** The layouts a starter vault is saved with. */
  starter: VaultSetupLayouts;
  /** "Changes apply from the next start", in words. */
  applies: string;
}

/** Bounds on what a save may carry: the validators below say anything past them in words. */
const pathText = z.string().max(2000);
const readingSchema = z.object({ projects: pathText.nullable(), decisions: pathText.nullable(), timeline: pathText.nullable(), essentials: z.array(pathText).max(200) }).strict();
const areasSchema = z.object({
  essentials: z.array(z.object({ path: pathText, part: z.string().max(40) }).strict()).max(200),
  projects: z.array(z.object({ folder: pathText, suffix: z.string().max(200).optional() }).strict()).max(200),
}).strict();

/** POST /api/vault/setup: a vault folder (as the first-run setup's notes step takes it), the reading layout, the areas, or any of them. */
export const vaultSetupSaveSchema = z.object({ vault: setupVaultSchema.optional(), reading: readingSchema.optional(), areas: areasSchema.optional() }).strict();
export type VaultSetupSaveInput = z.infer<typeof vaultSetupSaveSchema>;

export interface VaultSetupSaveResult {
  saved: Array<'vault' | 'reading' | 'areas'>;
  /** The vault folder's save, as the first-run setup answers it. */
  vault?: SetupVaultResult;
  /** The copy of data/config.json made before it was changed, when there was one. */
  backup?: string;
  /** What the saved layout names that the vault does not have yet: saved anyway, and read as missing until it is there. */
  warnings: string[];
  message: string;
  status: VaultSetupStatus;
}

export const APPLIES_NEXT_START = 'Changes apply from the next start of the app: restart Lattice Aspect once to read them.';

// ------------------------------------------------------------------ the guess

export type VaultFolderRole = 'start' | 'personal' | 'agents' | 'projects' | 'decisions' | 'timeline';
export const VAULT_FOLDER_ROLES: readonly VaultFolderRole[] = ['start', 'personal', 'agents', 'projects', 'decisions', 'timeline'];

export const ROLE_WORDS: Record<VaultFolderRole, string> = { start: 'start here', personal: 'personal', agents: 'agents', projects: 'projects', decisions: 'decisions', timeline: 'timeline' };

/** The names each role answers to, best first. Compared without case, number prefixes, symbols or "-" and "_". */
const ROLE_NAMES: Record<VaultFolderRole, readonly string[]> = {
  start: ['start here', 'start', 'home', 'index', 'welcome', 'readme', 'overview'],
  personal: ['personal', 'about me', 'me', 'self', 'profile'],
  agents: ['ai and agents', 'agents', 'ai agents', 'ai', 'agent', 'assistants'],
  projects: ['projects', 'project', 'my projects', 'active projects', 'current projects'],
  decisions: ['decisions', 'decision', 'decision log', 'decisions log', 'decision records', 'architecture decisions', 'adr', 'adrs'],
  timeline: ['timeline', 'journal', 'journals', 'daily', 'daily notes', 'dailies', 'diary', 'log', 'logs', 'periodic notes', 'calendar'],
};

/**
 * A folder or note name as the guess compares it: "03 - Projects", "10_Projects", "1. Projects" and "📁 Projects" are
 * all "projects"; "Start-Here.md" is "start here".
 */
export function bareName(name: string, opts: { note?: boolean } = {}): string {
  let s = name.normalize('NFC');
  if (opts.note) s = s.replace(/\.md$/i, '');
  return foldName(s.replace(/^\s*\d+(?:\s*[-._)]\s*|\s+)/, '').replace(/^[^\p{L}\p{N}]+/u, '').replace(/[-_]+/g, ' ').replace(/&/g, ' and ').replace(/\s+/g, ' ').trim());
}

/** The role a top-level folder's name suggests, with its rank among the role's names (lower is better). */
export function vaultFolderRole(name: string): { role: VaultFolderRole; rank: number } | undefined {
  const bare = bareName(name);
  for (const role of VAULT_FOLDER_ROLES) {
    const rank = ROLE_NAMES[role].indexOf(bare);
    if (rank >= 0) return { role, rank };
  }
  return undefined;
}

export interface VaultLayoutGuess {
  layouts: VaultSetupLayouts;
  /** Each role a folder (or a top-level note, for start) was matched to, with the name as the vault spells it. */
  matched: Array<{ role: VaultFolderRole; name: string }>;
  /** The roles nothing matched. */
  unmatched: VaultFolderRole[];
  /** What was matched, in words. */
  summary: string;
}

const byName = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const MAX_GUESSED_ESSENTIALS = 6;

/**
 * Proposes a layout from a vault's top level: its folder names, its top-level notes and, when a start folder is found,
 * the notes directly in it (`inside[folder]`). A pure function: the same names always give the same guess, and nothing
 * here reads a disk or applies anything. A vault with no folders gives an empty layout and says there was nothing to go on.
 */
export function guessVaultLayout(top: { folders: readonly string[]; notes?: readonly string[]; inside?: Readonly<Record<string, readonly string[]>> }): VaultLayoutGuess {
  const folders = [...new Set(top.folders)].filter((f) => vaultSegments(f)?.length === 1).sort(byName);
  const best = new Map<VaultFolderRole, { name: string; rank: number }>();
  for (const name of folders) {
    const hit = vaultFolderRole(name);
    if (!hit) continue;
    const held = best.get(hit.role);
    if (!held || hit.rank < held.rank) best.set(hit.role, { name, rank: hit.rank });
  }
  const folderOf = (role: VaultFolderRole): string | null => best.get(role)?.name ?? null;
  const isStartNote = (n: string) => /\.md$/i.test(n) && ROLE_NAMES.start.includes(bareName(n, { note: true }));
  // top-level notes such as "Start Here.md" or "Home.md", then the start folder's own notes, the start-like ones first
  const topStart = [...new Set(top.notes ?? [])].filter((n) => vaultSegments(n)?.length === 1 && isStartNote(n)).sort((a, b) => ROLE_NAMES.start.indexOf(bareName(a, { note: true })) - ROLE_NAMES.start.indexOf(bareName(b, { note: true })) || byName(a, b));
  const start = folderOf('start');
  const startNotes = start ? [...new Set(top.inside?.[start] ?? [])].filter((n) => vaultSegments(n)?.length === 1 && /\.md$/i.test(n)).sort((a, b) => Number(isStartNote(b)) - Number(isStartNote(a)) || byName(a, b)).map((n) => `${start}/${n}`) : [];
  const reading: ReadingLayout = { projects: folderOf('projects'), decisions: folderOf('decisions'), timeline: folderOf('timeline'), essentials: [...topStart, ...startNotes].slice(0, MAX_GUESSED_ESSENTIALS) };
  const essentials: AreaLayout['essentials'] = [];
  if (start) essentials.push({ path: start, part: 'shared' });
  const personal = folderOf('personal'), agents = folderOf('agents');
  if (personal) essentials.push({ path: personal, part: 'personal' });
  if (agents) essentials.push({ path: agents, part: 'shared' });
  for (const n of topStart) essentials.push({ path: n, part: 'shared' });
  const projects: AreaLayout['projects'] = [];
  if (reading.projects) projects.push({ folder: reading.projects });
  // a project's decisions note is named after it ("My project Decisions.md"), as the starter vault's guide says
  if (reading.decisions) projects.push({ folder: reading.decisions, suffix: ' Decisions' });
  const matched: VaultLayoutGuess['matched'] = [];
  for (const role of VAULT_FOLDER_ROLES) {
    const f = folderOf(role);
    if (f) matched.push({ role, name: f });
    else if (role === 'start' && topStart[0]) matched.push({ role, name: topStart[0] });
  }
  const unmatched = VAULT_FOLDER_ROLES.filter((r) => !matched.some((m) => m.role === r));
  const summary = !folders.length && !topStart.length
    ? 'This vault has no folders at its top level yet, so there is nothing to guess from.'
    : matched.length
      ? `Matched ${matched.map((m) => `“${m.name}” as ${ROLE_WORDS[m.role]}`).join(', ')}.${unmatched.length ? ` Nothing matched ${unmatched.map((r) => ROLE_WORDS[r]).join(', ')}.` : ''}`
      : `No folder name matched a role (${VAULT_FOLDER_ROLES.map((r) => ROLE_WORDS[r]).join(', ')}).`;
  return { layouts: { reading, areas: { essentials, projects } }, matched, unmatched, summary };
}

// ------------------------------------------------------------------ what an agent reads by default

export interface DefaultReadPreview {
  /** What every agent the app runs may read: each essentials folder (shown with a trailing "/") or note, and its part. */
  everyAgent: Array<{ path: string; part: EssentialsPart }>;
  /** What an agent may read of its own active project only, one line per projects folder. */
  ownProject: string[];
  /** Top-level folders no rule names: read only with a grant the owner gives. */
  notByDefault: string[];
}

/**
 * What an agent the app runs may read with no grant under an areas layout (docs/TRUST-MODEL.md section 5: the
 * essentials, personal and shared, and its own active project's notes), as a short list of folders, so the owner sees
 * the effect of a layout before saving it. `folders` are the vault's top-level folders, for what stays out by default.
 */
export function defaultReadPreview(areas: AreaLayout, folders: readonly string[] = []): DefaultReadPreview {
  const isNote = (p: string) => /\.[A-Za-z0-9]{1,8}$/.test(p.split('/').pop() ?? '');
  const everyAgent = areas.essentials.map((e) => ({ path: isNote(e.path) ? e.path : `${e.path}/`, part: e.part }));
  const ownProject = areas.projects.map((p) => (p.suffix ? `${p.folder}/<project>${p.suffix}.md` : `${p.folder}/<project>.md and everything under ${p.folder}/<project>/`));
  const firsts = new Set([...areas.essentials.map((e) => e.path), ...areas.projects.map((p) => p.folder)].map((p) => foldName(vaultSegments(p)?.[0] ?? '')).filter(Boolean));
  const notByDefault = [...new Set(folders)].filter((f) => !firsts.has(foldName(f))).sort(byName);
  return { everyAgent, ownProject, notByDefault };
}

/**
 * Vault areas (upgrade plan 1.0, 2026-11-10; docs/TRUST-MODEL.md): which part of the vault a note belongs to, read from
 * its path and the configured layout and from nothing else. A note's own words, its frontmatter and the title inside it
 * are never looked at, so a note cannot move itself into an area more agents may read.
 *
 * Three areas. Essentials: what every agent is told first, in two parts (personal: about the owner; shared: how the
 * agents work together). One project's notes. Other: everything the layout does not name (timelines, archives, intake).
 * Only the essentials and an agent's own project are in its default scope (shared/trust.ts).
 *
 * The layout is configuration ("vaultLayout" in data/config.json), not folder names fixed in code. The default is the
 * layout in use today (docs/research/personal-assumptions-inventory.md, "Vault layout"); a vault that has none of these
 * folders has no essentials and no project notes until its own layout says where they are.
 *
 * Classify the path the file service resolved (links, junctions and Windows short names followed), never the spelling a
 * request used: two spellings can reach one file, and only the resolved one says where the file is. This is a map from
 * a path to an area, not a guard on the path: refusing paths that leave the vault stays the file service's job.
 */
export type EssentialsPart = 'personal' | 'shared';
export const ESSENTIALS_PARTS: readonly EssentialsPart[] = ['personal', 'shared'];

export type VaultArea = { kind: 'essentials'; part: EssentialsPart } | { kind: 'project'; key: string } | { kind: 'other' } | { kind: 'invalid' };

export interface VaultLayout {
  /** Essentials: a folder (every note under it) or one note (its path with the extension). */
  essentials: Array<{ path: string; part: EssentialsPart }>;
  /**
   * Folders whose entries are named after projects: `<folder>/<Name>.md` is project Name's note, and everything under
   * `<folder>/<Name>/` is its deeper context. With a suffix, only entries whose name ends with it count, and the suffix
   * is not part of the name: `04 - Decisions/Harbor Echo Decisions.md` with " Decisions" is project "Harbor Echo".
   */
  projects: Array<{ folder: string; suffix?: string }>;
}

/** Today's layout, as the default configuration. Nothing else in the trust model names a vault folder. */
export const DEFAULT_VAULT_LAYOUT: VaultLayout = {
  essentials: [
    { path: '00 - Start Here', part: 'shared' },
    { path: '01 - Personal', part: 'personal' },
    { path: '02 - AI and Agents', part: 'shared' },
    { path: '04 - Decisions/Global Decisions.md', part: 'shared' },
  ],
  projects: [{ folder: '03 - Projects' }, { folder: '04 - Decisions', suffix: ' Decisions' }],
};

export const VAULT_LAYOUT_LIMITS = { essentials: 50, projects: 20, pathChars: 300, suffixChars: 60, noteChars: 1024, keyChars: 120 } as const;

/** How names are compared: Windows folders ignore case, and one letter can be spelled as one code point or two. */
export const foldName = (s: string): string => s.normalize('NFC').toLowerCase();

/**
 * A vault-relative path as its segments, or undefined when it is not one: not text, too long, a drive or stream
 * spelling, the vault itself, or holding an empty, "." or ".." segment. Both slashes are accepted, as the file service
 * accepts them. Everything refused here is also refused by the file service (server/files/service.ts, relSegments).
 */
export function vaultSegments(raw: unknown, max: number = VAULT_LAYOUT_LIMITS.noteChars): string[] | undefined {
  if (typeof raw !== 'string' || raw.length > max || raw.includes('\0')) return undefined;
  const trimmed = raw.normalize('NFC').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || /^[A-Za-z]:/.test(trimmed)) return undefined;
  const segs = trimmed.split('/');
  return segs.every((s) => s !== '' && s !== '.' && s !== '..') ? segs : undefined;
}

function startsWith(path: string[], rule: string[]): boolean {
  return rule.length <= path.length && rule.every((s, i) => s === path[i]);
}

/** The project an entry of a projects folder is named after, or undefined when the entry does not name one. */
function projectKey(entry: string, isNote: boolean, suffix: string | undefined): string | undefined {
  let name = entry;
  // the note itself: its extension is not part of the project's name ("v1.2 Plan.md" is "v1.2 Plan")
  if (isNote) { const dot = name.lastIndexOf('.'); if (dot > 0) name = name.slice(0, dot); }
  if (suffix) {
    if (name.length <= suffix.length || foldName(name.slice(-suffix.length)) !== foldName(suffix)) return undefined;
    name = name.slice(0, -suffix.length);
  }
  const key = foldName(name.trim());
  return key && key.length <= VAULT_LAYOUT_LIMITS.keyChars ? key : undefined;
}

/**
 * The area a note is in. The most specific rule wins (the one naming the most of the path); when an essentials rule and
 * a projects rule name the same folder, the note is the project's, since fewer agents read a project than the
 * essentials. A path no rule names is "other".
 */
export function classifyVaultPath(raw: unknown, layout: VaultLayout = DEFAULT_VAULT_LAYOUT): VaultArea {
  const segs = vaultSegments(raw);
  if (!segs) return { kind: 'invalid' };
  const folded = segs.map(foldName);
  let best: { depth: number; rank: number; area: VaultArea } | undefined;
  const offer = (depth: number, rank: number, area: VaultArea) => {
    if (!best || depth > best.depth || (depth === best.depth && rank > best.rank)) best = { depth, rank, area };
  };
  for (const e of layout.essentials) {
    const rule = vaultSegments(e.path, VAULT_LAYOUT_LIMITS.pathChars)?.map(foldName);
    if (rule && ESSENTIALS_PARTS.includes(e.part) && startsWith(folded, rule)) offer(rule.length, 0, { kind: 'essentials', part: e.part });
  }
  for (const p of layout.projects) {
    const rule = vaultSegments(p.folder, VAULT_LAYOUT_LIMITS.pathChars)?.map(foldName);
    if (!rule || !startsWith(folded, rule) || segs.length <= rule.length) continue;
    const key = projectKey(segs[rule.length]!, segs.length === rule.length + 1, typeof p.suffix === 'string' && p.suffix ? p.suffix : undefined);
    if (key) offer(rule.length, 1, { kind: 'project', key });
  }
  return best ? best.area : { kind: 'other' };
}

/** The project key a note path belongs to under this layout (a project record's own note names its key this way). */
export function projectKeyOfNote(notePath: unknown, layout: VaultLayout = DEFAULT_VAULT_LAYOUT): string | undefined {
  const area = classifyVaultPath(notePath, layout);
  return area.kind === 'project' ? area.key : undefined;
}

/**
 * The layout from configuration. Absent: today's layout. Present: it replaces the default whole, and a list it leaves
 * out is empty, so a mistake in it never falls back to a wider default: an entry that cannot be read is dropped and
 * said, and a value that is not a layout at all leaves every note in "other".
 */
export function resolveVaultLayout(raw: unknown): { layout: VaultLayout; problems: string[] } {
  if (raw === undefined || raw === null) return { layout: { essentials: DEFAULT_VAULT_LAYOUT.essentials.map((e) => ({ ...e })), projects: DEFAULT_VAULT_LAYOUT.projects.map((p) => ({ ...p })) }, problems: [] };
  const layout: VaultLayout = { essentials: [], projects: [] }, problems: string[] = [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return { layout, problems: ['"vaultLayout" is not an object with "essentials" and "projects": no note counts as essentials or as a project\'s until it is.'] };
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) if (key !== 'essentials' && key !== 'projects') problems.push(`"vaultLayout" has an unknown key "${key.slice(0, 40)}"; it was ignored.`);
  const list = (name: 'essentials' | 'projects', max: number): unknown[] => {
    const v = value[name];
    if (v === undefined) return [];
    if (!Array.isArray(v)) { problems.push(`"vaultLayout.${name}" is not a list; it was read as empty.`); return []; }
    if (v.length > max) problems.push(`"vaultLayout.${name}" has more than ${max} entries; the rest were dropped.`);
    return v.slice(0, max);
  };
  list('essentials', VAULT_LAYOUT_LIMITS.essentials).forEach((entry, i) => {
    const e = entry as { path?: unknown; part?: unknown } | null;
    const segs = e && typeof e === 'object' ? vaultSegments(e.path, VAULT_LAYOUT_LIMITS.pathChars) : undefined;
    if (!segs || !ESSENTIALS_PARTS.includes(e!.part as EssentialsPart)) { problems.push(`"vaultLayout.essentials[${i}]" needs a path inside the vault and a part ("personal" or "shared"); it was dropped.`); return; }
    layout.essentials.push({ path: segs.join('/'), part: e!.part as EssentialsPart });
  });
  list('projects', VAULT_LAYOUT_LIMITS.projects).forEach((entry, i) => {
    const p = entry as { folder?: unknown; suffix?: unknown } | null;
    const segs = p && typeof p === 'object' ? vaultSegments(p.folder, VAULT_LAYOUT_LIMITS.pathChars) : undefined;
    const suffix = p?.suffix;
    if (!segs || (suffix !== undefined && (typeof suffix !== 'string' || !suffix || suffix.length > VAULT_LAYOUT_LIMITS.suffixChars || /[\\/\0]/.test(suffix)))) { problems.push(`"vaultLayout.projects[${i}]" needs a folder inside the vault (and, if any, a short suffix without slashes); it was dropped.`); return; }
    layout.projects.push({ folder: segs.join('/'), ...(typeof suffix === 'string' ? { suffix } : {}) });
  });
  return { layout, problems };
}

/**
 * Where things are in the vault (upgrade plan 2.1, 2026-11-10): configuration, declared here and nowhere else. The
 * default is the folder names the app has always read (the first owner's vault); any other vault names its own in
 * data/config.json, "vault": { "layout": { ... } }, or sets one to null when it has no such folder. Search, read and
 * list work on any vault, laid out any way or flat; only the shaped reads (a project's context, the decisions, the
 * timeline, the essentials) need the layout, and each says "not configured" or "missing" rather than coming back empty.
 */

export interface VaultLayout {
  /** The folder whose top-level notes are projects, one note each (a project's sub-folder is its deep context). */
  projects: string | null;
  /** The folder of decision notes (a project's are named after it, or say `project:` in their frontmatter). */
  decisions: string | null;
  /** The folder of dated timeline notes (named so they sort by date, such as 2026-11.md). */
  timeline: string | null;
  /** The notes every new agent should be given first, in order. */
  essentials: string[];
}

export type LayoutPart = 'projects' | 'decisions' | 'timeline' | 'essentials';

/** Today's layout, the default: the one place these names are written. */
export const DEFAULT_VAULT_LAYOUT: Readonly<VaultLayout> = Object.freeze({
  projects: '03 - Projects',
  decisions: '04 - Decisions',
  timeline: '05 - Timeline',
  essentials: Object.freeze(['00 - Start Here/Home.md', '00 - Start Here/Current Context.md', '01 - Personal/Working Style.md']) as unknown as string[],
});

/** A vault-relative folder or note path, "/"-separated with no leading or trailing slash; undefined when it is not one. */
export function layoutPath(v: string): string | undefined {
  const norm = v.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm || /^[A-Za-z]:/.test(norm) || norm.includes('\0')) return undefined;
  const segs = norm.split('/');
  return segs.some((s) => !s || s === '.' || s === '..') ? undefined : segs.join('/');
}

/**
 * The layout from data/config.json's "vault": { "layout": { ... } }. A key left out keeps the default; null or "" says
 * the vault has no such folder; a path that is not inside the vault is said once by key and reads as not configured.
 */
export function resolveVaultLayout(raw: { projects?: unknown; decisions?: unknown; timeline?: unknown; essentials?: unknown } | undefined): { layout: VaultLayout; problems: string[] } {
  const problems: string[] = [];
  const folder = (key: 'projects' | 'decisions' | 'timeline'): string | null => {
    const v = raw?.[key];
    if (v === undefined) return DEFAULT_VAULT_LAYOUT[key];
    if (v === null || v === '') return null;
    const p = typeof v === 'string' ? layoutPath(v) : undefined;
    if (!p) problems.push(`"vault.layout.${key}" must be a folder inside the vault, such as "Projects"; it reads as not configured.`);
    return p ?? null;
  };
  let essentials = [...DEFAULT_VAULT_LAYOUT.essentials];
  if (raw?.essentials !== undefined) {
    essentials = [];
    for (const [i, e] of (Array.isArray(raw.essentials) ? raw.essentials : []).entries()) {
      const p = typeof e === 'string' ? layoutPath(e) : undefined;
      if (p) essentials.push(p);
      else problems.push(`"vault.layout.essentials.${i}" must be a note inside the vault, such as "Start Here.md"; it was left out.`);
    }
  }
  return { layout: { projects: folder('projects'), decisions: folder('decisions'), timeline: folder('timeline'), essentials: essentials.slice(0, 40) }, problems };
}

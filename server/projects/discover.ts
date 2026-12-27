import fs from 'node:fs';
import path from 'node:path';
import type { Project } from '../../shared/types.js';
import type { Store } from '../store.js';
import type { VaultNoteSummary, VaultService } from '../vault.js';
import { DEFAULT_VAULT_LAYOUT } from '../vault/layout.js';
import { VAULT_WHO, type VaultWho } from '../vault/types.js';
import { identifyRepo } from '../lib/git.js';
import { nowIso } from '../lib/ids.js';

/**
 * The owner’s projects live in the vault, one note per project at the top of `03 - Projects` ("Its also missing my other
 * projects which is all available in the Obsidian vault", 2026-10-02). Each note becomes a project once; the vault is
 * only read. Notes in a project's sub-folder are its deep context, not projects of their own. Since upgrade plan 2.1
 * (2026-11-10) the folder is the vault layout's (vault/layout.ts), read through the vault service; today's name is the
 * default, and a configured folder the vault lacks is said, not taken for "no projects".
 */
export const PROJECTS_FOLDER = DEFAULT_VAULT_LAYOUT.projects!;

/** What a look at the vault's projects folder found: the projects it added, or plainly why it could read none. */
export interface VaultDiscovery {
  /** unavailable: no vault; not-configured: the layout names no projects folder; missing: it names one the vault lacks. */
  status: 'ok' | 'unavailable' | 'not-configured' | 'missing';
  folder?: string;
  message?: string;
  added: Project[];
  at: string;
}

const DISCOVERY_WHO = VAULT_WHO.app('project-discovery');

export interface VaultProjectFacts {
  name: string;
  description: string;
  status?: string;
  rootPath?: string;
}

const LABELLED_PATH_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:repository|repo|path|folder|project folder|working path|working folder|location|root)(?:\*\*)?\s*:\s*(.+)$/i;
// A bare Windows path can contain spaces. Stopping at the first one can silently select a different project.
const ABS_PATH_RE = /([`"'])([A-Za-z]:[\\/][^\r\n]+?|\/[^\r\n]+?)\1(?=\s|[.,;:)]|$)|(?:^|\s)([A-Za-z]:[\\/][^\r\n]+)/;
const BACKTICK_PATH_RE = /`([A-Za-z]:[\\/][^`]+)`/g;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function cleanPath(p: string): string {
  return p.trim().replace(/[\\/]+$/, '');
}

/** Undefined means the line names no path. Null means it explicitly names a missing folder.
 * Only shorten at a comment boundary, never at a space between words in a project name. */
function declaredFolder(text: string, exists: (p: string) => boolean): string | null | undefined {
  const match = ABS_PATH_RE.exec(text);
  if (!match) return undefined;
  if (match[2]) {
    const quoted = cleanPath(match[2]);
    return exists(quoted) ? quoted : null;
  }
  const raw = match[3]!.trim();
  const whole = cleanPath(raw);
  if (exists(whole)) return whole;
  const ends = [...raw.matchAll(/\s+(?=[([]|[#|]|[-–—]\s)|[,;:](?=\s)|[.,;:]+$/g)];
  for (const end of ends.reverse()) {
    // A drive-qualified reference in a comment is independent of this folder.
    // Any remaining separator continues the missing path, e.g. OneDrive - Personal\Proj.
    const tail = raw.slice(end.index).replace(/\b[A-Za-z]:[\\/][^)\]\x60"'\r\n]*/g, '');
    // A numbered copy is part of a Windows folder name, even at the end of the path.
    if (/[\\/]/.test(tail) || /^\s*\(\d+\)/.test(tail)) return null;
    const candidate = cleanPath(raw.slice(0, end.index));
    if (candidate && exists(candidate)) return candidate;
  }
  return null;
}

/** An explicit folder takes precedence over references elsewhere in the project note, even
 * when it is missing. Only notes without a declared path use the first backticked Git folder. */
export function projectFolderFrom(body: string, exists: (p: string) => boolean = isDir): string | undefined {
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const m = LABELLED_PATH_RE.exec(line);
    const folder = m ? declaredFolder(m[1]!.replace(/^\*\*\s*/, ''), exists) : undefined;
    if (folder !== undefined) return folder ?? undefined;
  }
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{1,6}\s+(working path|repository|folder|location)\b/i.test(lines[i]!)) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      if (/^#{1,6}\s/.test(lines[j]!)) break;
      const folder = declaredFolder(lines[j]!, exists);
      if (folder !== undefined) return folder ?? undefined;
    }
  }
  for (const m of body.matchAll(BACKTICK_PATH_RE)) {
    const p = cleanPath(m[1]!);
    if (exists(p) && exists(path.join(p, '.git'))) return p;
  }
  return undefined;
}

/** Markdown down to plain words: links, emphasis and code marks removed. */
function plain(s: string): string {
  return s
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, (_m, t: string) => t.split('/').pop() ?? t)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$|[.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first plain sentence or two under the title, skipping provenance lines ("Source context: ..."). */
export function noteDescription(body: string, max = 200): string {
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('|') || line.startsWith('---')) continue;
    if (/^[-*]\s|^\d+\.\s/.test(line)) continue;
    if (/^(source context|source|sources|status|path|repository|repo|production|updated)\s*:/i.test(line)) continue;
    const text = plain(line);
    if (text.length < 12) continue;
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6))}…`;
  }
  return '';
}

export function vaultProjectFacts(title: string, body: string, frontmatter: Record<string, unknown>, exists?: (p: string) => boolean): VaultProjectFacts {
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1];
  const status = typeof frontmatter.status === 'string' ? frontmatter.status.trim().toLowerCase() : undefined;
  return {
    name: plain(h1 ?? title) || title,
    description: noteDescription(body),
    ...(status ? { status } : {}),
    ...(() => {
      const rootPath = projectFolderFrom(body, exists);
      return rootPath ? { rootPath } : {};
    })(),
  };
}

function idFor(name: string, taken: Set<string>): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'project';
  let id = `proj_${slug}`;
  for (let n = 2; taken.has(id); n++) id = `proj_${slug}_${n}`;
  return id;
}

/**
 * Register every project note in the vault that is not a project yet. Each note is applied once (tracked in
 * workspace.seeded), so archiving a project keeps it archived and a deleted one does not come back. A note whose
 * project already exists (same note, or the same name) only gets marked as seen. Returns the projects added.
 */
export function ensureVaultProjects(store: Store, vault: VaultService): Project[] {
  return discoverVaultProjects(store, vault).added;
}

/** ensureVaultProjects, with what the look found: the layout's projects folder, and why nothing was read when nothing was. */
export function discoverVaultProjects(store: Store, vault: VaultService, who: VaultWho = DISCOVERY_WHO): VaultDiscovery {
  const at = nowIso();
  const f = vault.layoutFolder(who, 'projects');
  if (f.status !== 'ok') return { status: f.status === 'not-found' ? 'missing' : f.status, ...(f.folder ? { folder: f.folder } : {}), message: f.message, added: [], at };
  const folder = f.folder;
  let notes: VaultNoteSummary[];
  try {
    notes = vault.listNotes(who, folder);
  } catch (err) {
    return { status: 'unavailable', folder, message: `The projects folder "${folder}" could not be read (${(err as Error).message}).`, added: [], at };
  }
  const added: Project[] = [];
  for (const n of notes.sort((a, b) => a.path.localeCompare(b.path))) {
    if (n.folder.toLowerCase() !== folder.toLowerCase()) continue;
    if (n.type && n.type !== 'project') continue;
    const key = `vault-project:${n.path.toLowerCase()}`;
    if (store.state.seeded.includes(key)) continue;
    let note: ReturnType<VaultService['readNote']>;
    try {
      note = vault.readNote(who, n.path);
    } catch {
      continue;
    }
    const facts = vaultProjectFacts(n.title, note.body, note.frontmatter);
    const known = store.state.projects.find((p) => p.vaultNotePath?.toLowerCase() === n.path.toLowerCase() || p.name.toLowerCase() === facts.name.toLowerCase());
    if (known) {
      store.mutate((s) => s.seeded.push(key));
      continue;
    }
    const now = nowIso();
    // Only a repository rooted at the folder itself is the project's own (not a parent folder's repository).
    const found = facts.rootPath ? identifyRepo(facts.rootPath) : undefined;
    const repo = found && path.resolve(found.rootPath).toLowerCase() === path.resolve(facts.rootPath!).toLowerCase() ? found : undefined;
    const project: Project = {
      id: idFor(facts.name, new Set(store.state.projects.map((p) => p.id))),
      name: facts.name,
      kind: repo ? 'code' : 'non-code',
      description: facts.description,
      ...(facts.rootPath ? { rootPath: facts.rootPath } : {}),
      ...(repo ? { repo } : {}),
      vaultNotePath: n.path,
      tags: facts.status && facts.status !== 'active' ? [facts.status] : [],
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    store.mutate((s) => {
      s.projects.push(project);
      s.seeded.push(key);
    });
    store.appendEvent({ type: 'project.created', entityType: 'project', entityId: project.id, projectId: project.id, actor: { kind: 'system', name: 'vault' }, summary: `${project.name} found in the vault (${n.path})` });
    added.push(project);
  }
  return { status: 'ok', folder, added, at };
}

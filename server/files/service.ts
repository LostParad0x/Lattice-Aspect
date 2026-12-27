import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { VaultService } from '../vault.js';
import { VAULT_WHO, type VaultWho } from '../vault/types.js';
import { sha256Buffer } from '../lib/hash.js';
import { isInside, looksLikeSecretPath, realpathLenient } from '../lib/paths.js';
import { coded } from '../lib/http.js';

/**
 * Explorer, Editor and Media: scoped reads and explicit saves for files under the project roots (writable) and the
 * vault (read-only, except notes in the folders the owner chose: vaultWritable, 2026-10-22). Every request names a root and
 * a path relative to it; nothing absolute is accepted. A
 * path is refused when, after links and junctions are resolved, it leaves its root, or when it names the app's own
 * data, a .git folder's internals or a file that looks like it holds credentials. A save names the version it was
 * based on: when the file changed, moved or disappeared since, the save is refused and the buffer stays with the user.
 */

export const FILE_LIMITS = { textBytes: 4 * 1024 * 1024, mediaBytes: 64 * 1024 * 1024, previewBytes: 256 * 1024 * 1024, listEntries: 2000, relChars: 1024, findFiles: 20_000, findResults: 200 } as const;

export type TextEncodingName = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';
export type Eol = 'lf' | 'crlf' | 'cr';

export interface FileRoot {
  id: string;
  label: string;
  path: string;
  readOnly: boolean;
  kind: 'project' | 'vault';
  projectId?: string;
  /** The vault only (2026-10-22): the folders whose notes can be edited and created here; the rest stays read-only. */
  writable?: string[];
}

export interface DirEntry {
  name: string;
  kind: 'dir' | 'file' | 'link' | 'other';
  size?: number;
  mtimeMs?: number;
  /** Names starting with a dot. */
  hidden?: boolean;
  /** Listed but never opened: credentials-like files, app data, a link out of the root. */
  blocked?: string;
}

export interface TextFile {
  root: string;
  path: string;
  name: string;
  text: string;
  encoding: TextEncodingName;
  eol: Eol;
  /** Line endings differed within the file; saving uses `eol` (the most common). */
  mixedEol: boolean;
  version: string;
  size: number;
  mtimeMs: number;
  readOnly: boolean;
  readOnlyReason?: string;
}

export interface FileStat {
  exists: boolean;
  kind?: 'dir' | 'file' | 'other';
  size?: number;
  mtimeMs?: number;
  version?: string;
}

/** What can be edited in a writable vault folder (2026-10-22): notes and plain text. Everything else stays read-only. */
export const VAULT_TEXT_EXTS = ['.md', '.markdown', '.txt'];
export const MAX_VAULT_WRITABLE = 20;

const DEVICE_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const BAD_CHARS_RE = /[<>:"|?*\p{Cc}]/u;

export const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  // previews (2026-10-27): the Media panel draws 3D models itself and reads PDFs with pdf.js, never the browser's viewer
  '.stl': 'model/stl',
  '.3mf': 'model/3mf',
  '.pdf': 'application/pdf',
};
/** 3D models and PDFs run larger than pictures (a scan, a scanned manual), so they have their own ceiling. */
export const PREVIEW_EXTS = new Set(['.stl', '.3mf', '.pdf']);

/** Splits and checks a client path: "/"-separated, relative, with no empty, dot, device or reserved segments. */
export function relSegments(rel: unknown): string[] {
  if (typeof rel !== 'string' || rel.length > FILE_LIMITS.relChars) throw coded('Invalid path', 'BAD_REQUEST');
  const norm = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm) return [];
  const segs = norm.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..') throw coded('Invalid path', 'PATH_OUT_OF_SCOPE');
    if (BAD_CHARS_RE.test(s)) throw coded('Invalid path', 'PATH_OUT_OF_SCOPE');
    // Windows drops trailing dots and spaces, which would let two names reach one file
    if (/[. ]$/.test(s)) throw coded('Invalid path', 'PATH_OUT_OF_SCOPE');
    if (DEVICE_RE.test(s)) throw coded('Invalid path', 'PATH_OUT_OF_SCOPE');
  }
  return segs;
}

export function detectEol(text: string): { eol: Eol; mixed: boolean } {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else cr++;
    } else if (c === 10) lf++;
  }
  const kinds = [crlf > 0, lf > 0, cr > 0].filter(Boolean).length;
  const eol: Eol = crlf >= lf && crlf >= cr && crlf > 0 ? 'crlf' : cr > lf ? 'cr' : 'lf';
  return { eol, mixed: kinds > 1 };
}

/** Decodes a text file's bytes, or says why it is not text this editor can save faithfully. */
export function decodeText(buf: Buffer): { text: string; encoding: TextEncodingName } | { binary: true } | { unknown: true; text: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom' };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
  const head = buf.subarray(0, 8000);
  if (head.includes(0)) return { binary: true };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { unknown: true, text: buf.toString('latin1') };
  }
}

export function encodeText(text: string, encoding: TextEncodingName, eol: Eol): Buffer {
  const sep = eol === 'crlf' ? '\r\n' : eol === 'cr' ? '\r' : '\n';
  const body = text.replace(/\r\n|\r|\n/g, sep);
  switch (encoding) {
    case 'utf-8':
      return Buffer.from(body, 'utf8');
    case 'utf-8-bom':
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]);
    case 'utf-16le':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
    case 'utf-16be': {
      const le = Buffer.from(body, 'utf16le');
      for (let i = 0; i + 1 < le.length; i += 2) {
        const a = le[i]!;
        le[i] = le[i + 1]!;
        le[i + 1] = a;
      }
      return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
    }
  }
}

export class FileService {
  /** vault: the vault service, whose one write every save in the vault goes through (without it the vault cannot be written). */
  /** previews: whether the Previews module is on (upgrade plan 5.2); while it is off its files get the media limit, since
   * the Media panel offers to open them outside. A service made without it allows them as before. */
  private readonly deps: { config: AppConfig; store: Store; vault?: VaultService; previews?: () => boolean };
  constructor(deps: { config: AppConfig; store: Store; vault?: VaultService; previews?: () => boolean }) { this.deps = deps; }

  /** The roots the Explorer may show: each live project's folder (writable) and the vault (read-only). */
  roots(): FileRoot[] {
    const out: FileRoot[] = [];
    const seen = new Set<string>();
    for (const p of this.deps.store.state.projects) {
      if (p.archived || !p.rootPath) continue;
      let real: string;
      try {
        real = fs.realpathSync.native(p.rootPath);
        if (!fs.statSync(real).isDirectory()) continue;
      } catch {
        continue;
      }
      const key = real.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: `project:${p.id}`, label: p.name, path: real, readOnly: false, kind: 'project', projectId: p.id });
    }
    const vault = this.deps.config.vaultPath;
    if (vault) {
      try {
        const real = fs.realpathSync.native(vault);
        const writable = this.deps.store.state.preferences.vaultWritable ?? [];
        out.push({ id: 'vault', label: writable.length ? 'Vault' : 'Vault (read-only)', path: real, readOnly: !writable.length, kind: 'vault', ...(writable.length ? { writable: [...writable] } : {}) });
      } catch {
        // the vault is unavailable: it is simply not listed
      }
    }
    return out;
  }

  root(id: unknown): FileRoot {
    const r = typeof id === 'string' ? this.roots().find((x) => x.id === id) : undefined;
    if (!r) throw coded('Explorer can’t open this folder. Choose a folder listed in Explorer.', 'NOT_FOUND');
    return r;
  }

  /** Why a resolved path inside a root is still refused, or undefined when it may be used. */
  private blockedReason(root: FileRoot, abs: string, rel: string[]): string | undefined {
    const { dataDir, indexesDir } = this.deps.config;
    for (const own of [dataDir, indexesDir]) if (own && isInside(realpathLenient(own), abs)) return 'Lattice Aspect data';
    if (rel.some((s) => s.toLowerCase() === '.git')) return 'Git internals';
    if (looksLikeSecretPath(abs)) return 'Looks like it holds credentials';
    if (!isInside(root.path, abs)) return 'Outside this folder';
    return undefined;
  }

  /**
   * Why a resolved vault path cannot be written (2026-10-22), or undefined when it can: it must sit inside a folder the owner
   * chose (judged on the real path, so a link cannot lead out of one), never under a dot-folder (.obsidian, .trash) or be
   * a dot-file, and a file must be a note or plain text. Project roots are not judged here.
   */
  private vaultWriteReason(root: FileRoot, segs: string[], file: boolean): string | undefined {
    if (root.kind !== 'vault') return undefined;
    const writable = root.writable ?? [];
    if (!writable.length) return 'The vault is read-only here. Choose the folders you want to edit in Settings.';
    if (segs.some((s) => s.startsWith('.'))) return 'Obsidian\'s own folders and dot-files stay read-only.';
    const lower = segs.join('/').toLowerCase();
    if (!writable.some((w) => lower.startsWith(`${w.toLowerCase()}/`) || (!file && lower === w.toLowerCase()))) return 'This vault folder is read-only here. Choose the folders you want to edit in Settings.';
    if (file && !VAULT_TEXT_EXTS.includes(path.extname(segs[segs.length - 1] ?? '').toLowerCase())) return 'Only notes (.md) and plain text (.txt) can be edited in the vault.';
    return undefined;
  }

  /** The vault folders the owner may edit (2026-10-22). */
  vaultWritable(): string[] {
    return [...(this.deps.store.state.preferences.vaultWritable ?? [])];
  }

  /**
   * Sets the vault folders that can be edited from the Editor and Explorer (2026-10-22). Each must be an existing folder
   * inside the vault, never the whole vault, a dot-folder or anything the Explorer refuses; it is stored by its real path
   * relative to the vault. An empty list makes the vault read-only again. The route accepts this only from the owner’s page.
   */
  setVaultWritable(folders: unknown): string[] {
    if (!Array.isArray(folders) || folders.length > MAX_VAULT_WRITABLE) throw coded(`Choose at most ${MAX_VAULT_WRITABLE} vault folders.`, 'BAD_REQUEST');
    if (!this.roots().some((r) => r.kind === 'vault')) throw coded('The vault is not available.', 'UNAVAILABLE');
    const out: string[] = [];
    for (const f of folders) {
      const segs = relSegments(f);
      if (!segs.length) throw coded('Choose folders inside your notes folder, not the whole folder.', 'BAD_REQUEST');
      const r = this.resolve('vault', segs.join('/'));
      if (!r.segs.length) throw coded('Choose folders inside your notes folder, not the whole folder.', 'BAD_REQUEST');
      if (r.segs.some((s) => s.startsWith('.'))) throw coded('Obsidian\'s own folders and dot-folders cannot be made editable.', 'BAD_REQUEST');
      let dir = false;
      try { dir = fs.statSync(r.abs).isDirectory(); } catch { dir = false; }
      if (!dir) throw coded(`${segs.join('/')} is not a folder in the vault.`, 'NOT_FOUND');
      if (!out.some((o) => o.toLowerCase() === r.rel.toLowerCase())) out.push(r.rel);
    }
    out.sort((a, b) => a.localeCompare(b));
    this.deps.store.mutate((s) => { if (out.length) s.preferences.vaultWritable = out; else delete s.preferences.vaultWritable; });
    return out;
  }

  /** Resolves a root and relative path to a real path inside it (links and junctions resolved), or refuses. */
  resolve(rootId: unknown, rel: unknown, opts: { allowBlocked?: boolean } = {}): { root: FileRoot; abs: string; rel: string; segs: string[] } {
    const root = this.root(rootId);
    const segs = relSegments(rel);
    const joined = path.join(root.path, ...segs);
    const real = realpathLenient(joined);
    if (!isInside(root.path, joined) || !isInside(root.path, real)) throw coded('Choose a location inside the selected folder.', 'PATH_OUT_OF_SCOPE');
    const relCanon = path.relative(root.path, real).split(path.sep).filter(Boolean);
    const blocked = this.blockedReason(root, real, relCanon);
    if (blocked && !opts.allowBlocked) throw coded(`Not available: ${blocked}.`, 'FORBIDDEN');
    return { root, abs: real, rel: relCanon.join('/'), segs: relCanon };
  }

  list(rootId: unknown, rel: unknown): { root: string; path: string; entries: DirEntry[]; truncated: boolean } {
    const r = this.resolve(rootId, rel);
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(r.abs, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw coded(code === 'ENOENT' ? 'That folder no longer exists.' : code === 'ENOTDIR' ? 'That is not a folder.' : `The folder could not be read (${code}).`, code === 'ENOENT' || code === 'ENOTDIR' ? 'NOT_FOUND' : 'UNAVAILABLE');
    }
    const entries: DirEntry[] = [];
    for (const d of dirents) {
      if (entries.length >= FILE_LIMITS.listEntries) break;
      const childRel = [...r.segs, d.name];
      const abs = path.join(r.abs, d.name);
      const e: DirEntry = { name: d.name, kind: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isSymbolicLink() ? 'link' : 'other' };
      if (d.name.startsWith('.')) e.hidden = true;
      try {
        const st = fs.statSync(abs);
        if (e.kind === 'link') e.kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
        if (st.isFile()) e.size = st.size;
        e.mtimeMs = Math.round(st.mtimeMs);
        const real = realpathLenient(abs);
        const why = this.blockedReason(r.root, real, path.relative(r.root.path, real).split(path.sep));
        if (why) e.blocked = why;
      } catch {
        e.kind = 'other';
        e.blocked = 'Not readable';
      }
      // a junction or link out of the root, app data, git internals and credentials stay visible but closed
      if (!e.blocked && childRel.some((s) => s.toLowerCase() === '.git')) e.blocked = 'Git internals';
      if (!e.blocked && e.kind === 'other') e.blocked = 'Not a file or folder';
      entries.push(e);
    }
    entries.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return { root: r.root.id, path: r.rel, entries, truncated: dirents.length > entries.length };
  }

  stat(rootId: unknown, rel: unknown): FileStat {
    const r = this.resolve(rootId, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(r.abs);
    } catch {
      return { exists: false };
    }
    const out: FileStat = { exists: true, kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    if (st.isFile() && st.size <= FILE_LIMITS.textBytes) out.version = sha256Buffer(fs.readFileSync(r.abs));
    return out;
  }

  readText(rootId: unknown, rel: unknown): TextFile | { tooLarge: true; size: number } | { binary: true; size: number; media: boolean } {
    const r = this.resolve(rootId, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(r.abs);
    } catch {
      throw coded('That file no longer exists.', 'NOT_FOUND');
    }
    if (!st.isFile()) throw coded('That is not a file.', 'BAD_REQUEST');
    if (st.size > FILE_LIMITS.textBytes) return { tooLarge: true, size: st.size };
    const buf = fs.readFileSync(r.abs);
    const decoded = decodeText(buf);
    const media = !!MEDIA_TYPES[path.extname(r.abs).toLowerCase()];
    if ('binary' in decoded) return { binary: true, size: st.size, media };
    const text = 'text' in decoded ? decoded.text : '';
    const { eol, mixed } = detectEol(text);
    const vaultReason = this.vaultWriteReason(r.root, r.segs, true);
    let readOnly = r.root.kind === 'vault' ? !!vaultReason : r.root.readOnly;
    let readOnlyReason = r.root.kind === 'vault' ? vaultReason : r.root.readOnly ? 'The vault is read-only here.' : undefined;
    let encoding: TextEncodingName = 'encoding' in decoded ? decoded.encoding : 'utf-8';
    if ('unknown' in decoded) {
      readOnly = true;
      readOnlyReason = 'This file is not UTF-8 or UTF-16, so it opens read-only rather than risk changing its encoding.';
      encoding = 'utf-8';
    }
    if (!readOnly) {
      try {
        fs.accessSync(r.abs, fs.constants.W_OK);
      } catch {
        readOnly = true;
        readOnlyReason = 'Windows marks this file read-only.';
      }
    }
    return { root: r.root.id, path: r.rel, name: path.basename(r.abs), text: text.replace(/\r\n|\r/g, '\n'), encoding, eol, mixedEol: mixed, version: sha256Buffer(buf), size: st.size, mtimeMs: Math.round(st.mtimeMs), readOnly, ...(readOnlyReason ? { readOnlyReason } : {}) };
  }

  /**
   * An explicit save. `baseVersion` is the version the buffer was loaded from (null for a new file). When the file
   * on disk is not that version (changed by another editor or an agent, deleted, renamed), nothing is written and
   * the current state comes back so the user can compare, keep theirs under another name, or reload.
   */
  writeText(input: { root: string; path: string; text: string; encoding: TextEncodingName; eol: Eol; baseVersion: string | null; makeParents?: boolean; who?: VaultWho }): { version: string; size: number; mtimeMs: number; path: string } {
    const r = this.resolve(input.root, input.path);
    if (!r.rel) throw coded('Enter a file name before saving.', 'BAD_REQUEST');
    const vaultReason = this.vaultWriteReason(r.root, r.segs, true);
    if (vaultReason) throw coded(vaultReason, 'READ_ONLY');
    if (r.root.readOnly && r.root.kind !== 'vault') throw coded('You can view this folder here. Choose a writable folder to save changes.', 'READ_ONLY');
    const bytes = encodeText(input.text, input.encoding, input.eol);
    if (bytes.length > FILE_LIMITS.textBytes) throw coded('This file is too large for the editor to save. Copy your changes before closing it.', 'TOO_LARGE');
    if (r.root.kind === 'vault') return this.writeVaultNote(r.rel, bytes, input.baseVersion, !!input.makeParents, input.who ?? VAULT_WHO.ownerPage('editor'));
    let current: Buffer | undefined;
    try {
      const st = fs.statSync(r.abs);
      if (!st.isFile()) throw coded('That is not a file.', 'BAD_REQUEST');
      current = fs.readFileSync(r.abs);
    } catch (err) {
      if ((err as { code?: string }).code === 'BAD_REQUEST') throw err;
      current = undefined;
    }
    if (current) {
      const v = sha256Buffer(current);
      if (input.baseVersion === null) throw coded('A file with that name already exists. Choose another name or open the existing file.', 'CONFLICT', { current: { exists: true, version: v } });
      if (v !== input.baseVersion) throw coded('This file changed since you opened it. Compare your edits with the latest version before saving.', 'CONFLICT', { current: { exists: true, version: v, size: current.length } });
    } else {
      if (input.baseVersion !== null) throw coded('This file moved or was deleted. Save your edits to another file.', 'CONFLICT', { current: { exists: false } });
      const parent = path.dirname(r.abs);
      if (!fs.existsSync(parent)) {
        // a new file may name new folders (inside the same root; the whole path was resolved and checked above)
        if (!input.makeParents) throw coded('The destination folder doesn’t exist. Create it first or choose another folder.', 'NOT_FOUND');
        fs.mkdirSync(parent, { recursive: true });
      }
      if (!fs.statSync(parent).isDirectory()) throw coded('A file is in the way of the destination folder. Choose another location.', 'BAD_REQUEST');
    }
    const tmp = path.join(path.dirname(r.abs), `.${path.basename(r.abs)}.aos-${randomBytes(4).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(tmp, 'wx');
      try {
        fs.writeSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, r.abs);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      const code = (err as NodeJS.ErrnoException).code;
      throw coded(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? 'Windows couldn’t replace this file. Check your permissions and close any other program using it, then try again. Nothing was changed.' : `The file could not be saved (${code ?? (err as Error).message}).`, 'UNAVAILABLE');
    }
    const st = fs.statSync(r.abs);
    return { version: sha256Buffer(bytes), size: st.size, mtimeMs: Math.round(st.mtimeMs), path: r.rel };
  }

  /**
   * A save in the vault (upgrade plan 2.0, 2026-11-10) goes through the vault service's one write: the note's previous
   * version is kept in the app's history store, the note is replaced atomically, and a note that changed since it was
   * opened is refused. Answers and refusals are the editor's own, as before.
   */
  private writeVaultNote(rel: string, bytes: Buffer, baseVersion: string | null, makeParents: boolean, who: VaultWho): { version: string; size: number; mtimeMs: number; path: string } {
    const vault = this.deps.vault;
    if (!vault) throw coded('Vault history must be available before you can save changes to these notes. Nothing was written.', 'UNAVAILABLE');
    const res = vault.write(who, { path: rel, content: bytes, baseHash: baseVersion, why: baseVersion === null ? 'Created in the editor' : 'Saved in the editor', makeParents });
    if (res.ok) return { version: res.hash, size: res.size, mtimeMs: res.mtimeMs, path: rel };
    if (res.kind === 'conflict') {
      const c = res.current;
      if (res.conflict === 'exists') throw coded('A file with that name already exists. Choose another name or open the existing file.', 'CONFLICT', { current: { exists: true, version: c.hash } });
      if (res.conflict === 'changed') throw coded('This file changed since you opened it. Compare your edits with the latest version before saving.', 'CONFLICT', { current: { exists: true, version: c.hash, size: c.size } });
      if (res.conflict === 'missing') throw coded('This file moved or was deleted. Save your edits to another file.', 'CONFLICT', { current: { exists: false } });
      throw coded(res.message, 'CONFLICT', { current: { exists: c.exists } });
    }
    if (res.code === 'NOT_A_FILE') throw coded('That is not a file.', 'BAD_REQUEST');
    if (res.code === 'CORRUPT') throw coded(res.message, 'UNAVAILABLE');
    throw coded(res.message, res.code);
  }

  /** Creates a folder (and any missing folders above it) inside a writable root. */
  mkdir(rootId: unknown, rel: unknown): { path: string } {
    const r = this.resolve(rootId, rel);
    if (!r.rel) throw coded('Enter a name for the new folder.', 'BAD_REQUEST');
    // In the vault a new folder must sit inside a writable one (the writable folder itself already exists).
    const vaultReason = r.root.kind === 'vault' ? this.vaultWriteReason(r.root, [...r.segs, 'x.md'], true) : undefined;
    if (vaultReason) throw coded(vaultReason, 'READ_ONLY');
    if (r.root.readOnly && r.root.kind !== 'vault') throw coded('You can view this folder here. Choose a writable folder to save changes.', 'READ_ONLY');
    if (fs.existsSync(r.abs)) throw coded('A file or folder already uses this name. Choose another name.', 'CONFLICT', { current: { exists: true } });
    try {
      fs.mkdirSync(r.abs, { recursive: true });
    } catch (err) {
      throw coded(`The folder could not be created (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`, 'UNAVAILABLE');
    }
    return { path: this.resolve(rootId, r.rel).rel };
  }

  /** Why a resolved path cannot be changed (moved, renamed, recycled) here; undefined when it can. */
  private changeReason(r: { root: FileRoot; segs: string[]; rel: string }, dir: boolean): string | undefined {
    if (!r.rel) return 'A root folder itself cannot be changed here.';
    if (r.root.kind === 'vault') return this.vaultWriteReason(r.root, dir ? [...r.segs, 'x.md'] : r.segs, true);
    return r.root.readOnly ? 'You can view this folder here. Choose a writable folder to save changes.' : undefined;
  }

  /**
   * Explorer file operations (2026-10-30, the approved "Explorer file-ops" piece): rename or move a file or folder inside
   * the same root. Both ends are resolved and checked like every other path (links out, app data, .git and credential-like
   * names refused), the target must not exist, and nothing is overwritten.
   */
  rename(rootId: unknown, from: unknown, to: unknown): { path: string } {
    const a = this.resolve(rootId, from), b = this.resolve(rootId, to);
    let st: fs.Stats;
    try { st = fs.lstatSync(a.abs); } catch { throw coded('That no longer exists.', 'NOT_FOUND'); }
    if (st.isSymbolicLink() || !st.isFile() && !st.isDirectory()) throw coded('Only ordinary files and folders can be renamed here.', 'BAD_REQUEST');
    const why = this.changeReason(a, st.isDirectory()) ?? this.changeReason(b, st.isDirectory());
    if (why) throw coded(why, 'READ_ONLY');
    if (a.abs === b.abs) throw coded('That is already its name.', 'BAD_REQUEST');
    if (st.isDirectory() && isInside(a.abs, b.abs)) throw coded('A folder cannot move inside itself.', 'BAD_REQUEST');
    // A different spelling of the same path (a case-only rename) is the one existing target allowed.
    if (fs.existsSync(b.abs) && a.abs.toLowerCase() !== b.abs.toLowerCase()) throw coded('A file or folder already uses this name. Choose another name.', 'CONFLICT', { current: { exists: true } });
    if (!fs.existsSync(path.dirname(b.abs)) || !fs.statSync(path.dirname(b.abs)).isDirectory()) throw coded('Its new folder does not exist.', 'NOT_FOUND');
    try { fs.renameSync(a.abs, b.abs); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw coded(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? 'Windows would not move it (another program may have it open). Nothing was changed.' : `It could not be renamed (${code ?? (err as Error).message}).`, 'UNAVAILABLE');
    }
    return { path: this.resolve(rootId, b.rel).rel };
  }

  /**
   * Moves a file or folder to Agentic OS's own recycle folder (<data>/recycled/<time>-<id>/<name>), never a permanent
   * delete: it can be put back by hand, and the record says where it came from. The vault's protected folders, read-only
   * roots and refused paths stay refused.
   */
  recycle(rootId: unknown, rel: unknown): { recycledTo: string } {
    const r = this.resolve(rootId, rel);
    let st: fs.Stats;
    try { st = fs.lstatSync(r.abs); } catch { throw coded('That no longer exists.', 'NOT_FOUND'); }
    if (st.isSymbolicLink() || !st.isFile() && !st.isDirectory()) throw coded('Only ordinary files and folders can be recycled here.', 'BAD_REQUEST');
    const why = this.changeReason(r, st.isDirectory());
    if (why) throw coded(why, 'READ_ONLY');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-'), dir = path.join(this.deps.config.dataDir, 'recycled', `${stamp}-${randomBytes(3).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'origin.json'), JSON.stringify({ root: r.root.id, rootPath: r.root.path, path: r.rel, kind: st.isDirectory() ? 'dir' : 'file', at: new Date().toISOString() }, null, 2));
    const target = path.join(dir, path.basename(r.abs));
    try { fs.renameSync(r.abs, target); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Another drive: copy, then remove the original only after the copy is complete.
      if (code === 'EXDEV') { fs.cpSync(r.abs, target, { recursive: true, errorOnExist: true, force: false }); fs.rmSync(r.abs, { recursive: true }); }
      else { fs.rmSync(dir, { recursive: true, force: true }); throw coded(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? 'Windows would not move it (another program may have it open). Nothing was changed.' : `It could not be recycled (${code ?? (err as Error).message}).`, 'UNAVAILABLE'); }
    }
    return { recycledTo: target };
  }

  /** A media file's bytes for the Media panel (images, audio, video, 3D models, PDFs), bounded. */
  media(rootId: unknown, rel: unknown): { abs: string; type: string; size: number; name: string; mtimeMs: number } {
    const r = this.resolve(rootId, rel);
    const ext = path.extname(r.abs).toLowerCase();
    const type = MEDIA_TYPES[ext];
    if (!type) throw coded('That kind of file is not shown in the Media panel.', 'UNSUPPORTED');
    const limit = PREVIEW_EXTS.has(ext) && this.deps.previews?.() !== false ? FILE_LIMITS.previewBytes : FILE_LIMITS.mediaBytes;
    let st: fs.Stats;
    try {
      st = fs.statSync(r.abs);
    } catch {
      throw coded('That file no longer exists.', 'NOT_FOUND');
    }
    if (!st.isFile()) throw coded('That is not a file.', 'BAD_REQUEST');
    if (st.size > limit) throw coded(`That file is larger than ${limit / 1024 / 1024} MB.`, 'TOO_LARGE');
    return { abs: r.abs, type, size: st.size, name: path.basename(r.abs), mtimeMs: Math.round(st.mtimeMs) };
  }

  /** Files whose names contain `q`, under a folder (bounded; skips .git, node_modules and the app's data). */
  find(rootId: unknown, rel: unknown, q: string): { results: Array<{ path: string; name: string }>; truncated: boolean } {
    const r = this.resolve(rootId, rel);
    const needle = q.trim().toLowerCase();
    if (needle.length < 2) return { results: [], truncated: false };
    const results: Array<{ path: string; name: string }> = [];
    const stack = [r.abs];
    let seen = 0;
    const skip = new Set(['.git', 'node_modules', 'dist', '.vite', '.obsidian', '.trash']);
    while (stack.length && results.length < FILE_LIMITS.findResults && seen < FILE_LIMITS.findFiles) {
      const dir = stack.pop()!;
      let ents: fs.Dirent[] = [];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of ents) {
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (skip.has(e.name.toLowerCase())) continue;
          if (this.blockedReason(r.root, abs, path.relative(r.root.path, abs).split(path.sep))) continue;
          stack.push(abs);
        } else if (e.isFile()) {
          seen++;
          if (!e.name.toLowerCase().includes(needle)) continue;
          if (looksLikeSecretPath(abs)) continue;
          results.push({ path: path.relative(r.root.path, abs).split(path.sep).join('/'), name: e.name });
          if (results.length >= FILE_LIMITS.findResults) break;
        }
      }
    }
    return { results, truncated: results.length >= FILE_LIMITS.findResults || seen >= FILE_LIMITS.findFiles };
  }
}

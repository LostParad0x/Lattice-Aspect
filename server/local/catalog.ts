import fs from 'node:fs';
import path from 'node:path';
import { SHIPPED_CATALOG } from './catalog-shipped.js';
import { coded } from '../lib/http.js';
import { writeDurable } from '../orchestration/store.js';
import { isBareFileName, judgeCatalog, linkCatalog, validateCatalogFile, type Catalog, type CatalogFileAdded, type CatalogFileInfo, type CatalogOrigin, type CatalogReport, type CatalogView } from '../../shared/local-catalog.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';

/**
 * The local models catalog as the service reads it (cockpit plan C1, 2026-11-21; shared/local-catalog.ts says the format,
 * docs/LOCAL-MODELS.md §14). The shipped entries, then every *.json directly inside <dataDir>/local-catalog/: not
 * recursive, never following a link (the folder itself included), at most 50 files of at most 1 MiB each, in name order.
 * A file over a limit, unreadable or not JSON is a problem, never an error. Kept 15 s, as the model library is.
 *
 * It starts nothing and reads no hardware: the verdicts use the reading the hardware profiler already holds, or none.
 *
 * The one writer (cockpit plan C6, 2026-11-22; docs/LOCAL-MODELS.md §18): addFile writes a new file into the folder, only
 * when its name is a bare *.json name not taken yet and its content is a catalog file that validates with no problem at
 * all, at most 1 MiB; removeFile deletes one plain file directly in the folder, never a link. The folder is made when a
 * file is added and it is missing. Nothing else is ever written or changed there, and a file is never edited in place:
 * the owner's own files stay theirs.
 */

export const CATALOG_DIR = 'local-catalog';
export const CATALOG_MAX_FILES = 50, CATALOG_MAX_BYTES = 1024 * 1024;
const CACHE_MS = 15_000;
/** A byte-order mark at the start, which Notepad may write: not part of the JSON. */
const LEADING_BOM = new RegExp(`^${String.fromCharCode(0xfeff)}`);

export interface LocalCatalogOptions {
  dataDir: string;
  /** The shipped entries (tests pass their own). */
  shipped?: unknown;
  now?: () => number;
}

/** One file, read whole only when it is no larger than the cap (a file growing meanwhile is still caught). */
function readCapped(file: string): { text: string } | { tooBig: true } {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(CATALOG_MAX_BYTES + 1), n = fs.readSync(fd, buf, 0, buf.length, 0);
    return n > CATALOG_MAX_BYTES ? { tooBig: true } : { text: buf.subarray(0, n).toString('utf8').replace(LEADING_BOM, '') };
  } finally { fs.closeSync(fd); }
}

const lstatOf = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
const entriesOf = (c: Catalog) => c.engines.length + c.models.length + c.profiles.length;

export class LocalCatalog {
  private cached?: { at: number; catalog: CatalogView; problems: string[]; files: CatalogFileInfo[] };
  constructor(private readonly opts: LocalCatalogOptions) {}

  private now() { return this.opts.now?.() ?? Date.now(); }
  folder(): string { return path.join(this.opts.dataDir, CATALOG_DIR); }

  /** The user's files: each one's catalog, and the problems of the folder and of each file (named by file). */
  private userParts(): { parts: Array<{ origin: CatalogOrigin; source: string; catalog: Catalog }>; problems: string[]; files: CatalogFileInfo[] } {
    const dir = this.folder(), parts: Array<{ origin: CatalogOrigin; source: string; catalog: Catalog }> = [], problems: string[] = [], files: CatalogFileInfo[] = [];
    let top: fs.Stats;
    try { top = fs.lstatSync(dir); } catch { return { parts, problems, files }; }
    if (top.isSymbolicLink()) return { parts, problems: [`${dir} is a link; the catalog does not follow links, so no file in it is read.`], files };
    if (!top.isDirectory()) return { parts, problems: [`${dir} is not a folder, so no catalog file is read.`], files };
    let names: string[];
    try { names = fs.readdirSync(dir); } catch (error) { return { parts, problems: [`${dir} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`], files }; }
    const json = names.filter(n => /\.json$/i.test(n)).sort((a, b) => a.localeCompare(b, 'en'));
    if (json.length > CATALOG_MAX_FILES) problems.push(`${json.length} catalog files are in the folder; only the first ${CATALOG_MAX_FILES} by name are read, so ${json.slice(CATALOG_MAX_FILES).join(', ').slice(0, 300)} ${json.length - CATALOG_MAX_FILES === 1 ? 'is' : 'are'} not.`);
    for (const name of json.slice(0, CATALOG_MAX_FILES)) {
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink()) { problems.push(`${name}: it is a link; the catalog does not follow links, so it is not read.`); continue; }
        if (st.isDirectory()) { problems.push(`${name}: it is a folder; only files directly inside the catalog folder are read.`); continue; }
        if (!st.isFile()) { problems.push(`${name}: it is not a plain file, so it is not read.`); continue; }
        const info: CatalogFileInfo = { name, entries: 0 };
        files.push(info);
        if (st.size > CATALOG_MAX_BYTES) { problems.push(`${name}: it is larger than 1 MiB, so it is not read.`); continue; }
        const read = readCapped(file);
        if ('tooBig' in read) { problems.push(`${name}: it is larger than 1 MiB, so it is not read.`); continue; }
        let raw: unknown;
        try { raw = JSON.parse(read.text); } catch { problems.push(`${name}: it is not valid JSON, so nothing in it is used.`); continue; }
        const { catalog, problems: own } = validateCatalogFile(raw, 'user');
        problems.push(...own.map(p => `${name}: ${p}`));
        info.entries = entriesOf(catalog);
        parts.push({ origin: 'user', source: name, catalog });
      } catch (error) { problems.push(`${name}: it could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`); }
    }
    return { parts, problems, files };
  }

  private load(): NonNullable<LocalCatalog['cached']> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached;
    const shipped = validateCatalogFile(this.opts.shipped ?? SHIPPED_CATALOG, 'shipped');
    const user = this.userParts();
    const linked = linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: shipped.catalog }, ...user.parts]);
    const problems = [...shipped.problems.map(p => `The shipped catalog: ${p}`), ...user.problems, ...linked.problems];
    this.cached = { at: this.now(), catalog: linked.catalog, problems, files: user.files };
    return this.cached;
  }

  /** The merged catalog and every problem; kept 15 s. */
  read(): { catalog: CatalogView; problems: string[] } {
    const { catalog, problems } = this.load();
    return { catalog, problems };
  }

  /** What GET /api/local/catalog answers: the catalog with each engine's and profile's verdict against the hardware reading
   * given (the one already held, never a new one), the problems, the folder and the user's files. */
  report(hardware: HardwareProfile | null): CatalogReport {
    const { catalog, problems, files } = this.load();
    return { catalog: judgeCatalog(catalog, hardware), problems, folder: this.folder(), files, hardwareAt: hardware?.at ?? null };
  }

  // ------------------------------------------------------------------------------------------------ the one writer (C6)

  /** The folder as a place to write: absent (made on the first add) or a plain folder, never a link. */
  private writableFolder(): string {
    const dir = this.folder(), st = lstatOf(dir);
    if (st?.isSymbolicLink()) throw coded(`${dir} is a link; Lattice Aspect does not write through links, so nothing was written.`, 'CONFLICT');
    if (st && !st.isDirectory()) throw coded(`${dir} is not a folder, so nothing was written.`, 'CONFLICT');
    return dir;
  }

  /** A name the writer takes: a bare *.json file name by the catalog's own rule. */
  private fileName(raw: unknown): string {
    if (!isBareFileName(raw) || !/\.json$/i.test(raw) || raw.length < 6) throw coded('The file name must be a bare .json file name (letters, digits, dots, dashes, underscores, plus), with no folder.', 'BAD_REQUEST');
    return raw;
  }

  /**
   * Add a catalog file of the owner's: written only when the name is free and the content (the file's text, at most 1 MiB)
   * is one JSON object that validates as a user's catalog file with no problem at all. With problems nothing is written and
   * they are the answer; a name taken, a bad name or an oversize file is refused as an error.
   */
  addFile(rawName: unknown, content: unknown): CatalogFileAdded {
    const name = this.fileName(rawName);
    if (typeof content !== 'string') throw coded('Send the file\'s text as content.', 'BAD_REQUEST');
    if (Buffer.byteLength(content, 'utf8') > CATALOG_MAX_BYTES) throw coded(`${name} is larger than 1 MiB, so it was not added.`, 'TOO_LARGE');
    const dir = this.writableFolder(), file = path.join(dir, name);
    const taken = () => lstatOf(file) || (fs.existsSync(dir) && fs.readdirSync(dir).some(n => n.toLowerCase() === name.toLowerCase()));
    if (taken()) throw coded(`${name} is in the catalog folder already. Remove it first, or give the new file another name: a file there is never replaced.`, 'CONFLICT');
    const text = content.replace(LEADING_BOM, '');
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { name, written: false, entries: 0, problems: ['It is not valid JSON, so nothing was written.'] }; }
    const { catalog, problems } = validateCatalogFile(raw, 'user');
    if (!problems.length && !entriesOf(catalog)) problems.push('It holds no engine, model or profile, so nothing was written.');
    if (problems.length) return { name, written: false, entries: 0, problems };
    fs.mkdirSync(dir, { recursive: true });
    if (taken()) throw coded(`${name} is in the catalog folder already. Remove it first, or give the new file another name: a file there is never replaced.`, 'CONFLICT');
    writeDurable(file, text);
    this.cached = undefined;
    return { name, written: true, entries: entriesOf(catalog), problems: [] };
  }

  /** Remove one of the owner's catalog files: a plain file directly in the folder, never a link and never anything else. */
  removeFile(rawName: unknown): { removed: string } {
    const name = this.fileName(rawName);
    const dir = this.writableFolder(), file = path.join(dir, name), st = lstatOf(file);
    if (!st) throw coded(`There is no ${name} in the catalog folder.`, 'NOT_FOUND');
    if (st.isSymbolicLink()) throw coded(`${name} is a link; Lattice Aspect removes only plain files there, so nothing was removed.`, 'CONFLICT');
    if (!st.isFile()) throw coded(`${name} is not a plain file, so nothing was removed.`, 'CONFLICT');
    fs.rmSync(file);
    this.cached = undefined;
    return { removed: name };
  }
}

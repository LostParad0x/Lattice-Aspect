import { z } from 'zod/v3';
import { ISSUE_LIMITS, issueCreateSchema, type IssuePriority, type IssueType } from './issues.js';

/**
 * Importing new issues from a file (2026-11-20; docs/issues/MAINTAINERS.md "Importing issues from a file"). A backlog put
 * together outside the app (by an agent session that cannot write into the running app, or by hand) is put on the Issues
 * board by the owner in one step, after a preview. Our own versioned format, in a UTF-8 JSON file named by convention
 * `*.aos-issues.json`:
 *
 *   { "format": "agentic-os-issues-import", "version": 1,
 *     "project": { "id": "...", "name": "..." },          id or name; the id wins; the dialog may choose another project
 *     "author": "Orion (Claude Code session)",            the claimed author, kept apart from whoever imports it
 *     "note": "how and when this list was compiled",       optional
 *     "issues": [ { "ref": "aos-2026-11-20-001", "title": "...", ...everything else optional } ] }
 *
 * Per issue only `ref` (the author's stable id for the item, unique in the file) and `title` are required. `type`,
 * `priority`, `status` (inbox, backlog or ready only), `labels`, `description`, `expected`, `actual`, `repro`,
 * `acceptance` and `releaseNote` take issueCreateSchema's defaults and limits; `source` (where the item came from) is kept
 * on the issue's origin record. Any other field is ignored and listed as ignored, never an error: an import asserts no
 * verification, build, install or running state, and a field claiming one is simply not read.
 *
 * `blockedBy` (2026-11-21, the owner: "Build the link action now"; still version 1, so an older build lists it as ignored and
 * files the issues unlinked): at most 10 refs of other items in the same file, never an issue key and never the item's own
 * ref; one that names no item in the file makes the item invalid. A file whose valid items name more than 200 entries in
 * all is refused whole. After the creates, each entry becomes a blocked-by link from the item's issue to its blocker's, and
 * an import links only issues it files in the same pass: both must have been filed by that apply or drop-folder pass, so
 * an issue that existed before it (an item already imported, or a ref an invalid item gives) is never linked, and each
 * entry not linked is listed with why. These links are the only change an import makes beyond filing new issues.
 *
 * Limits (ISSUE_IMPORT_LIMITS): a file is at most 2 MB and 500 issues. Past either the file is refused whole, with nothing
 * read. Each item is checked on its own, so one bad item never stops the good ones beside it.
 *
 * This module is pure (the page and the service both use it); the service (server/issues/import-issues.ts) adds what only
 * it knows: which items were imported before, likely duplicates, and the writes.
 */

export const ISSUE_IMPORT_FORMAT = 'agentic-os-issues-import' as const;
export const ISSUE_IMPORT_VERSION = 1;
export const SUPPORTED_ISSUE_IMPORT_VERSIONS: readonly number[] = [1];
/** The file's name by convention (not required: any .json file in the format is read). */
export const ISSUE_IMPORT_SUFFIX = '.aos-issues.json';

export const ISSUE_IMPORT_LIMITS = {
  /** Bytes of one file (UTF-8). */
  fileBytes: 2 * 1024 * 1024,
  /** Issues in one file. */
  issues: 500,
  ref: 80, author: 120, note: 2000, source: 1000, projectName: 200, fileName: 120,
  /** Refs one item's `blockedBy` may name, and `blockedBy` entries all of a file's valid items may name (past it the file
   * is refused whole: each entry is one link, two issue writes and two activity events, in one pass). */
  blockedBy: 10, blockedByPerFile: 200,
  /** Imported refs a project's ledger keeps (one per imported issue; as many as a project keeps issues). */
  ledgerLines: ISSUE_LIMITS.issuesPerProject,
} as const;

export const IMPORT_STATUSES = ['inbox', 'backlog', 'ready'] as const;
/** A ref: 1 to 80 letters, digits or :_.-, starting with a letter or digit. */
export const IMPORT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,79}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;

/** The fields an item may carry; every other field is ignored (and listed). */
export const IMPORT_ITEM_FIELDS = ['ref', 'title', 'type', 'priority', 'status', 'labels', 'description', 'expected', 'actual', 'repro', 'acceptance', 'releaseNote', 'source', 'blockedBy'] as const;
const HEAD_FIELDS = ['format', 'version', 'project', 'author', 'note', 'issues'];

/** One item, with issueCreateSchema's own limits and defaults (picked from it, so the two never drift apart). */
export const importItemSchema = issueCreateSchema
  .pick({ title: true, description: true, type: true, priority: true, labels: true, status: true, expected: true, actual: true, repro: true, acceptance: true, releaseNote: true })
  .extend({
    ref: z.string().regex(IMPORT_REF_RE, 'a ref is 1 to 80 letters, digits or :_.-, starting with a letter or digit'),
    source: z.string().trim().max(ISSUE_IMPORT_LIMITS.source, `longer than ${ISSUE_IMPORT_LIMITS.source} characters`).optional(),
    /** Refs of items in this file that block this one (checked against the file in validateIssueImport). */
    blockedBy: z.array(z.string().regex(IMPORT_REF_RE, 'a ref is 1 to 80 letters, digits or :_.-, starting with a letter or digit')).max(ISSUE_IMPORT_LIMITS.blockedBy).optional(),
  })
  .strip();
export type ImportIssue = z.infer<typeof importItemSchema>;

export interface ImportProjectCandidate { projectId: string; name: string; registered: boolean; archived: boolean }
export interface ImportProjectChoice {
  projectId: string; name: string;
  /** How it was chosen: the dialog's own choice, the file's id, or the file's name. */
  how: 'chosen' | 'id' | 'name';
  /** What to know about the choice (the file names another project; its id is not registered here and its name matched). */
  notes: string[];
}
export interface ImportItemResult {
  index: number; ref?: string; title?: string;
  /** The item as it would be filed (defaults applied), when it is valid. */
  issue?: ImportIssue;
  /** Why it cannot be imported (empty when valid). */
  problems: string[];
  /** Fields of the item that are not read. */
  ignored: string[];
  /** What to know that does not stop it (the same title twice in this file). */
  warnings: string[];
}
export interface IssueImportValidation {
  /** The file's own problems: when any, nothing was read (no head, no items). */
  problems: string[];
  head?: { version: number; project: { id?: string; name?: string }; author?: string; note?: string; ignored: string[] };
  /** The project the issues go to, when one is resolved. */
  project?: ImportProjectChoice;
  /** Why no project is resolved (the file's id and name match none, or several, or an archived one). */
  projectProblems: string[];
  items: ImportItemResult[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const fold = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
/** A title as the duplicate check compares it: case, spacing and closing punctuation do not count. */
export const normalizedTitle = (s: string) => fold(s).replace(/[\s.!?…:;,]+$/u, '');

const names = (list: readonly ImportProjectCandidate[]) => {
  const shown = list.slice(0, 12).map((p) => `${p.name} (id ${p.projectId})`).join(', ');
  return list.length > 12 ? `${shown} and ${list.length - 12} more` : shown || 'none';
};

/**
 * The project the file's issues go to. The dialog's own choice wins; then the file's `project.id`; then its `project.name`
 * (matched without regard to case or spacing). Only a registered project that is not archived is chosen. A name that
 * matches none or several, an archived project, or neither id nor name, is a problem that names the candidates.
 */
export function resolveImportProject(file: { id?: string; name?: string }, projects: readonly ImportProjectCandidate[], chosen?: string): { project?: ImportProjectChoice; problems: string[] } {
  const live = projects.filter((p) => p.registered);
  const open = live.filter((p) => !p.archived);
  const fileSays = file.id || file.name ? `the file names ${[file.name ? `"${file.name}"` : '', file.id ? `id ${file.id}` : ''].filter(Boolean).join(', ')}` : 'the file names no project';
  if (chosen) {
    const p = live.find((x) => x.projectId === chosen);
    if (!p) return { problems: [`The project you chose (${chosen}) is not registered in Lattice Aspect.`] };
    if (p.archived) return { problems: [`${p.name} is archived; nothing is imported into it.`] };
    const same = (file.id && file.id === p.projectId) || (!file.id && file.name && fold(file.name) === fold(p.name));
    return { project: { projectId: p.projectId, name: p.name, how: 'chosen', notes: same ? [] : [`You chose ${p.name}; ${fileSays}.`] }, problems: [] };
  }
  const notes: string[] = [];
  if (file.id) {
    const p = live.find((x) => x.projectId === file.id);
    if (p) {
      if (p.archived) return { problems: [`The file's project, ${p.name}, is archived; nothing is imported into it. Choose another project.`] };
      if (file.name && fold(file.name) !== fold(p.name)) notes.push(`The file's project name "${clip(file.name, 80)}" is not ${p.name}'s; its id (${p.projectId}) wins.`);
      return { project: { projectId: p.projectId, name: p.name, how: 'id', notes }, problems: [] };
    }
    if (!file.name) return { problems: [`The file's project id "${clip(file.id, 80)}" is not registered here. Registered projects: ${names(open)}. Choose one.`] };
    notes.push(`The file's project id "${clip(file.id, 80)}" is not registered here; its name matched.`);
  }
  if (file.name) {
    const matches = live.filter((p) => fold(p.name) === fold(file.name!));
    const usable = matches.filter((p) => !p.archived);
    if (usable.length === 1) return { project: { projectId: usable[0]!.projectId, name: usable[0]!.name, how: 'name', notes }, problems: [] };
    if (usable.length > 1) return { problems: [`"${clip(file.name, 80)}" names several projects: ${names(usable)}. Name the project by its id, or choose one.`] };
    if (matches.length) return { problems: [`The file's project, ${matches[0]!.name}, is archived; nothing is imported into it. Choose another project.`] };
    return { problems: [`No registered project is named "${clip(file.name, 80)}"${file.id ? ` or has the id "${clip(file.id, 80)}"` : ''}. Registered projects: ${names(open)}. Choose one.`] };
  }
  return { problems: [`The file names no project ("project": { "id" or "name" }). Registered projects: ${names(open)}. Choose one.`] };
}

/** A zod problem in the import's own words. */
function said(i: z.ZodIssue): string {
  const field = i.path.join('.') || 'item';
  if (i.path[0] === 'status' && i.code === 'invalid_enum_value') return `status "${String(i.received).slice(0, 40)}" cannot be imported: an imported issue lands in Inbox, Backlog or Ready.`;
  if (i.code === 'invalid_enum_value') return `${field}: "${String(i.received).slice(0, 40)}" is not one of ${i.options.join(', ')}.`;
  if (i.code === 'too_big' && i.type === 'string') return `${field}: longer than ${i.maximum} characters.`;
  if (i.code === 'too_big' && i.type === 'array') return `${field}: more than ${i.maximum} entries.`;
  if (i.code === 'invalid_type' && i.received === 'undefined') return `${field}: missing.`;
  if (i.code === 'invalid_type') return `${field}: expected ${i.expected}, not ${i.received}.`;
  return `${field}: ${i.message}`;
}

/**
 * Reads an import file. The file's own problems stop it whole (not JSON, larger than 2 MB, another format, an unsupported
 * version, no issues, more than 500, valid items naming more than 200 `blockedBy` entries in all); every item is otherwise
 * checked on its own and never throws, so one bad item among good
 * ones is listed with its reasons while the others stay importable. `projects` are the registered projects the file's
 * project is resolved against; `chosen` is the dialog's own choice of project, which wins.
 */
export function validateIssueImport(raw: string, projects: readonly ImportProjectCandidate[], opts: { projectId?: string } = {}): IssueImportValidation {
  const empty = (problems: string[]): IssueImportValidation => ({ problems, projectProblems: [], items: [] });
  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > ISSUE_IMPORT_LIMITS.fileBytes) return empty([`The file is ${bytes} bytes; an issue import file is at most ${ISSUE_IMPORT_LIMITS.fileBytes} bytes (2 MB). Nothing was read.`]);
  let data: unknown;
  try { data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); } catch { return empty(['The file is not JSON. Nothing was read.']); }
  if (!isObject(data)) return empty(['The file is not a JSON object. Nothing was read.']);
  if (data.format !== ISSUE_IMPORT_FORMAT) return empty([`This is not a Lattice Aspect issue import file (its "format" is not "${ISSUE_IMPORT_FORMAT}"). Nothing was read.`]);
  if (typeof data.version !== 'number' || !SUPPORTED_ISSUE_IMPORT_VERSIONS.includes(data.version)) return empty([`Unsupported version ${JSON.stringify(data.version)?.slice(0, 20)}; this Lattice Aspect reads version ${SUPPORTED_ISSUE_IMPORT_VERSIONS.join(', ')}. Nothing was read.`]);
  const problems: string[] = [];
  const project: { id?: string; name?: string } = {};
  if (data.project !== undefined) {
    const p = data.project;
    if (!isObject(p)) problems.push('"project" is not an object ({ "id", "name" }).');
    else {
      if (p.id !== undefined) { if (typeof p.id === 'string' && PROJECT_ID_RE.test(p.id)) project.id = p.id; else problems.push('"project.id" is not a project id (letters, digits, _ and -).'); }
      if (p.name !== undefined) { if (typeof p.name === 'string' && p.name.trim() && p.name.length <= ISSUE_IMPORT_LIMITS.projectName) project.name = p.name.trim(); else problems.push(`"project.name" is empty or longer than ${ISSUE_IMPORT_LIMITS.projectName} characters.`); }
    }
  }
  let author: string | undefined;
  if (data.author !== undefined) { if (typeof data.author === 'string' && data.author.trim().length <= ISSUE_IMPORT_LIMITS.author) author = data.author.trim() || undefined; else problems.push(`"author" is not text of at most ${ISSUE_IMPORT_LIMITS.author} characters.`); }
  let note: string | undefined;
  if (data.note !== undefined) { if (typeof data.note === 'string' && data.note.length <= ISSUE_IMPORT_LIMITS.note) note = data.note.trim() || undefined; else problems.push(`"note" is not text of at most ${ISSUE_IMPORT_LIMITS.note} characters.`); }
  if (!Array.isArray(data.issues)) problems.push('The file has no "issues" list.');
  else if (data.issues.length > ISSUE_IMPORT_LIMITS.issues) problems.push(`The file has ${data.issues.length} issues; at most ${ISSUE_IMPORT_LIMITS.issues} are read from one file. Split it.`);
  else if (!data.issues.length) problems.push('The file\'s "issues" list is empty.');
  if (problems.length) return empty([...problems, 'Nothing was read.']);
  const head = { version: data.version, project, ...(author ? { author } : {}), ...(note ? { note } : {}), ignored: Object.keys(data).filter((k) => !HEAD_FIELDS.includes(k)).map((k) => clip(k, 40)) };
  const resolved = resolveImportProject(project, projects, opts.projectId);

  const seenRef = new Map<string, number>(), seenTitle = new Map<string, number>();
  // every ref the file's items give, valid or not: what a `blockedBy` may name (an invalid blocker is said when linking)
  const refsInFile = new Set((data.issues as unknown[]).flatMap((x) => (isObject(x) && typeof x.ref === 'string' ? [x.ref] : [])));
  const items = (data.issues as unknown[]).map((raw, index): ImportItemResult => {
    const out: ImportItemResult = { index, problems: [], ignored: [], warnings: [] };
    if (!isObject(raw)) { out.problems.push('This item is not an object.'); return out; }
    if (typeof raw.ref === 'string') out.ref = raw.ref.slice(0, ISSUE_IMPORT_LIMITS.ref);
    if (typeof raw.title === 'string') out.title = clip(raw.title.trim(), ISSUE_LIMITS.title);
    out.ignored = Object.keys(raw).filter((k) => !(IMPORT_ITEM_FIELDS as readonly string[]).includes(k)).map((k) => clip(k, 40));
    const parsed = importItemSchema.safeParse(raw);
    if (!parsed.success) for (const i of parsed.error.issues.slice(0, 12)) out.problems.push(said(i));
    else {
      const blockers = [...new Set(parsed.data.blockedBy ?? [])];
      out.issue = { ...parsed.data, ...(parsed.data.blockedBy ? { blockedBy: blockers } : {}) };
      for (const b of blockers) {
        if (b === parsed.data.ref) out.problems.push('blockedBy: an item cannot be blocked by itself.');
        else if (!refsInFile.has(b)) out.problems.push(`blockedBy: "${b}" names no item in this file (it takes the refs of other items here, never an issue key).`);
      }
    }
    if (out.ref) {
      const first = seenRef.get(out.ref);
      if (first !== undefined) out.problems.push(`The ref "${out.ref}" is used twice in this file (items ${first + 1} and ${index + 1}); each item needs its own.`);
      else seenRef.set(out.ref, index);
    }
    if (out.problems.length) { delete out.issue; return out; }
    const t = normalizedTitle(out.issue!.title), twin = seenTitle.get(t);
    if (twin !== undefined) out.warnings.push(`Item ${twin + 1} in this file has the same title.`);
    else seenTitle.set(t, index);
    return out;
  });
  // the links one file may ask for, all items together: past it the file is refused whole, as for its other limits
  const asked = items.reduce((n, i) => n + (i.issue?.blockedBy?.length ?? 0), 0);
  if (asked > ISSUE_IMPORT_LIMITS.blockedByPerFile) return empty([`The file's items name ${asked} blockedBy entries; at most ${ISSUE_IMPORT_LIMITS.blockedByPerFile} are read from one file. Split it. Nothing was read.`]);
  return { problems: [], head, ...(resolved.project ? { project: resolved.project } : {}), projectProblems: resolved.problems, items };
}

// ---------------------------------------------------------------- the preview and the outcome (service answers)

/**
 * One item as the preview shows it: `new` (it would be added), `duplicate` (it would be added, and an open issue already has
 * the same title: a soft warning the owner can override), `imported` (this project already has the issue made from this
 * ref: importing it again adds nothing) or `invalid` (with its reasons).
 */
export type ImportFileRowStatus = 'new' | 'duplicate' | 'imported' | 'invalid';
export interface ImportFileRow {
  index: number; ref?: string; title?: string; status: ImportFileRowStatus;
  type?: IssueType; priority?: IssuePriority; issueStatus?: (typeof IMPORT_STATUSES)[number]; labels?: string[];
  description?: string; source?: string;
  problems: string[]; warnings: string[]; ignored: string[];
  /** Open issues with the same title (a likely duplicate). */
  duplicates?: Array<{ issueId: string; key: string; title: string }>;
  /** The issue an earlier import made from this ref, and whether its text has been edited since. */
  existing?: { issueId: string; key: string; edited: boolean; archived: boolean; missing?: boolean; importedAt: string };
  /** An earlier apply of this item was interrupted: applying it finishes the same change. */
  resume?: boolean;
  /** The refs of items in this file that block it (`blockedBy`), when it names any. */
  blockedBy?: string[];
}
/**
 * What an import did with its items' `blockedBy` (2026-11-21): present when a valid item in the file names any. An import
 * links only issues it files in the same pass: a blocked-by link from an item's issue to each blocker's, when both were
 * filed by this pass.
 */
export interface ImportLinks {
  /** Links made in this pass. */
  made: number;
  /** Every entry not linked, with why, from what happened in this pass to the blocked item or its blocker: invalid, not
   * selected, a likely duplicate left for the owner, its create failed, filed by an earlier import, or the service refused
   * the link. `key`: the blocked item's issue, when it has one. At most ISSUE_IMPORT_LIMITS.blockedByPerFile. */
  notMade: Array<{ ref: string; key?: string; blockedBy: string; reason: string }>;
}
export interface ImportFilePreview {
  format: typeof ISSUE_IMPORT_FORMAT; version: number; fileName?: string;
  /** The claimed author (the file's own word) and the principal submitting the import: kept apart. */
  author?: string; note?: string; principal: { id: string; label: string };
  /** What the file itself names, and the project resolved (the dialog's choice, else the file's). */
  fileProject: { id?: string; name?: string };
  project?: ImportProjectChoice; projectProblems: string[];
  /** Fields of the file's head that are not read. */
  ignored: string[];
  provenance: string;
  rows: ImportFileRow[];
  counts: Record<ImportFileRowStatus, number>;
}
export interface ImportFileOutcome {
  projectId: string; projectName: string;
  added: Array<{ ref: string; issueId: string; key: string; resumed?: boolean }>;
  skipped: Array<{ ref?: string; key?: string; reason: string }>;
  failed: Array<{ ref: string; reason: string }>;
  /** Items the owner did not select: left out, not listed one by one. */
  notSelected: number;
  /** The blocking links its items name (`blockedBy`), when any do. */
  links?: ImportLinks;
}

const bodyText = z.string().max(ISSUE_IMPORT_LIMITS.fileBytes + 1024, 'The file is larger than 2 MB. Nothing was read.');
const fileName = z.string().max(400).optional();
export const importFilePreviewSchema = z.object({ text: bodyText, projectId: z.string().regex(PROJECT_ID_RE).optional(), fileName }).strict();
export const importFileApplySchema = z.object({ text: bodyText, projectId: z.string().regex(PROJECT_ID_RE).optional(), fileName, accept: z.array(z.string().max(ISSUE_IMPORT_LIMITS.ref)).max(ISSUE_IMPORT_LIMITS.issues) }).strict();

/** A file name as it is kept: the last path segment, printable, at most 120 characters. */
export function cleanFileName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean ? clip(clean, ISSUE_IMPORT_LIMITS.fileName) : undefined;
}

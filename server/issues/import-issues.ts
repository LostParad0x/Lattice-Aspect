import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { OPEN_STATUSES, issueKey, type Issue, type IssueActor, type IssueCreateInput } from '../../shared/issues.js';
import {
  ISSUE_IMPORT_FORMAT, ISSUE_IMPORT_LIMITS, cleanFileName, normalizedTitle, validateIssueImport,
  type ImportFileOutcome, type ImportFilePreview, type ImportFileRow, type ImportFileRowStatus, type ImportIssue, type ImportLinks, type IssueImportValidation,
} from '../../shared/issue-import.js';
import { DROP_FOLDER_PRINCIPAL } from '../../shared/issues-drop-folder.js';
import type { IssueService } from './service.js';

/**
 * Importing new issues from a file (2026-11-20; shared/issue-import.ts has the format, docs/issues/MAINTAINERS.md
 * "Importing issues from a file" the rules). Validate and preview change nothing; apply creates only the items the owner
 * accepted, each through the domain service's own `create` with an `import` actor: the submitting principal (the owner on
 * the page, or the paired device through the door) as its id and label, the file's author as `claimedAuthor`, kept apart.
 * An import never updates or overwrites an existing issue, never transitions one, attaches nothing and starts nothing; an
 * imported issue lands in the status its item names (inbox, backlog or ready) with no attempt, verification, build or
 * running state of any kind. The one change beyond the creates (2026-11-21, `blockedBy` in shared/issue-import.ts): after
 * them, each item's `blockedBy` becomes a blocked-by link, through the service's own `link` by the same import actor. An
 * import links only issues it files in the same pass: both the blocked item and its blocker must have been filed by this
 * apply or drop-folder pass, so nothing is ever linked to or from an issue that existed before it, and a repeat of a file
 * (every item already imported) links nothing. If the app stops between filing and linking, the next import of that file
 * lists those links as not made, with the reason; they are linked on the board or by an agent. Each link not made is
 * said, with why.
 *
 * Idempotent by project and ref. The service's create key is derived from them (`import-file:<sha256(project, ref)>`), and
 * a ledger per project, data/issues/file-imports/<projectId>.json, keeps one line per imported ref:
 *   pending  written before the create, with the exact input and actor it uses; a crash or timeout after it (with or
 *            without the issue written) is finished by the next apply with that same input, actor and key, so the
 *            service's ledger replays the first create or makes it once, never twice;
 *   done     after the create, with the issue's id and key and a hash of its text then (to say whether it was edited
 *            since). A done ref is "already imported": a repeat of the file adds nothing for it.
 * The ledger is keyed by project and ref only, so the same file imported again through another principal (the page, then
 * the door, or the drop folder) still adds nothing twice. Lines are kept, one per imported issue (bounded as a project's
 * issues are).
 *
 * The issues drop folder (2026-11-20, server/issues/drop-folder.ts) is a second way in to this same import, never a second
 * implementation: `dropped` runs the same validator, preview, ledger and create, with the drop folder itself as the
 * submitting principal (DROP_FOLDER_PRINCIPAL) and the file's author as the claimed author, kept apart. It differs from
 * the dialog in what it accepts on its own: every `new` item, and never a likely duplicate (left for the owner to import by
 * hand, where he can accept it), and in that a whole file that cannot be used is answered, not thrown.
 */
type ImportOrigin = { ref: string; author?: string; source?: string; file?: string; via?: 'drop-folder' };
interface LedgerLine {
  ref: string; state: 'pending' | 'done';
  idempotencyKey: string; actor: IssueActor;
  /** Pending only: the exact create input and origin, so a resume replays rather than conflicts. */
  input?: IssueCreateInput; origin?: ImportOrigin;
  issueId?: string; key?: string; textHash?: string; at: string;
}

/** What the drop folder's import of one file came to (`dropped`). Nothing is thrown for a file that cannot be used. */
export type DroppedImport =
  | { kind: 'refused'; reasons: string[]; author?: string; project?: { id: string; name: string } }
  /** The file's new items would pass what is left of today's limit: nothing was done; it waits, whole. */
  | { kind: 'wait'; fresh: number; room: number; author?: string; project: { id: string; name: string } }
  | {
    kind: 'done'; author?: string; project: { id: string; name: string };
    added: Array<{ ref: string; issueId: string; key: string; resumed?: boolean }>;
    failed: Array<{ ref: string; reason: string }>;
    already: Array<{ ref: string; key: string }>;
    duplicates: Array<{ index: number; ref: string; title: string; of: Array<{ key: string; title: string }> }>;
    invalid: Array<{ index: number; ref?: string; title?: string; reasons: string[] }>;
    ignored: { head: string[]; items: number };
    /** The blocking links its items name (`blockedBy`), when any do. */
    links?: ImportLinks;
  };

const memo = new WeakMap<IssueService, IssueFileImports>();
/** The file imports of a service (one per service instance). */
export function fileImportsFor(svc: IssueService): IssueFileImports { let b = memo.get(svc); if (!b) { b = new IssueFileImports(svc); memo.set(svc, b); } return b; }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** The text an owner edits: what "edited since it was imported" compares. */
const textHash = (i: Pick<Issue, 'title' | 'description' | 'labels' | 'details' | 'releaseNote'>) => sha(canonical({ title: i.title, description: i.description, labels: i.labels, details: i.details, releaseNote: i.releaseNote ?? null })).slice(0, 32);
/** The service's create key for an item: derived from the project and the ref alone. */
export const importKeyFor = (projectId: string, ref: string) => `import-file:${sha(`${projectId}\n${ref}`).slice(0, 40)}`;

export class IssueFileImports {
  private readonly dir: string;
  constructor(private readonly svc: IssueService) { this.dir = path.join(svc.store.dir, 'file-imports'); }

  // ---------------------------------------------------------------- the ledger

  private file(projectId: string) { return path.join(this.dir, `${projectId}.json`); }
  ledger(projectId: string): Map<string, LedgerLine> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(projectId), 'utf8')) as { lines?: LedgerLine[] };
      return new Map((Array.isArray(raw?.lines) ? raw.lines : []).filter((l) => l && typeof l.ref === 'string').map((l) => [l.ref, l]));
    } catch { return new Map(); }
  }
  private write(projectId: string, lines: Map<string, LedgerLine>) {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.file(projectId), { version: 1, projectId, lines: [...lines.values()] });
  }

  // ---------------------------------------------------------------- access

  /** Who may import: the owner, on the page or a paired device. Agents, assistants and imports are refused. */
  private access(actor: IssueActor) {
    if (actor.kind !== 'owner') throw coded('Only the owner imports issues from a file.', 'FORBIDDEN');
  }
  private candidates() { return this.svc.projects().map((p) => ({ projectId: p.projectId, name: p.name, registered: p.registered, archived: p.archived })); }
  private importActor(principal: IssueActor, author: string | undefined): IssueActor {
    return { kind: 'import', id: principal.id, label: `${principal.label} (importing issues from a file)`, via: 'import', ...(author ? { claimedAuthor: { label: clip(author, ISSUE_IMPORT_LIMITS.author) } } : {}) };
  }

  // ---------------------------------------------------------------- preview

  private validate(text: string, chosen: string | undefined): IssueImportValidation {
    const v = validateIssueImport(text, this.candidates(), chosen ? { projectId: chosen } : {});
    if (v.problems.length) throw coded(`This file cannot be imported. ${v.problems.join(' ')}`, 'BAD_REQUEST', { issues: v.problems });
    return v;
  }

  /**
   * What importing this file would do, item by item: new, likely duplicate (still importable), already imported (the
   * issue it made, and whether its text was edited since), or invalid with its reasons. Changes nothing.
   */
  preview(text: string, opts: { projectId?: string; fileName?: string }, actor: IssueActor): ImportFilePreview {
    this.access(actor);
    return this.previewOf(this.validate(text, opts.projectId), opts, actor);
  }

  private previewOf(v: IssueImportValidation, opts: { fileName?: string }, actor: IssueActor): ImportFilePreview {
    const head = v.head!, projectId = v.project?.projectId;
    const ledger = projectId ? this.ledger(projectId) : new Map<string, LedgerLine>();
    // open issues by their normalized title, for the soft duplicate warning
    const open = new Map<string, Array<{ issueId: string; key: string; title: string }>>();
    if (projectId && this.svc.store.meta(projectId)) {
      const prefix = this.svc.store.meta(projectId)!.prefix;
      for (const e of this.svc.store.index(projectId).values()) {
        if (e.archived || !OPEN_STATUSES.includes(e.status)) continue;
        const t = normalizedTitle(e.title), list = open.get(t) ?? [];
        list.push({ issueId: e.id, key: issueKey(prefix, e.number), title: e.title });
        open.set(t, list);
      }
    }
    const rows = v.items.map((item): ImportFileRow => {
      const row: ImportFileRow = { index: item.index, ...(item.ref ? { ref: item.ref } : {}), ...(item.title ? { title: item.title } : {}), status: 'invalid', problems: [...item.problems], warnings: [...item.warnings], ignored: item.ignored };
      const i = item.issue;
      if (!i) return row;
      Object.assign(row, { title: i.title, type: i.type, priority: i.priority, issueStatus: i.status, labels: i.labels, ...(i.description ? { description: clip(i.description, 400) } : {}), ...(i.source ? { source: clip(i.source, 300) } : {}), ...(i.blockedBy?.length ? { blockedBy: i.blockedBy } : {}) });
      const line = ledger.get(i.ref);
      if (line?.state === 'done') {
        let current: Issue | undefined;
        try { current = this.svc.get(projectId!, line.issueId!); } catch { current = undefined; }
        row.status = 'imported';
        row.existing = { issueId: line.issueId!, key: current ? this.svc.keyOf(current) : line.key!, edited: !!current && textHash(current) !== line.textHash, archived: !!current?.archived, ...(current ? {} : { missing: true }), importedAt: line.at };
        return row;
      }
      if (line?.state === 'pending') { row.resume = true; row.warnings.push('An earlier import of this item was interrupted. Importing it finishes that one change; nothing is added twice.'); }
      const twins = open.get(normalizedTitle(i.title));
      row.status = twins?.length && !line ? 'duplicate' : 'new';
      if (row.status === 'duplicate') {
        row.duplicates = twins!.slice(0, 5);
        row.warnings.push(`Looks like ${twins!.slice(0, 3).map((t) => t.key).join(', ')}${twins!.length > 3 ? ` and ${twins!.length - 3} more` : ''}: an open issue with the same title. It is still imported if you select it.`);
      }
      return row;
    });
    const counts: Record<ImportFileRowStatus, number> = { new: 0, duplicate: 0, imported: 0, invalid: 0 };
    for (const r of rows) counts[r.status]++;
    const file = cleanFileName(opts.fileName);
    return {
      format: ISSUE_IMPORT_FORMAT, version: head.version, ...(file ? { fileName: file } : {}),
      ...(head.author ? { author: head.author } : {}), ...(head.note ? { note: head.note } : {}), principal: { id: actor.id, label: actor.label },
      fileProject: head.project, ...(v.project ? { project: v.project } : {}), projectProblems: v.projectProblems, ignored: head.ignored,
      provenance: `Submitted by ${actor.label}; written (as the file says) by ${head.author ?? 'nobody it names'}. Each issue is filed as imported from this file, in the status its item names. Nothing is verified, built, installed or started; the only links made are the blocking links its items name (blockedBy), and an import links only issues it files in the same pass.`,
      rows, counts,
    };
  }

  // ---------------------------------------------------------------- apply

  /**
   * Creates the accepted items (by ref) that are new or likely duplicates, in the file's order. Access, the file and the
   * whole preview are worked out again first: the page's copy is never trusted. Already imported and invalid items are
   * skipped with the reason; items not accepted are left out. Then the blocking links the items name (linkBlockers),
   * between the items this apply filed only.
   */
  apply(text: string, opts: { projectId?: string; fileName?: string; accept: readonly string[] }, actor: IssueActor): ImportFileOutcome & { preview: ImportFilePreview } {
    this.access(actor);
    const v = this.validate(text, opts.projectId);
    if (!v.project) throw coded(`Choose the project these issues go to. ${v.projectProblems.join(' ')} Nothing was imported.`, 'BAD_REQUEST', { issues: v.projectProblems });
    const project = v.project, projectId = project.projectId;
    const summary = this.svc.projects().find((p) => p.projectId === projectId);
    if (!summary?.registered || summary.archived) throw coded(`${project.name} is archived or no longer registered. Nothing was imported.`, 'CONFLICT');
    const preview = this.previewOf(v, opts, actor);
    const accept = new Set(opts.accept);
    const out: ImportFileOutcome = { projectId, projectName: project.name, added: [], skipped: [], failed: [], notSelected: 0 };
    const items = new Map(v.items.filter((i) => i.issue).map((i) => [i.issue!.ref, i.issue!]));
    const file = cleanFileName(opts.fileName);
    const ledger = this.ledger(projectId);
    const seen = new Set<string>();
    for (const row of preview.rows) {
      if (!row.ref || !accept.has(row.ref)) { out.notSelected++; continue; }
      // a ref used twice in the file: the first is the item, the second is listed as invalid in the preview
      if (seen.has(row.ref)) continue;
      seen.add(row.ref);
      if (row.status === 'invalid') { out.skipped.push({ ref: row.ref, reason: `Not imported: ${row.problems.join(' ')}` }); continue; }
      if (row.status === 'imported') { out.skipped.push({ ref: row.ref, key: row.existing!.key, reason: `Already imported as ${row.existing!.key}${row.existing!.edited ? ' (edited since)' : ''}; nothing was added.` }); continue; }
      const r = this.applyOne(projectId, ledger, items.get(row.ref)!, v.head!.author, file, this.importActor(actor, v.head!.author));
      if (r.ok) out.added.push({ ref: row.ref, issueId: r.issue.id, key: this.svc.keyOf(r.issue), ...(row.resume ? { resumed: true } : {}) });
      else out.failed.push({ ref: row.ref, reason: r.reason });
    }
    for (const ref of accept) if (!seen.has(ref)) out.skipped.push({ ref: clip(ref, ISSUE_IMPORT_LIMITS.ref), reason: 'There is no item with that ref in this file.' });
    const iActor = this.importActor(actor, v.head!.author);
    const links = this.linkBlockers(projectId, preview.rows, items, { added: out.added, failed: out.failed, drop: false }, iActor);
    if (links) out.links = links;
    if (out.added.length) {
      this.svc.store.appendActivity({ id: newId('act'), at: new Date().toISOString(), projectId, actor: { kind: iActor.kind, id: iActor.id, label: iActor.label, via: iActor.via, ...(iActor.claimedAuthor ? { claimedAuthor: iActor.claimedAuthor } : {}) }, op: 'issues.import-file', refs: {}, text: clip(`${actor.label} imported ${out.added.length} issue(s) from ${file ? `the file ${file}` : 'a file'} (written by ${v.head!.author ?? 'nobody it names'}, as the file says): ${out.added.map((a) => a.key).join(', ')}.${links?.made ? ` ${links.made} blocking link(s) made between them.` : ''} Nothing was verified, built or started.`, 600) });
    }
    return { ...out, preview: this.previewOf(this.validate(text, opts.projectId), opts, actor) };
  }

  // ---------------------------------------------------------------- the drop folder's way in

  /** The import actor of every issue the drop folder files: the channel as the principal, the file's author a claim. */
  private dropActor(author: string | undefined): IssueActor {
    return { kind: 'import', id: DROP_FOLDER_PRINCIPAL.id, label: DROP_FOLDER_PRINCIPAL.label, via: 'import', ...(author ? { claimedAuthor: { label: clip(author, ISSUE_IMPORT_LIMITS.author) } } : {}) };
  }

  /**
   * One file the issues drop folder read (server/issues/drop-folder.ts). The same validation, preview, ledger and create as
   * `apply`, without the owner's selection: every `new` item is filed, in the file's order (an item an interrupted import
   * left pending is finished, never filed twice); an item already imported for this project and ref is skipped with its
   * key; a likely duplicate (an open issue with the same normalized title) is NOT filed, and named with what it looks like,
   * so the owner can import the file by hand to accept it; an invalid item is listed with its reasons while the valid ones
   * beside it still go in. A whole file that cannot be used (not JSON, another format or version, too large, a project that
   * resolves to none or several, an archived or unregistered project) is refused with the reasons and changes nothing.
   * `room`: how many issues today's limit still allows; a file whose new items are more waits, whole, and nothing is done.
   * `afterItem` (tests): called after each item is filed and recorded, to stand for a crash between two creates.
   * Then the blocking links the items name (linkBlockers), as `apply` makes them. Nothing else is ever updated, transitioned,
   * linked, attached or started.
   */
  dropped(text: string, opts: { fileName?: string; room?: number; afterItem?: (ref: string) => void } = {}): DroppedImport {
    const v = validateIssueImport(text, this.candidates());
    const author = v.head?.author;
    if (v.problems.length) return { kind: 'refused', reasons: v.problems, ...(author ? { author } : {}) };
    if (!v.project) return { kind: 'refused', reasons: [...v.projectProblems.map((p) => p.replace(/ Choose (one|another project)\.$/, ''))], ...(author ? { author } : {}) };
    const projectId = v.project.projectId, project = { id: projectId, name: v.project.name };
    const summary = this.svc.projects().find((p) => p.projectId === projectId);
    if (!summary?.registered || summary.archived) return { kind: 'refused', reasons: [`${v.project.name} is archived or no longer registered; nothing is filed into it.`], ...(author ? { author } : {}), project };
    const actor = this.dropActor(author);
    const preview = this.previewOf(v, opts, actor);
    const fresh = preview.rows.filter((r) => r.status === 'new' && r.ref);
    if (opts.room !== undefined && fresh.length > opts.room) return { kind: 'wait', fresh: fresh.length, room: Math.max(0, opts.room), ...(author ? { author } : {}), project };
    const items = new Map(v.items.filter((i) => i.issue).map((i) => [i.issue!.ref, i.issue!]));
    const file = cleanFileName(opts.fileName);
    const ledger = this.ledger(projectId);
    const out: Extract<DroppedImport, { kind: 'done' }> = {
      kind: 'done', ...(author ? { author } : {}), project, added: [], failed: [],
      already: preview.rows.filter((r) => r.status === 'imported').map((r) => ({ ref: r.ref!, key: r.existing!.key })),
      duplicates: preview.rows.filter((r) => r.status === 'duplicate').map((r) => ({ index: r.index, ref: r.ref!, title: r.title ?? '', of: (r.duplicates ?? []).map((d) => ({ key: d.key, title: clip(d.title, 200) })) })),
      invalid: preview.rows.filter((r) => r.status === 'invalid').map((r) => ({ index: r.index, ...(r.ref ? { ref: r.ref } : {}), ...(r.title ? { title: r.title } : {}), reasons: r.problems })),
      ignored: { head: preview.ignored, items: preview.rows.filter((r) => r.ignored.length).length },
    };
    const seen = new Set<string>();
    for (const row of fresh) {
      if (seen.has(row.ref!)) continue;
      seen.add(row.ref!);
      const r = this.applyOne(projectId, ledger, items.get(row.ref!)!, author, file, actor, { via: 'drop-folder' });
      if (r.ok) { out.added.push({ ref: row.ref!, issueId: r.issue.id, key: this.svc.keyOf(r.issue), ...(row.resume ? { resumed: true } : {}) }); opts.afterItem?.(row.ref!); }
      else out.failed.push({ ref: row.ref!, reason: r.reason });
    }
    const links = this.linkBlockers(projectId, preview.rows, items, { added: out.added, failed: out.failed, drop: true }, actor);
    if (links) out.links = links;
    if (out.added.length) {
      this.svc.store.appendActivity({ id: newId('act'), at: new Date().toISOString(), projectId, actor: { kind: actor.kind, id: actor.id, label: actor.label, via: actor.via, ...(actor.claimedAuthor ? { claimedAuthor: actor.claimedAuthor } : {}) }, op: 'issues.import-file', refs: {}, text: clip(`The issues drop folder filed ${out.added.length} issue(s) from ${file ? `the file ${file}` : 'a file'} (written by ${author ?? 'nobody it names'}, as the file says): ${out.added.map((a) => a.key).join(', ')}.${out.duplicates.length ? ` ${out.duplicates.length} likely duplicate(s) were left for the owner.` : ''}${links?.made ? ` ${links.made} blocking link(s) made between them.` : ''} Nothing was verified, built or started.`, 600) });
    }
    return out;
  }

  /**
   * The blocking links the file's items name (`blockedBy`), after its creates. An import links only issues it files in the
   * same pass: a link is made, through the service's `link` by the import's actor, only when both the blocked item and its
   * blocker were filed by this pass (an interrupted create finished now counts); nothing is ever linked to or from an issue
   * that existed before it, so a ref of an earlier import (already imported, or named by an invalid stub) links nothing.
   * Every entry that does not become a link is listed with why, decided now, after the creates, from what happened in this
   * pass to the item that owns the ref (the first with it): invalid, not selected, left for the owner as a likely
   * duplicate, its create failed, or filed by an earlier import. The file's limits bound the entries (at most
   * ISSUE_IMPORT_LIMITS.blockedByPerFile). Undefined when no valid item names any.
   */
  private linkBlockers(projectId: string, rows: readonly ImportFileRow[], items: Map<string, ImportIssue>, pass: { added: ImportFileOutcome['added']; failed: ImportFileOutcome['failed']; drop: boolean }, actor: IssueActor): ImportLinks | undefined {
    const asking = [...items.values()].filter((i) => i.blockedBy?.length);
    if (!asking.length) return undefined;
    const filed = new Map(pass.added.map((a) => [a.ref, a])), failed = new Map(pass.failed.map((x) => [x.ref, x.reason]));
    const owner = new Map<string, ImportFileRow>();
    for (const r of rows) if (r.ref && !owner.has(r.ref)) owner.set(r.ref, r);
    const unfiled = (ref: string): string | undefined => {
      if (filed.has(ref)) return undefined;
      const row = owner.get(ref);
      if (!row || row.status === 'invalid') return `${ref} was not filed: it is invalid.`;
      if (row.status === 'imported') return `${ref} was filed by an earlier import (as ${row.existing!.key}); an import links only issues it files in the same pass (link them on the board, or with link_issue).`;
      if (failed.has(ref)) return `${ref} was not filed this time: ${failed.get(ref)}`;
      if (pass.drop && row.status === 'duplicate') return `${ref} was not filed: it looks like ${(row.duplicates ?? []).slice(0, 3).map((d) => d.key).join(', ')}, an open issue with the same title, so it was left for the owner.`;
      return `${ref} was not selected, so it was not filed.`;
    };
    const out: ImportLinks = { made: 0, notMade: [] };
    for (const item of asking) {
      const from = filed.get(item.ref), key = from?.key ?? owner.get(item.ref)?.existing?.key;
      for (const ref of item.blockedBy!) {
        const note = (reason: string) => { out.notMade.push({ ref: item.ref, ...(key ? { key } : {}), blockedBy: ref, reason }); };
        const why = unfiled(item.ref) ?? unfiled(ref);
        if (why) { note(why); continue; }
        try {
          const issue = this.svc.get(projectId, from!.issueId);
          this.svc.link(projectId, issue.id, { kind: 'issue', expectedRevision: issue.revision, issueId: filed.get(ref)!.issueId, projectId, relation: 'blocked-by' }, actor);
          out.made++;
        } catch (error) { note(`Not linked: ${clip((error as Error).message, 300)}`); }
      }
    }
    return out;
  }

  /** One item through the service's create, with the ledger line around it (pending before, done after). */
  private applyOne(projectId: string, ledger: Map<string, LedgerLine>, item: ImportIssue, author: string | undefined, file: string | undefined, importActor: IssueActor, extra: { via?: 'drop-folder' } = {}): { ok: true; issue: Issue } | { ok: false; reason: string } {
    const prior = ledger.get(item.ref);
    if (!prior && ledger.size >= ISSUE_IMPORT_LIMITS.ledgerLines) return { ok: false, reason: `This project already holds ${ISSUE_IMPORT_LIMITS.ledgerLines} imported issues. Nothing was added.` };
    const idempotencyKey = importKeyFor(projectId, item.ref);
    // an interrupted apply is finished as the same actor with the same input and key, so the service replays or makes it once
    const resume = prior?.state === 'pending' && prior.input && prior.origin;
    const actor = resume ? prior.actor : importActor;
    const input: IssueCreateInput = resume ? prior.input! : {
      idempotencyKey, projectId, title: item.title, description: item.description, type: item.type, priority: item.priority, labels: item.labels, status: item.status,
      ...(item.expected ? { expected: item.expected } : {}), ...(item.actual ? { actual: item.actual } : {}), ...(item.repro ? { repro: item.repro } : {}),
      acceptance: item.acceptance, ...(item.releaseNote ? { releaseNote: item.releaseNote } : {}),
    };
    const origin: ImportOrigin = resume ? prior.origin! : { ref: item.ref, ...(author ? { author: clip(author, ISSUE_IMPORT_LIMITS.author) } : {}), ...(item.source ? { source: item.source } : {}), ...(file ? { file } : {}), ...(extra.via ? { via: extra.via } : {}) };
    ledger.set(item.ref, { ref: item.ref, state: 'pending', idempotencyKey: input.idempotencyKey, actor, input, origin, at: new Date().toISOString() });
    this.write(projectId, ledger);
    let issue: Issue;
    try {
      issue = this.svc.create(input, actor, { origin: { kind: 'import-file', ...origin } }).issue;
    } catch (error) {
      const message = (error as Error).message;
      // nothing of the create was written (a refusal frees its key): the line goes, so a later import starts afresh; else it
      // stays pending and the next apply finishes the same create
      if (!this.svc.createState(actor, input.idempotencyKey)) { ledger.delete(item.ref); this.write(projectId, ledger); return { ok: false, reason: `Nothing was added: ${message}` }; }
      return { ok: false, reason: `Interrupted; importing this file again finishes it without adding it twice. ${message}` };
    }
    ledger.set(item.ref, { ref: item.ref, state: 'done', idempotencyKey: input.idempotencyKey, actor, issueId: issue.id, key: this.svc.keyOf(issue), textHash: textHash(issue), at: new Date().toISOString() });
    this.write(projectId, ledger);
    return { ok: true, issue };
  }
}

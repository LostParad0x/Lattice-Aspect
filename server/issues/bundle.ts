import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import {
  EVIDENCE_LIMITS, ISSUE_STATUS_LABEL, currentAttempt, describeSource, isOpenStatus, sameSource,
  type Issue, type IssueActor,
} from '../../shared/issues.js';
import {
  BUNDLE_FORMAT, BUNDLE_LIMITS, BUNDLE_VERSION, OUTCOME_LABEL, RESULT_FORMAT, RESULT_VERSION, parseResultFile,
  type BundleManifest, type BundleManifestIssue, type BundleSelection, type BundleSizeSummary, type ImportOutcome, type ImportPreview, type ImportPreviewRow,
  type ImportRowStatus, type ResultHead, type ResultItem,
} from '../../shared/issue-bundle.js';
import { VALIDATOR_SOURCE, resultJsonSchema } from './bundle-validator.js';
import { writeZip, type ZipEntry } from './zip.js';
import type { IssueService } from './service.js';

/**
 * Export and result import (2026-11-19; docs/issues/notes/F.md; shared/issue-bundle.ts has the format). Everything goes
 * through the domain service: an export reads issues and evidence through it, and an import's every change is a service
 * call made with an `import` actor (the submitting principal's id and name, the file's claimed author kept apart), so an
 * imported fix is an imported report, an imported note is imported evidence, and nothing here can verify, build, install,
 * close or transition beyond what the service lets an import do (a fix report moves an open issue to Testing; nothing else).
 *
 * Records, in data/issues/bundles/:
 *   exports.json   each export: bundle id, project, by whom, and per issue its id, key, revision, status, title, current
 *                  attempt and the evidence ids it carried (the newest BUNDLE_LIMITS.exportsKept). An import answers a bundle
 *                  this records, or is refused.
 *   imports.json   one line per applied result (bundle id and result id), with its content hash, the revision it was applied
 *                  against, who submitted it and 'pending' or 'done'. Written pending before the service calls and done after:
 *                  a repeat of a done result has no effect, a pending one (an interrupted apply) is finished with the same
 *                  revision and the same idempotency keys, so each service call replays instead of acting twice.
 *
 * Access is checked before a preview and again at apply: the owner (on the page or a paired device), a registered project
 * whose issues are not archived. Every result is read on its own: invalid ones are listed with their reasons and the valid
 * ones can still be previewed and applied. A stale result (the issue changed since the export) is never forced: the owner
 * reconciles it against the latest record (a fresh preview, then an apply checked against that revision) or rejects it.
 */
interface ExportRecord {
  bundleId: string; projectId: string; exportedAt: string; by: { id: string; label: string };
  issues: Array<{ issueId: string; key: string; revision: number; status: string; title: string; attemptId?: string; evidenceIds: string[] }>;
}
interface ImportLine { key: string; hash: string; state: 'pending' | 'done'; bundleId: string; resultId: string; projectId: string; issueId: string; against: number; outcome: string; by: IssueActor; at: string }

const memo = new WeakMap<IssueService, IssueBundles>();
/** The bundles of a service (one per service instance). */
export function bundlesFor(svc: IssueService): IssueBundles { let b = memo.get(svc); if (!b) { b = new IssueBundles(svc); memo.set(svc, b); } return b; }

const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const extOf = (name: string) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name); return m ? m[1]!.toLowerCase() : 'bin'; };

export class IssueBundles {
  private readonly dir: string;
  constructor(private readonly svc: IssueService) { this.dir = path.join(svc.store.dir, 'bundles'); }

  // ---------------------------------------------------------------- records

  private readList<T>(name: string, field: string): T[] {
    try { const raw = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as Record<string, unknown>; return Array.isArray(raw?.[field]) ? (raw[field] as T[]) : []; } catch { return []; }
  }
  exports(): ExportRecord[] { return this.readList<ExportRecord>('exports.json', 'exports'); }
  private writeExports(list: ExportRecord[]) { fs.mkdirSync(this.dir, { recursive: true }); writeJsonAtomic(path.join(this.dir, 'exports.json'), { version: 1, exports: list.slice(-BUNDLE_LIMITS.exportsKept) }); }
  private imports(): ImportLine[] { return this.readList<ImportLine>('imports.json', 'lines'); }
  private putImport(line: ImportLine) {
    let list = this.imports().filter((l) => l.key !== line.key);
    list.push(line);
    const done = list.filter((l) => l.state === 'done');
    if (done.length > BUNDLE_LIMITS.importsKept) { const drop = new Set(done.slice(0, done.length - BUNDLE_LIMITS.importsKept)); list = list.filter((l) => !drop.has(l)); }
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(path.join(this.dir, 'imports.json'), { version: 1, lines: list });
  }
  private dropImport(key: string) { fs.mkdirSync(this.dir, { recursive: true }); writeJsonAtomic(path.join(this.dir, 'imports.json'), { version: 1, lines: this.imports().filter((l) => l.key !== key) }); }

  // ---------------------------------------------------------------- access

  /**
   * Who may export or import, checked on every request (before a preview and again at apply): the owner, on the page or a
   * paired device, for a project that is registered and whose issues are not archived (an export may read an archived one).
   */
  access(actor: IssueActor, projectId: string, what: 'export' | 'import'): { name: string; prefix: string } {
    if (actor.kind !== 'owner') throw coded(what === 'import' ? 'Only the owner imports results.' : 'Only the owner exports issues.', 'FORBIDDEN');
    const p = this.svc.projects().find((x) => x.projectId === projectId);
    if (!p || !p.registered) throw coded('That project is not registered in Lattice Aspect.', 'NOT_FOUND');
    if (what === 'import' && p.archived) throw coded(`${p.name} is archived. Nothing was imported.`, 'CONFLICT');
    return { name: p.name, prefix: p.prefix };
  }

  // ---------------------------------------------------------------- export

  private selected(projectId: string, selection: BundleSelection) {
    const problems: string[] = [];
    const seen = new Set<string>();
    const rows = selection.issues.map((s) => {
      if (seen.has(s.issueId)) throw coded('An issue is selected twice.', 'BAD_REQUEST');
      seen.add(s.issueId);
      const issue = this.svc.get(projectId, s.issueId);
      if (issue.archived) problems.push(`${this.svc.keyOf(issue)} is archived and is not exported.`);
      const evidence = this.svc.listEvidence(projectId, issue.id);
      for (const id of s.evidenceIds) {
        const e = evidence.find((x) => x.id === id);
        if (!e) throw coded(`Evidence ${id} is not on ${this.svc.keyOf(issue)}.`, 'BAD_REQUEST');
        if (e.removed) problems.push(`"${e.name}" was removed from ${this.svc.keyOf(issue)}; only its record is kept, so it is not exported.`);
      }
      return { issue, evidence, chosen: new Set(s.evidenceIds) };
    });
    return { rows, problems };
  }

  /** What an export would hold and how large it would be. Writes nothing. */
  sizeSummary(projectId: string, selection: BundleSelection, actor: IssueActor): BundleSizeSummary {
    this.access(actor, projectId, 'export');
    const { rows, problems } = this.selected(projectId, selection);
    let count = 0, bytes = 0;
    const out: BundleSizeSummary['rows'] = rows.map(({ issue, evidence, chosen }) => ({
      issueId: issue.id, key: this.svc.keyOf(issue), title: issue.title, revision: issue.revision,
      evidence: evidence.filter((e) => !e.removed).map((e) => {
        const size = e.blob?.bytes ?? Buffer.byteLength(e.text ?? '');
        if (chosen.has(e.id)) { count++; if (e.available) bytes += size; }
        return { evidenceId: e.id, name: e.name, kind: e.kind, bytes: size, available: e.available, selected: chosen.has(e.id) };
      }),
    }));
    for (const r of out) for (const e of r.evidence) if (e.selected && !e.available) problems.push(`The bytes of "${e.name}" on ${r.key} are no longer kept; the bundle lists it as missing.`);
    if (count > BUNDLE_LIMITS.evidence) problems.push(`A bundle carries at most ${BUNDLE_LIMITS.evidence} pieces of evidence; ${count} are selected.`);
    const estimatedBytes = bytes + 48 * 1024 + rows.length * 6 * 1024;
    if (estimatedBytes > BUNDLE_LIMITS.bundleBytes) problems.push(`The bundle would be about ${Math.ceil(estimatedBytes / 1024 / 1024)} MB; at most ${BUNDLE_LIMITS.bundleBytes / 1024 / 1024} MB.`);
    return { issues: rows.length, evidence: count, evidenceBytes: bytes, estimatedBytes, limits: { issues: BUNDLE_LIMITS.issues, evidence: BUNDLE_LIMITS.evidence, evidenceFileBytes: BUNDLE_LIMITS.evidenceFileBytes, bundleBytes: BUNDLE_LIMITS.bundleBytes }, rows: out, problems };
  }

  /**
   * The bundle as one zip: only the issues and evidence selected. Records the export (so a result can be checked against
   * what it carried) and the activity; changes no issue.
   */
  export(projectId: string, selection: BundleSelection, actor: IssueActor): { bytes: Buffer; fileName: string; bundleId: string; manifest: BundleManifest } {
    const project = this.access(actor, projectId, 'export');
    const { rows, problems } = this.selected(projectId, selection);
    const hard = problems.filter((p) => !/no longer kept/.test(p));
    if (hard.length) throw coded(`Nothing was exported. ${hard.join(' ')}`, 'BAD_REQUEST', { issues: hard });
    const total = rows.reduce((n, r) => n + r.chosen.size, 0);
    if (total > BUNDLE_LIMITS.evidence) throw coded(`A bundle carries at most ${BUNDLE_LIMITS.evidence} pieces of evidence. Nothing was exported.`, 'TOO_LARGE');
    const bundleId = `bnd_${randomBytes(16).toString('hex')}`, at = new Date();
    const root = bundleId, entries: ZipEntry[] = [];
    let bytes = 0;
    const issues: BundleManifestIssue[] = rows.map(({ issue, evidence, chosen }) => {
      const key = this.svc.keyOf(issue), attempt = currentAttempt(issue);
      const ev: BundleManifestIssue['evidence'] = [];
      for (const e of evidence) {
        if (!chosen.has(e.id)) continue;
        const base = { evidenceId: e.id, kind: e.kind, name: e.name };
        if (e.text !== undefined) {
          const file = `evidence/${key}/${e.id}.txt`, data = Buffer.from(e.text, 'utf8');
          entries.push({ name: `${root}/${file}`, data }); bytes += data.length;
          ev.push({ ...base, file, bytes: data.length, sha256: sha(e.text), type: 'text/plain', available: true, ...(e.truncated ? { note: 'Lattice Aspect kept only the start of this excerpt.' } : {}) });
          continue;
        }
        if (!e.available || !e.blob) { ev.push({ ...base, available: false, note: 'Its bytes are no longer kept in Lattice Aspect; only its record is.' }); continue; }
        const f = this.svc.evidenceFile(projectId, issue.id, e.id);
        if (f.bytes > BUNDLE_LIMITS.evidenceFileBytes) throw coded(`"${e.name}" is larger than ${BUNDLE_LIMITS.evidenceFileBytes} bytes. Nothing was exported.`, 'TOO_LARGE');
        const data = fs.readFileSync(f.file);
        bytes += data.length;
        if (bytes > BUNDLE_LIMITS.bundleBytes) throw coded(`The bundle would be larger than ${BUNDLE_LIMITS.bundleBytes / 1024 / 1024} MB. Select less evidence; nothing was exported.`, 'TOO_LARGE');
        const file = `evidence/${key}/${e.id}.${extOf(e.name)}`;
        entries.push({ name: `${root}/${file}`, data });
        ev.push({ ...base, file, bytes: data.length, sha256: e.blob.sha256, type: e.blob.type, available: true });
      }
      return {
        issueId: issue.id, key, revision: issue.revision, title: issue.title, type: issue.type, priority: issue.priority, status: issue.status,
        description: issue.description, ...(issue.details.expected ? { expected: issue.details.expected } : {}), ...(issue.details.actual ? { actual: issue.details.actual } : {}), ...(issue.details.repro ? { repro: issue.details.repro } : {}),
        acceptance: issue.details.acceptance, ...(issue.releaseNote ? { releaseNote: issue.releaseNote } : {}),
        ...(attempt ? { currentAttempt: { id: attempt.id, number: attempt.number, state: attempt.state } } : {}), evidence: ev,
      };
    });
    const manifest: BundleManifest = {
      format: BUNDLE_FORMAT, version: BUNDLE_VERSION, bundleId, exportedAt: at.toISOString(), project: { id: projectId, name: project.name, prefix: project.prefix },
      result: { format: RESULT_FORMAT, version: RESULT_VERSION, schema: 'result.schema.json', example: 'result.example.json', validator: 'validate-result.mjs' },
      limits: { resultBytes: BUNDLE_LIMITS.resultBytes, results: BUNDLE_LIMITS.results, attachments: BUNDLE_LIMITS.attachments, attachmentChars: BUNDLE_LIMITS.attachmentChars, evidenceRefs: BUNDLE_LIMITS.evidenceRefs },
      ...(selection.instructions?.trim() ? { instructions: selection.instructions.trim() } : {}), issues,
    };
    const head: ZipEntry[] = [
      { name: `${root}/README.md`, data: Buffer.from(readme(manifest), 'utf8') },
      { name: `${root}/BRIEF.md`, data: Buffer.from(brief(manifest), 'utf8') },
      { name: `${root}/bundle.json`, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') },
      { name: `${root}/result.schema.json`, data: Buffer.from(`${JSON.stringify(resultJsonSchema(), null, 2)}\n`, 'utf8') },
      { name: `${root}/result.example.json`, data: Buffer.from(`${JSON.stringify(exampleResult(manifest), null, 2)}\n`, 'utf8') },
      { name: `${root}/validate-result.mjs`, data: Buffer.from(VALIDATOR_SOURCE, 'utf8') },
    ];
    const zip = writeZip([...head, ...entries], at);
    if (zip.length > BUNDLE_LIMITS.bundleBytes) throw coded(`The bundle would be larger than ${BUNDLE_LIMITS.bundleBytes / 1024 / 1024} MB. Nothing was exported.`, 'TOO_LARGE');
    this.writeExports([...this.exports(), { bundleId, projectId, exportedAt: manifest.exportedAt, by: { id: actor.id, label: actor.label }, issues: rows.map(({ issue, chosen }) => ({ issueId: issue.id, key: this.svc.keyOf(issue), revision: issue.revision, status: issue.status, title: issue.title, ...(issue.currentAttemptId ? { attemptId: issue.currentAttemptId } : {}), evidenceIds: [...chosen] })) }]);
    this.svc.store.appendActivity({ id: newId('act'), at: manifest.exportedAt, projectId, actor: { kind: actor.kind, id: actor.id, label: actor.label, via: actor.via }, op: 'bundle.export', refs: {}, text: clip(`${actor.label} exported ${issues.map((i) => i.key).join(', ')} with ${issues.reduce((n, i) => n + i.evidence.length, 0)} piece(s) of evidence as bundle ${bundleId}. No issue changed.`, 600) });
    const stamp = manifest.exportedAt.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    return { bytes: zip, fileName: `agentic-os-${project.prefix.toLowerCase()}-issues-${stamp}.zip`, bundleId, manifest };
  }

  // ---------------------------------------------------------------- import

  private importActor(principal: IssueActor, head: ResultHead, bundleId: string): IssueActor {
    return { kind: 'import', id: principal.id, label: `${principal.label} (importing bundle ${bundleId.slice(0, 12)})`, via: 'import', claimedAuthor: { label: clip(head.author.label, 120), ...(head.author.id ? { id: clip(head.author.id, 120) } : {}) } };
  }
  private lineKey(bundleId: string, resultId: string) { return sha(`${bundleId}\n${resultId}`).slice(0, 32); }

  /** Reads and checks the file, the bundle it answers and the project: what both preview and apply start from. */
  private load(projectId: string, text: string, actor: IssueActor) {
    const project = this.access(actor, projectId, 'import');
    const parsed = parseResultFile(text);
    if (!parsed.head) throw coded(`This result file cannot be imported. ${parsed.problems.join(' ')}`, 'BAD_REQUEST', { issues: parsed.problems });
    const head = parsed.head;
    if (head.projectId !== projectId) throw coded(`This result file is for project "${head.projectId}", not ${project.name}. A result applies only to the project it was exported from; nothing was read.`, 'BAD_REQUEST');
    const record = this.exports().find((e) => e.bundleId === head.bundleId);
    if (!record) throw coded(`This result answers bundle ${head.bundleId}, which this Lattice Aspect did not export (or no longer keeps). Nothing was read.`, 'BAD_REQUEST');
    if (record.projectId !== projectId) throw coded(`Bundle ${head.bundleId} was exported from another project. Nothing was read.`, 'BAD_REQUEST');
    return { project, head, record, parsed };
  }

  /**
   * What importing this file would change, result by result, with who submits it and who it says wrote it. Changes
   * nothing. `reconcile` names stale results the owner wants checked against the latest record instead (a fresh preview).
   */
  previewImport(projectId: string, text: string, reconcile: readonly string[], actor: IssueActor): ImportPreview {
    const { project, head, record, parsed } = this.load(projectId, text, actor);
    const lines = new Map(this.imports().map((l) => [l.key, l]));
    const iActor = this.importActor(actor, head, head.bundleId);
    const rows: ImportPreviewRow[] = parsed.results.map((p) => {
      const row: ImportPreviewRow = { index: p.index, ...(p.resultId ? { resultId: p.resultId } : {}), ...(p.issueId ? { issueId: p.issueId } : {}), status: 'invalid', problems: [...p.problems], warnings: [], changes: [] };
      const r = p.result;
      const inBundle = p.issueId ? record.issues.find((i) => i.issueId === p.issueId) : undefined;
      if (inBundle) { row.key = inBundle.key; row.title = inBundle.title; row.baseRevision = inBundle.revision; }
      if (!r) return row;
      row.outcome = r.outcome; row.summary = clip(r.summary, 300);
      if (!inBundle) {
        const elsewhere = this.svc.projects().find((x) => x.projectId !== projectId && (() => { try { this.svc.get(x.projectId, r.issueId); return true; } catch { return false; } })());
        row.problems.push(elsewhere ? `Issue ${r.issueId} belongs to another project (${elsewhere.name}); a result applies only to its own project.` : `Issue ${r.issueId} was not in bundle ${head.bundleId}.`);
        return row;
      }
      let issue: Issue;
      try { issue = this.svc.get(projectId, r.issueId); } catch { row.problems.push(`${inBundle.key} no longer exists in ${project.name}.`); return row; }
      const key = this.svc.keyOf(issue);
      row.key = key; row.title = issue.title; row.currentRevision = issue.revision;
      if (r.key && r.key !== inBundle.key && r.key !== key) row.problems.push(`The result names ${r.key}, but issue ${r.issueId} is ${key}.`);
      if (r.baseRevision !== inBundle.revision) row.problems.push(`The result names revision ${r.baseRevision}; the bundle carried revision ${inBundle.revision} of ${key}.`);
      if (issue.archived) row.problems.push(`${key} is archived; nothing is imported into it.`);
      const evidence = this.svc.listEvidence(projectId, issue.id);
      for (const ref of r.evidenceRefs) {
        if (!inBundle.evidenceIds.includes(ref)) { row.problems.push(`Evidence reference ${ref} is not evidence the bundle carried for ${key}.`); continue; }
        const e = evidence.find((x) => x.id === ref);
        if (!e || e.removed) row.warnings.push(`Evidence ${ref} was removed from ${key} since the export; the reference is kept in the imported note only.`);
      }
      if (row.problems.length) return row;
      const lineKey = this.lineKey(head.bundleId, r.resultId), hash = sha(canonical({ issueId: r.issueId, result: r }));
      const line = lines.get(lineKey);
      if (line && line.hash !== hash) { row.problems.push(`Result ${r.resultId} of this bundle was already imported with different content; give a changed result its own resultId.`); return row; }
      if (line?.state === 'done') { row.status = 'applied'; row.changes.push(`Already imported ${line.at.slice(0, 16).replace('T', ' ')} UTC: importing it again changes nothing.`); return row; }
      const blocked = this.blockers(issue, r, evidence.filter((e) => !e.removed).length);
      if (blocked.length) { row.status = 'blocked'; row.problems.push(...blocked); return row; }
      if (line?.state === 'pending') {
        row.status = 'ready'; row.resume = true; row.against = line.against;
        row.warnings.push('An earlier import of this result was interrupted. Applying it finishes the same change; nothing is applied twice.');
      } else if (issue.revision === inBundle.revision) {
        row.status = 'ready'; row.against = issue.revision;
      } else {
        row.changedSince = this.changedSince(projectId, issue, record, inBundle);
        if (reconcile.includes(r.resultId)) { row.status = 'ready'; row.reconciled = true; row.against = issue.revision; row.warnings.push(`Reconciled: checked against the latest record (revision ${issue.revision}), not the exported revision ${inBundle.revision}.`); }
        else { row.status = 'stale'; row.problems.push(`${key} changed since the export (revision ${inBundle.revision}, now ${issue.revision}). Reconcile it against the latest record for a fresh preview, or reject it.`); }
      }
      row.changes = this.describe(issue, key, r, iActor);
      return row;
    });
    // several results for one issue: each is listed; one apply applies at most one of them
    const byIssue = new Map<string, ImportPreviewRow[]>();
    for (const row of rows) if (row.issueId && row.outcome) { const l = byIssue.get(row.issueId) ?? []; l.push(row); byIssue.set(row.issueId, l); }
    for (const list of byIssue.values()) {
      if (list.length < 2) continue;
      for (const row of list) {
        row.sameIssue = list.filter((x) => x !== row).map((x) => x.resultId ?? `result ${x.index + 1}`);
        if (row.status === 'ready' || row.status === 'stale') row.warnings.push(`${row.key ?? row.issueId} has ${list.length} results in this file; one apply applies at most one of them. Apply one, then preview again to reconcile the others.`);
      }
    }
    const mentioned = new Set(parsed.results.map((p) => p.issueId).filter(Boolean));
    const counts: Record<ImportRowStatus, number> = { ready: 0, stale: 0, applied: 0, blocked: 0, invalid: 0 };
    for (const row of rows) counts[row.status]++;
    return {
      bundleId: head.bundleId, projectId, projectName: project.name, principal: { id: actor.id, label: actor.label }, author: head.author,
      provenance: `Submitted by ${actor.label}; written (as the file says) by ${head.author.label}. Every change is stored as imported: an imported fix is a report to verify, not a verification.`,
      rows, untouched: record.issues.filter((i) => !mentioned.has(i.issueId)).map((i) => ({ issueId: i.issueId, key: i.key })), counts,
    };
  }

  private blockers(issue: Issue, r: ResultItem, evidenceCount: number): string[] {
    const out: string[] = [];
    const key = this.svc.keyOf(issue);
    if (r.outcome === 'fixed' && !isOpenStatus(issue.status)) out.push(`${key} is ${ISSUE_STATUS_LABEL[issue.status]}: a fix report needs an open issue. Reopen it, then preview again.`);
    if (evidenceCount + 1 + r.attachments.length > EVIDENCE_LIMITS.perIssueFiles * 2) out.push(`${key} keeps as much evidence as it may; the imported note and attachments would not fit. Remove some evidence first.`);
    return out;
  }

  private changedSince(projectId: string, issue: Issue, record: ExportRecord, then: ExportRecord['issues'][number]): string[] {
    const out: string[] = [];
    if (then.status !== issue.status) out.push(`Status ${ISSUE_STATUS_LABEL[then.status as keyof typeof ISSUE_STATUS_LABEL] ?? then.status} → ${ISSUE_STATUS_LABEL[issue.status]}`);
    if (then.title !== issue.title) out.push(`Title is now "${clip(issue.title, 80)}"`);
    if ((then.attemptId ?? '') !== (issue.currentAttemptId ?? '')) out.push('A new attempt started');
    const events = this.svc.activity(projectId, { issueId: issue.id, limit: 50 }).events.filter((e) => e.at >= record.exportedAt).slice(0, 6);
    for (const e of events) out.push(`${e.at.slice(0, 16).replace('T', ' ')} UTC: ${clip(e.text, 160)}`);
    return out.length ? out : [`Revision ${then.revision} → ${issue.revision}`];
  }

  private describe(issue: Issue, key: string, r: ResultItem, actor: IssueActor): string[] {
    const out: string[] = [];
    if (r.outcome === 'fixed') {
      const a = currentAttempt(issue);
      const on = a && a.state !== 'superseded' ? `attempt ${a.number}` : 'a new attempt';
      out.push(`Record an imported fix report on ${key} (${on}): ${r.changes.length} change${r.changes.length === 1 ? '' : 's'} named, ${r.checks.length} check${r.checks.length === 1 ? '' : 's'} kept as imported claims, not verification.`);
      out.push(issue.status === 'testing' ? `${key} stays in Testing.` : `${key} moves from ${ISSUE_STATUS_LABEL[issue.status]} to Testing (the only status change a fix report makes).`);
      if (r.source && a?.source && !sameSource(r.source, a.source)) out.push(`The attempt's source becomes ${describeSource(r.source)}; checks bound to the earlier source become stale and stay listed.`);
      else if (r.source && !a?.source) out.push(`The attempt's source is recorded as ${describeSource(r.source)}.`);
      if (r.releaseNote) out.push(issue.releaseNote ? `${key} keeps its own release-note text; the result's wording stays on the report only.` : `${key}'s empty release-note text is filled from the result.`);
    }
    out.push(`Keep an imported note "${clip(`Imported result ${r.resultId}`, 80)}" on ${key} (${OUTCOME_LABEL[r.outcome].toLowerCase()}; claimed author ${actor.claimedAuthor?.label ?? 'not named'}).`);
    if (r.attachments.length) out.push(`Keep ${r.attachments.length} attachment${r.attachments.length === 1 ? '' : 's'} as imported evidence text: ${r.attachments.map((a) => `"${clip(a.name, 40)}"`).join(', ')}.`);
    out.push(r.outcome === 'fixed' ? 'Verifies, builds, installs and closes nothing.' : `Changes no status; verifies, builds, installs and closes nothing.`);
    return out;
  }

  /**
   * Applies the accepted results: access and the whole preview are worked out again first (the page's copy is never
   * trusted). Only a ready result is applied, each through the service with the revision the owner previewed; a stale one
   * needs its reconciliation, and if the issue changed again since that preview the apply refuses it rather than forcing.
   */
  applyImport(projectId: string, text: string, decisions: ReadonlyArray<{ resultId: string; accept: boolean; against?: number }>, actor: IssueActor): ImportOutcome & { preview: ImportPreview } {
    const reconcile = decisions.filter((d) => d.accept && d.against !== undefined).map((d) => d.resultId);
    const preview = this.previewImport(projectId, text, reconcile, actor);
    const { head, parsed } = this.load(projectId, text, actor);
    const out: ImportOutcome = { applied: [], skipped: [], failed: [], untouched: preview.untouched };
    const done = new Set<string>();
    const decided = new Set<string>();
    for (const d of decisions) {
      if (decided.has(d.resultId)) continue;
      decided.add(d.resultId);
      const row = preview.rows.find((x) => x.resultId === d.resultId);
      if (!row) { out.skipped.push({ resultId: d.resultId, reason: 'There is no result with that id in this file.' }); continue; }
      const who = { resultId: d.resultId, ...(row.key ? { key: row.key } : {}) };
      if (!d.accept) { out.skipped.push({ ...who, reason: 'Rejected: left as it was.' }); continue; }
      if (row.status === 'applied') { out.skipped.push({ ...who, reason: 'Already imported: nothing changed.' }); continue; }
      if (row.status !== 'ready') { out.skipped.push({ ...who, reason: `Not applied (${row.status}): ${row.problems.join(' ')}` }); continue; }
      if (d.against !== undefined && d.against !== row.against) { out.failed.push({ ...who, reason: `${row.key} changed again since your preview (now revision ${row.currentRevision}). Nothing was applied; preview again.` }); continue; }
      if (done.has(row.issueId!)) { out.skipped.push({ ...who, reason: `Another result for ${row.key} was applied in this import. Preview again to reconcile this one against the new record.` }); continue; }
      const result = parsed.results.find((p) => p.resultId === d.resultId)?.result;
      if (!result) { out.skipped.push({ ...who, reason: 'Not a valid result.' }); continue; }
      const r = this.applyOne(projectId, head, result, row, actor);
      if (r.ok) { done.add(row.issueId!); out.applied.push({ resultId: d.resultId, issueId: row.issueId!, key: row.key!, revision: r.revision, ...(row.resume ? { resumed: true } : {}) }); }
      else out.failed.push({ ...who, reason: r.reason });
    }
    for (const row of preview.rows) if (row.resultId && !decided.has(row.resultId)) out.skipped.push({ resultId: row.resultId, ...(row.key ? { key: row.key } : {}), reason: 'No decision was made for it: left as it was.' });
    if (out.applied.length) this.svc.store.appendActivity({ id: newId('act'), at: new Date().toISOString(), projectId, actor: this.importActor(actor, head, head.bundleId), op: 'bundle.import', refs: {}, text: clip(`${actor.label} imported ${out.applied.length} result(s) from bundle ${head.bundleId} (written by ${head.author.label}, as the file says): ${out.applied.map((a) => a.key).join(', ')}. Stored as imported; nothing was verified, built or installed.`, 600) });
    return { ...out, preview: this.previewImport(projectId, text, [], actor) };
  }

  /** One result through the service, with the import ledger around it (pending before, done after). */
  private applyOne(projectId: string, head: ResultHead, r: ResultItem, row: ImportPreviewRow, principal: IssueActor): { ok: true; revision: number } | { ok: false; reason: string } {
    const lineKey = this.lineKey(head.bundleId, r.resultId), hash = sha(canonical({ issueId: r.issueId, result: r }));
    const prior = this.imports().find((l) => l.key === lineKey);
    // an interrupted apply finishes as the same principal with the same revision, so every service call replays
    const actor = prior?.state === 'pending' ? prior.by : this.importActor(principal, head, head.bundleId);
    const against = prior?.state === 'pending' ? prior.against : row.against!;
    this.putImport({ key: lineKey, hash, state: 'pending', bundleId: head.bundleId, resultId: r.resultId, projectId, issueId: r.issueId, against, outcome: r.outcome, by: actor, at: new Date().toISOString() });
    const k = `import:${lineKey}`;
    let step = 0;
    try {
      if (r.outcome === 'fixed') {
        this.svc.reportFix(projectId, r.issueId, {
          expectedRevision: against, idempotencyKey: `${k}:report`, changes: r.changes, checks: r.checks, taskIds: [],
          ...(r.cause ? { cause: r.cause } : {}), ...(r.limitations ? { limitations: r.limitations } : {}), ...(r.source ? { source: r.source } : {}),
          ...(r.proposedVerification ? { proposedVerification: r.proposedVerification } : {}), ...(r.releaseNote ? { releaseNote: r.releaseNote } : {}), ...(r.technical ? { technical: r.technical } : {}),
        }, actor);
      }
      step = 1;
      const issue = this.svc.get(projectId, r.issueId), attemptId = currentAttempt(issue)?.id;
      const refs = r.evidenceRefs.map((id) => { const e = issue.evidence.find((x) => x.id === id); return `${id}${e ? ` (${e.name})` : ''}${!e || e.removed ? ' (removed since the export)' : ''}`; });
      const note = [
        `Imported result ${r.resultId} from bundle ${head.bundleId}`,
        `Outcome: ${OUTCOME_LABEL[r.outcome]}`,
        `Written by (as the file says): ${head.author.label}${head.author.id ? ` (${head.author.id})` : ''}. Submitted by: ${principal.label}.`,
        `Summary: ${r.summary}`,
        ...(refs.length ? [`Relies on evidence: ${refs.join(', ')}`] : []),
        'This is an imported report. Lattice Aspect has not verified, built, installed or closed anything because of it.',
      ].join('\n');
      this.svc.addEvidenceText(projectId, r.issueId, { idempotencyKey: `${k}:note`, kind: 'message-excerpt', name: clip(`Imported result ${r.resultId}`, 120), text: note, ...(attemptId ? { attemptId } : {}) }, actor);
      r.attachments.forEach((a, i) => { this.svc.addEvidenceText(projectId, r.issueId, { idempotencyKey: `${k}:att:${i}`, kind: a.kind, name: a.name, text: a.text, ...(attemptId ? { attemptId } : {}) }, actor); });
    } catch (error) {
      const message = (error as Error).message;
      // nothing applied yet: the line goes, so a later import starts fresh; part applied: it stays pending to be finished
      if (step === 0) { this.dropImport(lineKey); return { ok: false, reason: `Nothing was applied: ${message}` }; }
      return { ok: false, reason: `Partly applied (the fix report is recorded); importing this file again finishes it. ${message}` };
    }
    this.putImport({ key: lineKey, hash, state: 'done', bundleId: head.bundleId, resultId: r.resultId, projectId, issueId: r.issueId, against, outcome: r.outcome, by: actor, at: new Date().toISOString() });
    return { ok: true, revision: this.svc.get(projectId, r.issueId).revision };
  }
}

// ---------------------------------------------------------------- the bundle's documents

function readme(m: BundleManifest): string {
  return `# Lattice Aspect issue bundle ${m.bundleId}

Exported ${m.exportedAt.slice(0, 16).replace('T', ' ')} UTC from the project **${m.project.name}** (\`${m.project.id}\`): ${m.issues.length} issue${m.issues.length === 1 ? '' : 's'} and only the evidence the owner selected. Format \`${m.format}\`, version ${m.version}. This is Lattice Aspect's own format; it is not the file format of any other tool.

## What is here

- \`BRIEF.md\`: the work. Each issue, what is expected, its acceptance criteria and its evidence.
- \`bundle.json\`: the same, as data, with each issue's stable id (\`issueId\`), key and \`revision\`.
- \`evidence/<KEY>/\`: the selected evidence files.
- \`result.schema.json\`: the JSON Schema of the result file you return (format \`${RESULT_FORMAT}\`, version ${RESULT_VERSION}).
- \`result.example.json\`: an example result. Its \`resultId\` starts with "example", which an import refuses: write your own.
- \`validate-result.mjs\`: checks your result file. It needs only Node.

## How to return results

1. Work on the issues in \`BRIEF.md\`.
2. Write \`result.json\` (any name) with one result per issue you worked on. Leave out the ones you did not touch; they stay as they are.
   - \`bundleId\`: \`${m.bundleId}\`; \`projectId\`: \`${m.project.id}\`; \`author.label\`: who you are.
   - For each result: your own \`resultId\` (stable: importing the same result again does nothing more), the \`issueId\` and \`baseRevision\` from \`bundle.json\`, an \`outcome\` (\`fixed\`, \`not-fixed\`, \`cannot-reproduce\` or \`needs-info\`) and a \`summary\`.
   - For a fix, add what you can: \`cause\`, \`changes\` (commits, files relative to the project with / between folders, or a sentence), \`source\` (the exact commit, whether it had uncommitted changes, a fingerprint), \`checks\` you ran with their results, \`limitations\`, \`proposedVerification\` and user-facing \`releaseNote\` text.
   - \`evidenceRefs\`: ids of evidence from \`bundle.json\` your result relies on. \`attachments\`: up to ${m.limits.attachments} pieces of text to keep with the issue (test output, a log excerpt), each with a plain file name.
3. Check it: \`node validate-result.mjs result.json\` (it reads \`bundle.json\` beside it). Fix what it reports until it says VALID.
4. Hand \`result.json\` back to the owner, who imports it in Lattice Aspect, sees every change it would make, and accepts or rejects each result.

## What a result cannot do

A result reports work. It cannot say that an issue is verified, included in a build, installed, running or closed: Lattice Aspect decides those from its own records (observed checks, build manifests, install receipts), and a result that carries such a field (\`verified\`, \`status\`, \`buildId\`, \`installed\` and the like) is refused. An imported fix is stored as an imported report: it moves an open issue to Testing and asks for verification; it closes nothing.

## Limits

A result file is at most ${m.limits.resultBytes} bytes with at most ${m.limits.results} results; each result at most ${m.limits.attachments} attachments of ${m.limits.attachmentChars} characters and ${m.limits.evidenceRefs} evidence references.
`;
}

function brief(m: BundleManifest): string {
  const parts = [`# Task brief: ${m.issues.length} issue${m.issues.length === 1 ? '' : 's'} from ${m.project.name}`, '', `Bundle \`${m.bundleId}\`. Return results as \`README.md\` says; check them with \`node validate-result.mjs result.json\`.`];
  if (m.instructions) parts.push('', '## From the owner', '', m.instructions);
  for (const i of m.issues) {
    parts.push('', `## ${i.key}: ${i.title}`, '', `- issueId: \`${i.issueId}\` · baseRevision: ${i.revision} · ${i.type} · priority ${i.priority} · status ${ISSUE_STATUS_LABEL[i.status]}${i.currentAttempt ? ` · attempt ${i.currentAttempt.number} (${i.currentAttempt.state})` : ''}`);
    if (i.description.trim()) parts.push('', i.description.trim());
    if (i.expected) parts.push('', `**Expected:** ${i.expected}`);
    if (i.actual) parts.push('', `**Actual:** ${i.actual}`);
    if (i.repro) parts.push('', '**Steps to reproduce:**', '', i.repro);
    parts.push('', '**Acceptance criteria:**', '', ...(i.acceptance.length ? i.acceptance.map((c) => `- ${c}`) : ['- None written yet: say in your result what you took "fixed" to mean.']));
    if (i.releaseNote) parts.push('', `**Current release-note text:** ${i.releaseNote}`);
    if (i.evidence.length) parts.push('', '**Evidence:**', '', ...i.evidence.map((e) => `- \`${e.evidenceId}\` · ${e.kind} · ${e.name}${e.file ? ` · \`${e.file}\`` : ''}${e.available ? '' : ` · not included: ${e.note ?? 'unavailable'}`}`));
  }
  return `${parts.join('\n')}\n`;
}

function exampleResult(m: BundleManifest): unknown {
  const i = m.issues[0]!;
  return {
    format: RESULT_FORMAT, version: RESULT_VERSION, bundleId: m.bundleId, projectId: m.project.id, author: { label: 'The agent that did the work' },
    results: [{
      resultId: 'example-1', issueId: i.issueId, key: i.key, baseRevision: i.revision, outcome: 'fixed',
      summary: 'One or two sentences on what was wrong and what changed.',
      cause: 'The root cause, in a few sentences.',
      changes: [{ kind: 'file', path: 'src/example/file.ts', summary: 'What changed in it' }],
      source: { commit: '0123456789abcdef0123456789abcdef01234567', dirty: false },
      checks: [{ command: 'npm test', result: '12 tests passed', passed: true }],
      limitations: 'What is not covered.',
      releaseNote: 'User-facing wording for the release notes.',
      evidenceRefs: i.evidence.filter((e) => e.available).slice(0, 1).map((e) => e.evidenceId),
      attachments: [{ name: 'test-output.txt', kind: 'test-output', text: 'The relevant part of the test output.' }],
    }],
  };
}

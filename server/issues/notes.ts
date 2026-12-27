import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { ISSUE_LIMITS, type IssueActor, type ReleaseRecord } from '../../shared/issues.js';
import {
  NOTES_LIMITS, applyNotesEdit, draftChecks, mergeNotes, notesBody, notesFileName, notesFromBuilds, notesPreviewFromVersion, renderNotes,
  type NotesDoc, type NotesEdit, type NotesIssueFacts, type NotesLabel,
} from '../../shared/release-notes.js';
import type { IssueService } from './service.js';

/**
 * Release notes drafts (2026-11-19; docs/issues/notes/F.md, assignment section 10), on top of the domain service: every
 * write goes through IssueService (a saved draft is the release's notes text, through updateRelease with the expected
 * revision; finalizing is the service's own owner-only finalizeRelease, which freezes the text and its builds).
 *
 * What this adds is the structured draft each notes revision came from, kept beside the releases in
 * data/issues/projects/<projectId>/notes.json: { version: 1, releases: { <releaseId>: { revisions: [{ revision, doc, body,
 * builds, savedAt, by }] } } }, the newest NOTES_LIMITS.revisionsKept per release (a finalized revision is never dropped).
 * The release record stays the authority for the text: a stored revision is used only when its body is the release's text
 * for that revision, so a crash between the two writes, or a draft text saved another way, falls back to the text itself.
 *
 * Generating or refreshing a draft reads the builds' effective membership and changes nothing. Saving keeps to those
 * contents for everyone (no item the builds do not hold), and an agent or assistant may only reword items (applyNotesEdit).
 * Nothing here sends, posts or publishes anything.
 */
interface StoredRevision { revision: number; doc: NotesDoc; body: string; builds: Array<{ buildId: string; label: string }>; savedAt: string; by: IssueActor }
interface NotesFile { version: 1; releases: Record<string, { revisions: StoredRevision[] }> }

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const memo = new WeakMap<IssueService, IssueNotes>();
/** The notes for a service (one per service instance; nothing is made while the module is off). */
export function notesFor(svc: IssueService): IssueNotes { let n = memo.get(svc); if (!n) { n = new IssueNotes(svc); memo.set(svc, n); } return n; }

export interface ReleaseDraftView {
  doc: NotesDoc;
  release: Pick<ReleaseRecord, 'id' | 'label' | 'channel' | 'state' | 'revision'>;
  /** The notes revision the release is at now, and whether a structured draft is saved for it. */
  notesRevision: number; saved: boolean;
  /** Finalized: the doc is the frozen revision's, not regenerated. */
  frozen: boolean;
  /** Verbatim release text for owner review. The live draft and labelled exports can differ. */
  savedBody: string;
  markdown: string; text: string;
}
export interface NotesRevisionInfo { revision: number; state: 'Draft' | 'Finalized'; current: boolean; savedAt?: string; builds: string[]; structured: boolean }

export class IssueNotes {
  constructor(private readonly svc: IssueService) {}

  private file(projectId: string) {
    if (!ID.test(projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    return path.join(this.svc.store.dir, 'projects', projectId, 'notes.json');
  }
  private read(projectId: string): NotesFile {
    try { const raw = JSON.parse(fs.readFileSync(this.file(projectId), 'utf8')) as NotesFile; if (raw?.version === 1 && raw.releases && typeof raw.releases === 'object') return raw; } catch { /* missing or unreadable: no structured drafts */ }
    return { version: 1, releases: {} };
  }
  private stored(projectId: string, releaseId: string): StoredRevision[] { return this.read(projectId).releases[releaseId]?.revisions ?? []; }

  private release(projectId: string, releaseId: string): ReleaseRecord {
    const r = this.svc.listReleases(projectId).find((x) => x.id === releaseId);
    if (!r) throw coded('Release not found.', 'NOT_FOUND');
    return r;
  }
  private projectName(projectId: string) { return this.svc.projects().find((p) => p.projectId === projectId)?.name ?? projectId; }
  /** What notes may read of an issue: key, title, type, user-facing note, status. */
  private facts(projectId: string) {
    return (issueId: string): NotesIssueFacts | undefined => {
      try { const i = this.svc.get(projectId, issueId); return { id: i.id, key: this.svc.keyOf(i), title: i.title, type: i.type, ...(i.releaseNote ? { releaseNote: i.releaseNote } : {}), status: i.status }; } catch { return undefined; }
    };
  }

  /** A fresh draft from builds named by label, build id or internal id; nothing is saved. */
  draftForBuilds(projectId: string, refs: readonly string[]): NotesDoc {
    if (!refs.length) throw coded('Select at least one build.', 'BAD_REQUEST');
    if (refs.length > 50) throw coded('Select at most 50 builds.', 'BAD_REQUEST');
    const builds = [...new Map(refs.map((r) => { const b = this.svc.build(projectId, r); return [b.buildId, b]; })).values()];
    return notesFromBuilds({ projectId, builds, issue: this.facts(projectId) });
  }

  /** The stored revision that matches the release's own text for that revision (the current draft or the finalized one). */
  private matching(projectId: string, release: ReleaseRecord, revision: number): StoredRevision | undefined {
    const hit = this.stored(projectId, release.id).find((s) => s.revision === revision);
    if (!hit) return undefined;
    const text = release.notes.finalized?.revision === revision ? release.notes.finalized.text : release.notes.draftRevision === revision ? release.notes.draft : undefined;
    // an older draft revision has no text on the release to compare with: the stored body is all there is of it
    return text === undefined || text === hit.body ? hit : undefined;
  }

  /**
   * The draft for a release: made again from what its builds hold now, keeping what the saved draft decided (refresh). A
   * finalized release answers with its frozen revision, never regenerated. Changes nothing.
   */
  draftForRelease(projectId: string, releaseId: string): ReleaseDraftView {
    const release = this.release(projectId, releaseId);
    const head = { id: release.id, label: release.label, channel: release.channel, state: release.state, revision: release.revision };
    const fin = release.notes.finalized;
    if (release.state === 'finalized' && fin) {
      const frozen = this.matching(projectId, release, fin.revision);
      const doc = frozen?.doc ?? { ...notesFromBuilds({ projectId, builds: [], issue: () => undefined, release: { id: release.id, label: release.label, channel: release.channel } }), builds: fin.builds };
      const rendered = this.render(projectId, releaseId, { format: 'md', revision: fin.revision }), plain = this.render(projectId, releaseId, { format: 'txt', revision: fin.revision });
      return { doc, release: head, notesRevision: fin.revision, saved: !!frozen, frozen: true, savedBody: fin.text, markdown: rendered.text, text: plain.text };
    }
    const builds = release.buildIds.flatMap((id) => { try { return [this.svc.build(projectId, id)]; } catch { return []; } });
    const fresh = notesFromBuilds({ projectId, builds, issue: this.facts(projectId), release: { id: release.id, label: release.label, channel: release.channel } });
    const saved = this.matching(projectId, release, release.notes.draftRevision);
    const doc = mergeNotes(saved?.doc, fresh);
    const label = this.label(projectId, release, 'Draft', release.notes.draftRevision, doc.builds.map((b) => b.label));
    const body = notesBody(doc);
    return { doc, release: head, notesRevision: release.notes.draftRevision, saved: !!saved, frozen: false, savedBody: release.notes.draft, markdown: renderNotes(body, label, 'md', draftChecks(doc)), text: renderNotes(body, label, 'txt', draftChecks(doc)) };
  }

  /**
   * Saves an edited draft as the release's notes text, with the release's expected revision. The edit is applied to the
   * draft the builds' contents give now: no item they do not hold can be added, by anyone; an agent or assistant may only
   * reword items. The text goes through the service's updateRelease (which refuses a finalized release), and the
   * structured draft is kept for that new notes revision.
   */
  saveDraft(projectId: string, releaseId: string, input: NotesEdit & { expectedRevision: number }, actor: IssueActor): ReleaseDraftView {
    if (actor.kind === 'import' || actor.kind === 'collector') throw coded('Release notes are written by the owner, or reworded by an agent; an import or a collector writes none.', 'FORBIDDEN');
    const release = this.release(projectId, releaseId);
    if (release.state === 'finalized') throw coded(`Release ${release.label} is finalized: its notes are frozen. Start a new release for different notes.`, 'CONFLICT');
    if (release.revision !== input.expectedRevision) throw coded(`Release ${release.label} was changed elsewhere since it was opened.`, 'CONFLICT', { current: release });
    const base = this.draftForRelease(projectId, releaseId).doc;
    const { doc, problems, refused } = applyNotesEdit(base, { items: input.items, ...(input.intro !== undefined ? { intro: input.intro } : {}) }, actor.kind === 'owner' ? 'owner' : 'helper');
    if (!doc) throw coded(`Nothing was saved. ${problems.join(' ')}`, refused ? 'FORBIDDEN' : 'BAD_REQUEST', { issues: problems });
    const body = notesBody(doc);
    if (body.length > 40_000) throw coded('These notes are longer than 40 000 characters. Nothing was saved.', 'TOO_LARGE');
    const next = this.svc.updateRelease(projectId, releaseId, { expectedRevision: input.expectedRevision, notesDraft: body }, actor, { notesFromDraft: true });
    this.keep(projectId, releaseId, { revision: next.notes.draftRevision, doc: { ...doc, generatedAt: new Date().toISOString() }, body, builds: doc.builds, savedAt: new Date().toISOString(), by: { kind: actor.kind, id: actor.id, label: actor.label, via: actor.via } }, next);
    return this.draftForRelease(projectId, releaseId);
  }

  private keep(projectId: string, releaseId: string, rev: StoredRevision, release: ReleaseRecord) {
    const all = this.read(projectId);
    const list = (all.releases[releaseId]?.revisions ?? []).filter((r) => r.revision !== rev.revision);
    list.push(rev);
    list.sort((a, b) => a.revision - b.revision);
    const keepFinal = release.notes.finalized?.revision;
    while (list.length > NOTES_LIMITS.revisionsKept) { const at = list.findIndex((r) => r.revision !== keepFinal); if (at < 0) break; list.splice(at, 1); }
    all.releases[releaseId] = { revisions: list };
    writeJsonAtomic(this.file(projectId), all);
  }

  /** Every notes revision that can be rendered exactly: the current draft, the finalized one, and older saved drafts. */
  revisions(projectId: string, releaseId: string): NotesRevisionInfo[] {
    const release = this.release(projectId, releaseId);
    const out = new Map<number, NotesRevisionInfo>();
    for (const s of this.stored(projectId, releaseId)) if (this.matching(projectId, release, s.revision)) out.set(s.revision, { revision: s.revision, state: release.notes.finalized?.revision === s.revision ? 'Finalized' : 'Draft', current: s.revision === release.notes.draftRevision, savedAt: s.savedAt, builds: s.builds.map((b) => b.label), structured: true });
    if (!out.has(release.notes.draftRevision)) out.set(release.notes.draftRevision, { revision: release.notes.draftRevision, state: release.notes.finalized?.revision === release.notes.draftRevision ? 'Finalized' : 'Draft', current: true, builds: this.buildLabels(projectId, release.buildIds), structured: false });
    const fin = release.notes.finalized;
    if (fin && !out.has(fin.revision)) out.set(fin.revision, { revision: fin.revision, state: 'Finalized', current: fin.revision === release.notes.draftRevision, savedAt: fin.at, builds: fin.builds.map((b) => b.label), structured: false });
    return [...out.values()].sort((a, b) => b.revision - a.revision);
  }
  private buildLabels(projectId: string, ids: readonly string[]) { return ids.map((id) => { try { return this.svc.build(projectId, id).label; } catch { return id.slice(0, 12); } }); }
  private label(projectId: string, release: ReleaseRecord, state: 'Draft' | 'Finalized', revision: number, builds: string[]): NotesLabel {
    const fin = release.notes.finalized;
    return { state, project: this.projectName(projectId), release: release.label, channel: release.channel, builds, revision, ...(state === 'Finalized' && fin ? { at: fin.at, by: fin.by.label } : {}) };
  }

  /**
   * One notes revision exactly, as Markdown or plain text, labelled Draft or Finalized with the release, channel, builds
   * and revision it came from. Default: the finalized revision when there is one, else the current draft.
   */
  render(projectId: string, releaseId: string, opts: { format: 'md' | 'txt'; revision?: number }): { text: string; fileName: string; state: 'Draft' | 'Finalized'; revision: number } {
    const release = this.release(projectId, releaseId), fin = release.notes.finalized;
    const revision = opts.revision ?? fin?.revision ?? release.notes.draftRevision;
    if (!Number.isInteger(revision) || revision < 1) throw coded('Not a notes revision.', 'BAD_REQUEST');
    const state: 'Draft' | 'Finalized' = fin?.revision === revision ? 'Finalized' : 'Draft';
    const stored = this.matching(projectId, release, revision);
    let body: string, builds: string[], checks: string[] = [];
    if (state === 'Finalized' && fin) { body = fin.text; builds = fin.builds.map((b) => b.label); }
    else if (stored) { body = stored.body; builds = stored.builds.map((b) => b.label); checks = draftChecks(stored.doc); }
    else if (revision === release.notes.draftRevision) { body = release.notes.draft; builds = this.buildLabels(projectId, release.buildIds); }
    else throw coded(`Notes revision ${revision} of ${release.label} is not kept.`, 'GONE');
    const label = this.label(projectId, release, state, revision, builds);
    return { text: renderNotes(body || 'No user-facing changes are listed.', label, opts.format, checks), fileName: notesFileName(label, opts.format), state, revision };
  }

  /** A planned version's intended scope as a planning preview (never notes, never saved). */
  preview(projectId: string, versionId: string): { doc: NotesDoc; markdown: string; text: string; fileName: string } {
    const version = this.svc.versions(projectId).find((v) => v.id === versionId);
    if (!version) throw coded('Planned version not found.', 'NOT_FOUND');
    const facts = this.facts(projectId);
    const issues = this.svc.list({ projectId, targetVersionId: versionId, limit: ISSUE_LIMITS.page.max }).items.map((i) => facts(i.id)).filter((f): f is NotesIssueFacts => !!f);
    const doc = notesPreviewFromVersion({ projectId, version: { id: version.id, label: version.label }, issues });
    const label: NotesLabel = { state: 'Preview', project: this.projectName(projectId), plannedVersion: version.label, builds: [] };
    const body = notesBody(doc), checks = draftChecks(doc);
    return { doc, markdown: renderNotes(body, label, 'md', checks), text: renderNotes(body, label, 'txt', checks), fileName: notesFileName(label, 'md') };
  }
}

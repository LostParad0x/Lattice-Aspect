import { ISSUE_LIMITS, effectiveMembership, type BuildRecord, type IssueStatus, type IssueType, type MembershipBasis, type MembershipCertainty } from './issues.js';

/**
 * Release notes (2026-11-19; docs/issues/notes/F.md, assignment section 10): pure functions every surface shares. A draft
 * is built from what the selected builds actually hold (each build's effective membership, corrections applied); a planning
 * preview is built from what a planned version intends, and is always labelled a preview, never notes.
 *
 * What may enter notes: an issue's user-facing release-note text, its key and its title, and nothing else. Cause analysis,
 * the technical resolution, logs, evidence and verification records never do: the functions here are never handed them.
 *
 * Each item carries how sure the build is that it holds the issue. Only a confirmed item is included by default; a
 * candidate, uncertain or manually asserted one is shown, marked and left out until the owner includes it on purpose. An
 * included item with no release-note text is flagged (its title stands in, and the draft says so).
 *
 * A notes revision is rendered exactly: the body saved with that revision (Markdown), its plain-text form, and a header
 * that says Draft or Finalized (or Preview), the release, the channel, the builds and the revision it came from.
 */

export const NOTES_FORMAT = 'agentic-os.release-notes' as const;
export const NOTES_VERSION = 1;
export const NOTES_LIMITS = { items: 500, text: ISSUE_LIMITS.releaseNote, intro: 4000, revisionsKept: 50 } as const;

export const NOTES_GROUPS = ['fixes', 'improvements', 'new', 'other'] as const;
export type NotesGroup = (typeof NOTES_GROUPS)[number];
export const NOTES_GROUP_LABEL: Record<NotesGroup, string> = { fixes: 'Fixes', improvements: 'Improvements', new: 'New', other: 'Other changes' };
/** Grouped for the people reading the notes: a bug's fix, an improvement, something new (an idea built), the rest. */
export const groupOf = (type: IssueType): NotesGroup => (type === 'bug' ? 'fixes' : type === 'improvement' ? 'improvements' : type === 'idea' ? 'new' : 'other');

/** How sure the selected builds are that they hold an item ('planned': a preview's intended scope, nothing built). */
export type NotesCertainty = Exclude<MembershipCertainty, 'excluded'> | 'planned';
export const NOTES_CERTAINTY_LABEL: Record<NotesCertainty, string> = {
  confirmed: 'In the build (confirmed)', manual: 'Asserted manually', candidate: 'Possibly in the build (candidate)', uncertain: 'Inclusion uncertain', planned: 'Planned, not built',
};
const RANK: Record<NotesCertainty, number> = { confirmed: 4, manual: 3, candidate: 2, uncertain: 1, planned: 0 };
/** Only a confirmed item goes in without the owner choosing it. */
export const includedByDefault = (c: NotesCertainty) => c === 'confirmed';

/** What notes may read of an issue: its key, title, type, user-facing note and status. Nothing technical. */
export interface NotesIssueFacts { id: string; key: string; title: string; type: IssueType; releaseNote?: string; status?: IssueStatus }

export interface NotesItem {
  issueId: string; key: string; title: string; type: IssueType; group: NotesGroup;
  /** The issue's own release-note text when the draft was made. */
  note?: string;
  /** The draft's own wording for this item (the owner's, or an agent's text edit), used instead of the note. */
  text?: string;
  certainty: NotesCertainty; basis?: MembershipBasis;
  /** The builds (labels) of the selection that hold it, and the attempt numbers they hold. */
  builds: string[]; attempts: number[];
  included: boolean; defaultIncluded: boolean;
  /** Included with no release-note text and no wording of the draft's own: its title stands in. */
  missingNote: boolean;
  /** The issue record could not be read (its title and note are unknown); never included by default. */
  unreadable?: boolean;
  /** Appeared since the saved draft (a refresh). */
  isNew?: boolean;
}

export interface NotesDoc {
  format: typeof NOTES_FORMAT; version: number;
  /** draft: from a build selection's actual contents; preview: a planned version's intended scope (never notes). */
  kind: 'draft' | 'preview';
  projectId: string;
  release?: { id: string; label: string; channel: string };
  plannedVersion?: { id: string; label: string };
  builds: Array<{ buildId: string; label: string }>;
  intro: string;
  items: NotesItem[];
  /** Items a saved draft had that the builds no longer hold (after a correction): listed, never rendered. */
  dropped: Array<{ issueId: string; key: string; title: string }>;
  generatedAt: string;
}

const oneLine = (s: string | undefined) => (s ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
const keyNumber = (key: string) => Number(/-(\d+)$/.exec(key)?.[1] ?? 0);
const order = (a: NotesItem, b: NotesItem) => NOTES_GROUPS.indexOf(a.group) - NOTES_GROUPS.indexOf(b.group) || keyNumber(a.key) - keyNumber(b.key) || a.key.localeCompare(b.key);
const missing = (i: Pick<NotesItem, 'included' | 'note' | 'text'>) => i.included && !oneLine(i.text) && !oneLine(i.note);

/**
 * A draft from the actual contents of the selected builds: one item per issue any of them holds (an excluded membership
 * is not contents), with the strongest certainty the selection has for it. Changes nothing anywhere.
 */
export function notesFromBuilds(input: {
  projectId: string;
  builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label' | 'membership' | 'corrections'>>;
  issue: (issueId: string) => NotesIssueFacts | undefined;
  release?: { id: string; label: string; channel: string };
  at?: string;
}): NotesDoc {
  const byIssue = new Map<string, NotesItem>();
  for (const b of input.builds) {
    for (const m of effectiveMembership(b)) {
      if (m.certainty === 'excluded') continue;
      const certainty = m.certainty as NotesCertainty;
      const have = byIssue.get(m.issueId);
      if (have) {
        if (!have.builds.includes(b.label)) have.builds.push(b.label);
        if (m.attemptNumber && !have.attempts.includes(m.attemptNumber)) have.attempts.push(m.attemptNumber);
        if (RANK[certainty] > RANK[have.certainty]) { have.certainty = certainty; have.basis = m.basis; }
        continue;
      }
      const facts = input.issue(m.issueId);
      const type = facts?.type ?? 'general';
      byIssue.set(m.issueId, {
        issueId: m.issueId, key: facts?.key ?? (m.issueKey || m.issueId), title: facts ? oneLine(facts.title) : (m.issueKey || 'An issue that could not be read'), type, group: groupOf(type),
        ...(facts?.releaseNote && oneLine(facts.releaseNote) ? { note: oneLine(facts.releaseNote) } : {}),
        certainty, basis: m.basis, builds: [b.label], attempts: m.attemptNumber ? [m.attemptNumber] : [],
        included: false, defaultIncluded: false, missingNote: false, ...(facts ? {} : { unreadable: true }),
      });
    }
  }
  const items = [...byIssue.values()].slice(0, NOTES_LIMITS.items).map((i) => {
    const on = includedByDefault(i.certainty) && !i.unreadable;
    return { ...i, included: on, defaultIncluded: on, missingNote: missing({ ...i, included: on }) };
  }).sort(order);
  return {
    format: NOTES_FORMAT, version: NOTES_VERSION, kind: 'draft', projectId: input.projectId, ...(input.release ? { release: input.release } : {}),
    builds: input.builds.map((b) => ({ buildId: b.buildId, label: b.label })), intro: '', items, dropped: [], generatedAt: input.at ?? new Date().toISOString(),
  };
}

/**
 * A planning preview from a planned version's intended scope: what is planned, not what was built. Labelled a preview
 * everywhere it is shown or rendered; it is never saved as a release's notes.
 */
export function notesPreviewFromVersion(input: { projectId: string; version: { id: string; label: string }; issues: readonly NotesIssueFacts[]; at?: string }): NotesDoc {
  const items: NotesItem[] = input.issues.slice(0, NOTES_LIMITS.items).map((f) => {
    const note = oneLine(f.releaseNote);
    return { issueId: f.id, key: f.key, title: oneLine(f.title), type: f.type, group: groupOf(f.type), ...(note ? { note } : {}), certainty: 'planned' as const, builds: [], attempts: [], included: true, defaultIncluded: true, missingNote: !note };
  }).sort(order);
  return { format: NOTES_FORMAT, version: NOTES_VERSION, kind: 'preview', projectId: input.projectId, plannedVersion: input.version, builds: [], intro: '', items, dropped: [], generatedAt: input.at ?? new Date().toISOString() };
}

/**
 * A refresh: the draft made again from the builds' contents now, keeping what the saved draft decided (each item's
 * inclusion and wording, the introduction). An item the builds no longer hold is listed as dropped; a new one comes in
 * with its default and is marked new. Membership is read, never changed.
 */
export function mergeNotes(saved: NotesDoc | undefined, fresh: NotesDoc): NotesDoc {
  if (!saved) return fresh;
  const prior = new Map(saved.items.map((i) => [i.issueId, i]));
  const items = fresh.items.map((i) => {
    const p = prior.get(i.issueId);
    if (!p) return { ...i, isNew: true };
    const next = { ...i, included: p.included, ...(p.text ? { text: p.text } : {}) };
    return { ...next, missingNote: missing(next) };
  });
  const still = new Set(fresh.items.map((i) => i.issueId));
  const dropped = saved.items.filter((i) => !still.has(i.issueId)).map((i) => ({ issueId: i.issueId, key: i.key, title: i.title }));
  return { ...fresh, intro: saved.intro, items, dropped };
}

/** An edit of a draft: the introduction, and per item whether it is included and the draft's own wording (null clears it). */
export interface NotesEdit { intro?: string; items: Array<{ issueId: string; included?: boolean; text?: string | null }> }

/**
 * Applies an edit to the draft the builds' contents give (base): nobody can add an item the selected builds do not hold.
 * The owner may include, leave out and reword items and write the introduction. A helper (an agent or assistant) may only
 * reword items: what is included, and the introduction, stay as they are, so an agent can never change what the notes
 * say shipped or add something that did not.
 */
export function applyNotesEdit(base: NotesDoc, edit: NotesEdit, role: 'owner' | 'helper'): { doc?: NotesDoc; problems: string[]; refused: boolean } {
  const problems: string[] = [];
  let refused = false;
  if (base.kind !== 'draft') return { problems: ['A planning preview is not notes and cannot be saved.'], refused: false };
  const byId = new Map(base.items.map((i) => [i.issueId, i]));
  const seen = new Set<string>();
  const items = base.items.map((i) => ({ ...i }));
  const at = new Map(items.map((i, n) => [i.issueId, n]));
  for (const e of edit.items) {
    if (seen.has(e.issueId)) { problems.push(`${byId.get(e.issueId)?.key ?? e.issueId} is named twice.`); continue; }
    seen.add(e.issueId);
    const cur = byId.get(e.issueId);
    if (!cur) { problems.push(`${e.issueId} is not in the selected builds' contents. Notes describe only what the builds hold; reconcile the build to change its contents.`); continue; }
    const item = items[at.get(e.issueId)!]!;
    if (e.included !== undefined && e.included !== cur.included) {
      if (role === 'helper') { problems.push(`An agent cannot change whether ${cur.key} is included; only the owner decides what the notes list.`); refused = true; }
      else item.included = e.included;
    }
    if (e.text !== undefined) {
      const text = e.text === null ? '' : oneLine(e.text);
      if (text.length > NOTES_LIMITS.text) problems.push(`The wording for ${cur.key} is longer than ${NOTES_LIMITS.text} characters.`);
      else if (text) item.text = text; else delete item.text;
    }
    item.missingNote = missing(item);
  }
  let intro = base.intro;
  if (edit.intro !== undefined && edit.intro !== base.intro) {
    if (role === 'helper') { problems.push('An agent cannot write the introduction; only the owner does.'); refused = true; }
    else if (edit.intro.length > NOTES_LIMITS.intro) problems.push(`The introduction is longer than ${NOTES_LIMITS.intro} characters.`);
    else intro = edit.intro.replace(/\r\n?/g, '\n').trim();
  }
  if (problems.length) return { problems, refused };
  return { doc: { ...base, intro, items }, problems: [], refused: false };
}

/** The items a rendering lists: the included ones, by group. */
export function groupedItems(doc: Pick<NotesDoc, 'items'>): Array<{ group: NotesGroup; label: string; items: NotesItem[] }> {
  return NOTES_GROUPS.map((g) => ({ group: g, label: NOTES_GROUP_LABEL[g], items: doc.items.filter((i) => i.included && i.group === g) })).filter((g) => g.items.length);
}
const itemLine = (i: NotesItem) => `- ${oneLine(i.text) || oneLine(i.note) || oneLine(i.title)} (${i.key})`;

/** The notes themselves, in Markdown: the introduction, then each group's included items. This is what a revision keeps. */
export function notesBody(doc: Pick<NotesDoc, 'items' | 'intro'>): string {
  const parts: string[] = [];
  if (doc.intro.trim()) parts.push(doc.intro.trim());
  const groups = groupedItems(doc);
  if (!groups.length) parts.push('No user-facing changes are listed.');
  for (const g of groups) parts.push(`## ${g.label}\n\n${g.items.map(itemLine).join('\n')}`);
  return parts.join('\n\n');
}

/** Markdown notes as plain text: the headings lose their marks; nothing else is changed. */
export function markdownToPlain(md: string): string {
  return md.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/^#{1,6}\s+/, '')).join('\n');
}

/** What a draft's reviewer should know before finalizing: included items whose inclusion is not confirmed, missing notes. */
export function draftChecks(doc: Pick<NotesDoc, 'items' | 'kind'>): string[] {
  const out: string[] = [];
  for (const i of doc.items) {
    if (!i.included) continue;
    if (doc.kind === 'draft' && i.certainty !== 'confirmed') out.push(`${i.key} is included, but the selected builds hold it as ${NOTES_CERTAINTY_LABEL[i.certainty].toLowerCase()}.`);
    if (i.missingNote) out.push(`${i.key} has no release-note text; its title is shown.`);
  }
  const left = doc.kind === 'draft' ? doc.items.filter((i) => !i.included && i.certainty !== 'confirmed').length : 0;
  if (left) out.push(`${left} item${left === 1 ? ' is' : 's are'} in the builds with unconfirmed inclusion and left out.`);
  return out;
}

/** Where a rendering came from: said at its top, so a copied or saved file always says what it is. */
export interface NotesLabel {
  state: 'Draft' | 'Finalized' | 'Preview';
  project: string; release?: string; channel?: string; plannedVersion?: string;
  builds: string[]; revision?: number; at?: string; by?: string;
}

const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');
function labelLine(l: NotesLabel): string {
  const bits = [
    l.state === 'Finalized' ? `Finalized${l.at ? ` ${day(l.at)}` : ''}${l.by ? ` by ${l.by}` : ''}` : l.state === 'Draft' ? 'Draft, not finalized' : 'Planning preview of intended scope, not release notes',
    l.project, ...(l.channel ? [`channel ${l.channel}`] : []), ...(l.plannedVersion ? [`planned version ${l.plannedVersion}`] : []),
    l.state === 'Preview' ? 'nothing here was built' : l.builds.length ? `build${l.builds.length === 1 ? '' : 's'} ${l.builds.join(', ')}` : 'no builds selected',
    ...(l.revision !== undefined ? [`notes revision ${l.revision}`] : []),
  ];
  return bits.join(' · ');
}

/**
 * One rendering of a notes revision (or a preview): a title, the label line, the body, and for a draft or preview the
 * checks that are not part of the notes. `body` is Markdown; plain text is the same with the heading marks removed.
 */
export function renderNotes(body: string, label: NotesLabel, format: 'md' | 'txt', checks: readonly string[] = []): string {
  const name = label.release ?? label.plannedVersion ?? label.project;
  const title = label.state === 'Preview' ? `Planning preview: ${name}` : `Release notes: ${name}`;
  const tail = label.state !== 'Finalized' && checks.length ? `\n\n---\n\n${label.state === 'Preview' ? 'Preview' : 'Draft'} check (not part of the notes):\n${checks.map((c) => `- ${c}`).join('\n')}` : '';
  if (format === 'md') return `# ${title}\n\n**${labelLine(label)}**\n\n${body.trim()}${tail}\n`;
  return `${title}\n${labelLine(label)}\n\n${markdownToPlain(body).trim()}${tail}\n`;
}

/** A download's file name: letters, digits, dots and dashes only, never a path. */
export function notesFileName(label: NotesLabel, format: 'md' | 'txt'): string {
  const safe = (s: string) => s.normalize('NFKD').replace(/[^A-Za-z0-9.-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'x';
  const what = label.state === 'Preview' ? `${safe(label.plannedVersion ?? 'version')}-planning-preview` : `${safe(label.release ?? 'release')}-notes-r${label.revision ?? 0}-${label.state === 'Finalized' ? 'final' : 'draft'}`;
  return `${safe(label.project)}-${what}.${format}`;
}

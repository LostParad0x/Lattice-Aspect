import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { IssueListItem, VersionView } from '@shared/issues';
import { applyNotesEdit, notesFromBuilds } from '@shared/release-notes';
import { editOf, isDirty, NotesExportBar, NotesItemsView, sameNotesReview } from '../NotesEditor';
import { compareScope, notesActionLabel } from '../view';
import { build } from '../../issues/__tests__/issues-fixtures';

/**
 * Planned against built, and the notes editor's pieces (docs/issues/notes/B2.md "Tests"): the three-way comparison from
 * a version's records; notes items with uncertain ones left out by default and marked, a missing note flagged with a way
 * to the issue, the owner's include and exclude as an edit on F's draft model, and Copy and Download labelled with exactly
 * which revision, Draft or Finalized.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const item = (id: string, key: string, over: Partial<IssueListItem> = {}): IssueListItem => ({ id, projectId: 'agentic-os', projectName: 'Lattice Aspect', key, number: Number(key.split('-')[1]), title: `Title of ${key}`, type: 'bug', priority: 'none', labels: [], status: 'in-progress', teamIds: [], owners: [], archived: false, createdAt: '', updatedAt: '', revision: 1, evidence: 0, ...over });
const mem = (issueId: string, key: string, certainty: 'confirmed' | 'candidate' | 'uncertain' | 'manual' | 'excluded') => ({ issueId, issueKey: key, attemptId: `att_${issueId}`, attemptNumber: 1, basis: 'integration' as const, certainty, why: 'w' });

describe('planned against built', () => {
  const view: Pick<VersionView, 'planned' | 'built'> = {
    planned: [item('i1', 'AOS-1'), item('i2', 'AOS-2'), item('i3', 'AOS-3', { status: 'closed' })],
    built: [
      { buildId: 'bld_104', label: 'B104', builtAt: '', membership: [mem('i1', 'AOS-1', 'candidate'), mem('i9', 'AOS-9', 'confirmed')] },
      { buildId: 'bld_105', label: 'B105', builtAt: '', membership: [mem('i1', 'AOS-1', 'confirmed'), mem('i3', 'AOS-3', 'excluded'), mem('i8', 'AOS-8', 'uncertain')] },
    ],
  };
  it('planned-not-built, built (with each build’s certainty and the strongest), built-not-planned; excluded is not built', () => {
    const c = compareScope(view);
    expect(c.built.map((r) => [r.key, r.certainty, r.builds])).toEqual([['AOS-1', 'confirmed', [{ label: 'B104', certainty: 'candidate' }, { label: 'B105', certainty: 'confirmed' }]]]);
    expect(c.plannedNotBuilt.map((r) => r.key)).toEqual(['AOS-2', 'AOS-3']);
    expect(c.builtNotPlanned.map((r) => [r.key, r.certainty])).toEqual([['AOS-8', 'uncertain'], ['AOS-9', 'confirmed']]);
  });
  it('moving planned scope changes no build: comparing again after AOS-2 moves away leaves every build as it was', () => {
    const before = JSON.stringify(view.built);
    const moved = compareScope({ ...view, planned: view.planned.filter((i) => i.id !== 'i2') });
    expect(moved.plannedNotBuilt.map((r) => r.key)).toEqual(['AOS-3']);
    expect(JSON.stringify(view.built)).toBe(before);
  });
});

describe('notes: inclusion, marks and missing notes on F’s draft', () => {
  const b105 = build('B105', 'bld_105', [mem('i1', 'AOS-1', 'confirmed'), mem('i2', 'AOS-2', 'uncertain'), mem('i3', 'AOS-3', 'candidate'), mem('i4', 'AOS-4', 'manual')]);
  const facts: Record<string, { key: string; title: string; releaseNote?: string }> = { i1: { key: 'AOS-1', title: 'Filter lost', releaseNote: 'The board keeps its filter.' }, i2: { key: 'AOS-2', title: 'Crash on start' }, i3: { key: 'AOS-3', title: 'Slow list', releaseNote: 'Lists open faster.' }, i4: { key: 'AOS-4', title: 'New icon' } };
  const doc = notesFromBuilds({ projectId: 'agentic-os', builds: [b105], issue: (id) => ({ id, type: 'bug', ...facts[id]! }), release: { id: 'rel_1', label: '0.3.0', channel: 'stable' } });

  it('only the confirmed item is in by default; uncertain, candidate and manual are listed, marked and left out', () => {
    const out = text(html(createElement(NotesItemsView, { doc, frozen: false, onToggle: () => undefined, onIssue: () => undefined })));
    expect(out).toContain('Included AOS-1 In the build (confirmed)');
    expect(out).toContain('Left out AOS-2 Inclusion uncertain left out by default: inclusion not confirmed');
    expect(out).toContain('Left out AOS-3 Possibly in the build (candidate)');
    expect(out).toContain('Left out AOS-4 Asserted manually');
    const raw = html(createElement(NotesItemsView, { doc, frozen: false, onToggle: () => undefined }));
    expect(raw).toContain('aria-label="Include AOS-2 in the notes"');
  });

  it('including an item with no release note flags it, with a way to the issue’s own text', () => {
    const edit = editOf(doc, { i2: { included: true } }, undefined);
    expect(edit).toEqual({ items: [{ issueId: 'i2', included: true }] });
    expect(isDirty(edit)).toBe(true);
    const next = applyNotesEdit(doc, edit, 'owner').doc!;
    const out = text(html(createElement(NotesItemsView, { doc: next, frozen: false, onToggle: () => undefined, onIssue: () => undefined })));
    expect(out).toContain('Included AOS-2 Inclusion uncertain');
    expect(out).toContain('No release note: its title stands in');
    expect(out).toContain('Write its release note');
    // excluding the confirmed one is the owner's choice too
    expect(applyNotesEdit(doc, editOf(doc, { i1: { included: false } }, undefined), 'owner').doc!.items.find((i) => i.issueId === 'i1')!.included).toBe(false);
    // an edit that changes nothing is not an edit
    expect(isDirty(editOf(doc, { i1: { included: true } }, ''))).toBe(false);
  });

  it('binds confirmation to one saved body and release even as the live view refreshes', () => {
    const d = { doc, release: { id: 'rel_1', label: '0.3.0', channel: 'stable', state: 'draft' as const, revision: 4 }, notesRevision: 2,
      saved: true, frozen: false, savedBody: 'Reviewed.', markdown: 'Draft export', text: 'Draft export', revisions: [] };
    expect(sameNotesReview(d, { ...d, markdown: 'New advisory' })).toBe(true);
    expect(sameNotesReview(d, { ...d, release: { ...d.release, revision: 5 } })).toBe(false); // builds only
    expect(sameNotesReview(d, { ...d, notesRevision: 3, savedBody: 'Changed.' })).toBe(false);
    expect(sameNotesReview(d, { ...d, savedBody: 'Different text.' })).toBe(false);
    expect(sameNotesReview(d, { ...d, frozen: true })).toBe(false);
    expect(sameNotesReview(d, { ...d, release: { ...d.release, id: 'rel_2' } })).toBe(false);
    expect(sameNotesReview(d, { ...d, doc: { ...doc, projectId: 'elsewhere' } })).toBe(false);
  });

  it('finalized notes are frozen: no include boxes, each item says listed or not', () => {
    const out = html(createElement(NotesItemsView, { doc, frozen: true }));
    expect(out).not.toContain('type="checkbox"');
    expect(text(out)).toContain('Listed AOS-1');
    expect(text(out)).toContain('Not listed AOS-2');
  });

  it('Copy and Download name the format and exactly which revision, Draft or Finalized; Download links that revision', () => {
    expect(notesActionLabel('Copy', 'md', { state: 'Draft', revision: 3 })).toBe('Copy Markdown (Draft, revision 3)');
    expect(notesActionLabel('Download', 'txt', { state: 'Finalized', revision: 2 })).toBe('Download plain text (Finalized, revision 2)');
    const revisions = [{ revision: 3, state: 'Draft' as const, current: true, builds: ['B105'], structured: true }, { revision: 2, state: 'Finalized' as const, current: false, builds: ['B105'], structured: true }];
    const draft = html(createElement(NotesExportBar, { projectId: 'agentic-os', releaseId: 'rel_1', revisions, selected: 3, onSelect: () => undefined, onCopy: () => undefined }));
    expect(text(draft)).toContain('Copy Markdown (Draft, revision 3)');
    expect(text(draft)).toContain('Download plain text (Draft, revision 3)');
    expect(draft).toContain('href="/api/issues/projects/agentic-os/releases/rel_1/notes?format=md&revision=3&download=1"');
    const fin = html(createElement(NotesExportBar, { projectId: 'agentic-os', releaseId: 'rel_1', revisions, selected: 2, onSelect: () => undefined, onCopy: () => undefined, dirty: true }));
    expect(text(fin)).toContain('Copy Markdown (Finalized, revision 2)');
    expect(fin).toContain('href="/api/issues/projects/agentic-os/releases/rel_1/notes?format=txt&revision=2&download=1"');
    expect(text(fin)).toContain('Copy and Download take the saved revision, not your unsaved changes.');
  });
});

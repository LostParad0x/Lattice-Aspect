import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agent, importer, issuesApp, key, owner, ORIGIN } from './issues-fixture.js';
import { notesFor } from '../issues/notes.js';
import type { IssueService } from '../issues/service.js';
import type { BuildMembership, BuildRecord, IssueType } from '../../shared/issues.js';
import { applyNotesEdit, draftChecks, markdownToPlain, mergeNotes, notesBody, notesFileName, notesFromBuilds, renderNotes, type NotesIssueFacts } from '../../shared/release-notes.js';

/**
 * Release notes (package F, 2026-11-19; docs/issues/notes/F.md). A draft comes from what the selected builds actually hold
 * (effective membership), each item with its certainty, only confirmed ones included by default; a planning preview is
 * always labelled a preview; an agent can reword but never change what is included or add an item; finalized notes and
 * their builds are frozen (moving planned scope changes nothing in them); every revision renders exactly as Markdown or
 * plain text, labelled Draft or Finalized with its release, channel, builds and revision.
 */
const system: BuildRecord['recordedBy'] = { kind: 'collector', id: 'release-controller', label: 'release controller', via: 'release-controller' };
const member = (issueId: string, issueKey: string, certainty: BuildMembership['certainty'], attemptId = `att_${issueId}`): BuildMembership => ({ issueId, issueKey, attemptId, attemptNumber: 1, basis: 'commit', certainty, why: `fixture: ${certainty}` });
const build = (n: number, membership: BuildMembership[], corrections: BuildRecord['corrections'] = []): BuildRecord => ({
  schema: 1, id: `b_fixture${n}`, buildId: `build-fixture-${String(n).padStart(4, '0')}`, projectId: 'aos', number: n, label: `B${n}`, builtAt: new Date(Date.UTC(2026, 10, 18, n)).toISOString(), recordedAt: new Date().toISOString(),
  provenance: 'observed', recordedBy: system, source: {}, components: [], artifacts: [], ancestry: [], membership, corrections, verification: [],
});
const capture = (svc: IssueService, title: string, type: IssueType, extra: { releaseNote?: string } = {}) => svc.create({ idempotencyKey: key(), projectId: 'aos', title, description: 'INTERNAL-DESCRIPTION', type, priority: 'none', labels: [], status: 'ready', acceptance: [], ...extra }, owner).issue;
const rev = (svc: IssueService, id: string) => svc.get('aos', id).revision;

/** Five issues with a fix each and one build (planted before any build is read) holding them with every certainty. */
function fixture() {
  const f = issuesApp(), svc = f.h.ctx.issues!;
  const one = capture(svc, 'Drop-down closes at once', 'bug', { releaseNote: 'The model drop-down opens again.' });
  const two = capture(svc, 'Faster board', 'improvement');
  const three = capture(svc, 'Export notes', 'idea', { releaseNote: 'Release notes can be exported.' });
  const four = capture(svc, 'Tidy logs', 'general', { releaseNote: 'Logs are tidier.' });
  const five = capture(svc, 'Reverted thing', 'bug', { releaseNote: 'Should never show.' });
  for (const i of [one, two, three, four, five]) svc.reportFix('aos', i.id, { expectedRevision: rev(svc, i.id), idempotencyKey: key(), cause: 'INTERNAL-CAUSE in foo.ts', technical: 'INTERNAL-TECHNICAL resolution', changes: [], checks: [{ command: 'npm test', result: 'INTERNAL-LOG passed', passed: true }], taskIds: [] }, agent());
  svc.addEvidenceText('aos', one.id, { idempotencyKey: key(), kind: 'log-excerpt', name: 'crash.log', text: 'INTERNAL-EVIDENCE stack trace' }, owner);
  const att = (id: string) => svc.get('aos', id).currentAttemptId!;
  const b1 = build(1, [member(one.id, 'AOS-1', 'confirmed', att(one.id)), member(two.id, 'AOS-2', 'candidate', att(two.id)), member(three.id, 'AOS-3', 'manual', att(three.id)), member(five.id, 'AOS-5', 'confirmed', att(five.id))],
    [{ id: 'cor_1', issueId: five.id, attemptId: att(five.id), certainty: 'excluded', basis: 'commit', note: 'reverted before the build', by: owner, at: new Date().toISOString() }]);
  const b2 = build(2, [member(one.id, 'AOS-1', 'confirmed', att(one.id)), member(four.id, 'AOS-4', 'uncertain', att(four.id))]);
  svc.store.writeBuild(b1); svc.store.writeBuild(b2);
  return { f, svc, one, two, three, four, five };
}

describe('notes from the actual contents (pure)', () => {
  const facts = new Map<string, NotesIssueFacts>([
    ['i1', { id: 'i1', key: 'AOS-1', title: 'Crash', type: 'bug', releaseNote: 'No more crash.' }],
    ['i2', { id: 'i2', key: 'AOS-2', title: 'Speed', type: 'improvement' }],
    ['i3', { id: 'i3', key: 'AOS-3', title: 'Idea', type: 'idea', releaseNote: 'A new thing.' }],
  ]);
  const doc = notesFromBuilds({ projectId: 'aos', builds: [build(7, [member('i1', 'AOS-1', 'confirmed'), member('i2', 'AOS-2', 'candidate'), member('i3', 'AOS-3', 'uncertain')])], issue: (id) => facts.get(id) });

  it('includes only confirmed items by default; candidate and uncertain ones are marked and left out until included on purpose', () => {
    expect(doc.items.map((i) => [i.key, i.certainty, i.included, i.group])).toEqual([['AOS-1', 'confirmed', true, 'fixes'], ['AOS-2', 'candidate', false, 'improvements'], ['AOS-3', 'uncertain', false, 'new']]);
    expect(notesBody(doc)).toBe('## Fixes\n\n- No more crash. (AOS-1)');
    expect(draftChecks(doc)).toEqual(['2 items are in the builds with unconfirmed inclusion and left out.']);
    const on = applyNotesEdit(doc, { items: [{ issueId: 'i2', included: true }, { issueId: 'i3', included: true }] }, 'owner').doc!;
    expect(on.items.find((i) => i.key === 'AOS-2')).toMatchObject({ included: true, missingNote: true });
    expect(notesBody(on)).toBe('## Fixes\n\n- No more crash. (AOS-1)\n\n## Improvements\n\n- Speed (AOS-2)\n\n## New\n\n- A new thing. (AOS-3)');
    expect(draftChecks(on)).toEqual(['AOS-2 is included, but the selected builds hold it as possibly in the build (candidate).', 'AOS-2 has no release-note text; its title is shown.', 'AOS-3 is included, but the selected builds hold it as inclusion uncertain.']);
  });

  it('a helper can reword but not include, exclude, add or write the introduction; nobody can add an item the builds do not hold', () => {
    expect(applyNotesEdit(doc, { items: [{ issueId: 'i1', text: 'The crash on start is gone.' }] }, 'helper').doc!.items[0]!.text).toBe('The crash on start is gone.');
    const flipped = applyNotesEdit(doc, { items: [{ issueId: 'i2', included: true }] }, 'helper');
    expect(flipped.refused).toBe(true);
    expect(flipped.doc).toBeUndefined();
    expect(applyNotesEdit(doc, { intro: 'Big release!', items: [] }, 'helper')).toMatchObject({ refused: true });
    for (const role of ['owner', 'helper'] as const) expect(applyNotesEdit(doc, { items: [{ issueId: 'invented', included: true, text: 'A feature that never shipped' }] }, role).problems[0]).toMatch(/not in the selected builds' contents/);
  });

  it('a refresh keeps the saved decisions, brings new items in with their default and lists dropped ones', () => {
    const saved = applyNotesEdit(doc, { intro: 'Hello.', items: [{ issueId: 'i2', included: true, text: 'Quicker board.' }] }, 'owner').doc!;
    const fresh = notesFromBuilds({ projectId: 'aos', builds: [build(8, [member('i1', 'AOS-1', 'confirmed'), member('i2', 'AOS-2', 'confirmed'), member('i9', 'AOS-9', 'confirmed')])], issue: (id) => facts.get(id) });
    const merged = mergeNotes(saved, fresh);
    expect(merged.intro).toBe('Hello.');
    expect(merged.items.map((i) => [i.key, i.included, i.text ?? null, !!i.isNew])).toEqual([['AOS-1', true, null, false], ['AOS-2', true, 'Quicker board.', false], ['AOS-9', false, null, true]]);
    expect(merged.items.find((i) => i.key === 'AOS-9')).toMatchObject({ unreadable: true, defaultIncluded: false });
    expect(merged.dropped).toEqual([{ issueId: 'i3', key: 'AOS-3', title: 'Idea' }]);
  });

  it('renders a Draft and a Finalized revision as Markdown and plain text, each saying where it came from; file names are safe', () => {
    const body = notesBody(doc);
    const draft = renderNotes(body, { state: 'Draft', project: 'Agentic OS', release: '0.3.0', channel: 'desktop', builds: ['B7'], revision: 2 }, 'md', ['AOS-2 has no release-note text; its title is shown.']);
    expect(draft).toBe('# Release notes: 0.3.0\n\n**Draft, not finalized · Agentic OS · channel desktop · build B7 · notes revision 2**\n\n## Fixes\n\n- No more crash. (AOS-1)\n\n---\n\nDraft check (not part of the notes):\n- AOS-2 has no release-note text; its title is shown.\n');
    const fin = renderNotes(body, { state: 'Finalized', project: 'Agentic OS', release: '0.3.0', channel: 'desktop', builds: ['B7', 'B8'], revision: 3, at: '2026-11-19T10:00:00.000Z', by: 'The owner' }, 'txt', ['ignored for finalized']);
    expect(fin).toBe('Release notes: 0.3.0\nFinalized 2026-11-19 by The owner · Agentic OS · channel desktop · builds B7, B8 · notes revision 3\n\nFixes\n\n- No more crash. (AOS-1)\n');
    expect(markdownToPlain('## Fixes\n- a')).toBe('Fixes\n- a');
    expect(notesFileName({ state: 'Draft', project: 'Agentic OS', release: '../0.3 beta', builds: [], revision: 2 }, 'md')).toBe('Agentic-OS-0.3-beta-notes-r2-draft.md');
  });
});

describe('release notes through the service', () => {
  it('a release\'s draft is made from what its builds hold, saved with the expected revision, finalized by the owner and frozen; nothing technical enters', () => {
    const { f, svc, one, two, three, four, five } = fixture();
    const notes = notesFor(svc);
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.0', channel: 'desktop', buildIds: ['B1', 'B2'], notesDraft: '' }, owner).release;
    const view = notes.draftForRelease('aos', release.id);
    expect(view.doc.items.map((i) => [i.key, i.certainty, i.included, i.builds])).toEqual([['AOS-1', 'confirmed', true, ['B1', 'B2']], ['AOS-2', 'candidate', false, ['B1']], ['AOS-3', 'manual', false, ['B1']], ['AOS-4', 'uncertain', false, ['B2']]]);
    expect(view.doc.items.some((i) => i.issueId === five.id)).toBe(false);
    expect(view.savedBody).toBe(''); // suggestions from current builds are not saved text
    expect(view.markdown).not.toBe(view.savedBody);
    // generating changed nothing: no release revision, no build file
    expect(svc.listReleases('aos')[0]!.revision).toBe(1);
    const buildsDir = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos', 'builds');
    const before = fs.readdirSync(buildsDir).map((n) => fs.readFileSync(path.join(buildsDir, n), 'utf8'));
    // a stale save is refused with the current record; a save names the revision it was based on
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 9, items: [] }, owner)).toThrow(/changed elsewhere/);
    const saved = notes.saveDraft('aos', release.id, { expectedRevision: 1, intro: 'A smaller release.', items: [{ issueId: three.id, included: true }, { issueId: two.id, included: true, text: 'The board scrolls faster.' }] }, owner);
    expect(saved.release.revision).toBe(2);
    expect(saved.savedBody).toBe(svc.listReleases('aos')[0]!.notes.draft);
    expect(saved.savedBody).not.toContain('Draft, not finalized');
    expect(() => svc.finalizeRelease('aos', release.id, view.release.revision, owner)).toThrow(/changed elsewhere/);
    expect(saved.notesRevision).toBe(2);
    expect(saved.saved).toBe(true);
    const md = notes.render('aos', release.id, { format: 'md' });
    expect(md).toMatchObject({ state: 'Draft', revision: 2, fileName: 'Agentic-OS-0.3.0-notes-r2-draft.md' });
    expect(md.text).toContain('**Draft, not finalized · Agentic OS · channel desktop · builds B1, B2 · notes revision 2**');
    expect(md.text).toContain('A smaller release.\n\n## Fixes\n\n- The model drop-down opens again. (AOS-1)\n\n## Improvements\n\n- The board scrolls faster. (AOS-2)\n\n## New\n\n- Release notes can be exported. (AOS-3)');
    expect(md.text).toContain('Draft check (not part of the notes):\n- AOS-2 is included, but the selected builds hold it as possibly in the build (candidate).');
    for (const secret of ['INTERNAL-CAUSE', 'INTERNAL-TECHNICAL', 'INTERNAL-LOG', 'INTERNAL-EVIDENCE', 'INTERNAL-DESCRIPTION', 'Should never show', four.title]) expect(md.text).not.toContain(secret);
    // the release record holds the body; finalizing is the service's own owner-only step
    expect(svc.listReleases('aos')[0]!.notes.draft).toBe('A smaller release.\n\n## Fixes\n\n- The model drop-down opens again. (AOS-1)\n\n## Improvements\n\n- The board scrolls faster. (AOS-2)\n\n## New\n\n- Release notes can be exported. (AOS-3)');
    expect(() => svc.finalizeRelease('aos', release.id, 2, agent())).toThrow(/Only the owner/);
    const fin = svc.finalizeRelease('aos', release.id, 2, owner);
    expect(notes.draftForRelease('aos', release.id).savedBody).toBe(saved.savedBody);
    expect(fin.notes.finalized).toMatchObject({ text: saved.savedBody, revision: 2, builds: [{ label: 'B1' }, { label: 'B2' }] });
    const finalMd = notes.render('aos', release.id, { format: 'md' }), finalTxt = notes.render('aos', release.id, { format: 'txt', revision: 2 });
    expect(finalMd.state).toBe('Finalized');
    expect(finalMd.fileName).toBe('Agentic-OS-0.3.0-notes-r2-final.md');
    expect(finalMd.text).toMatch(/^# Release notes: 0\.3\.0\n\n\*\*Finalized 20\d\d-\d\d-\d\d by The owner · Agentic OS · channel desktop · builds B1, B2 · notes revision 2\*\*\n\nA smaller release\.\n\n## Fixes/);
    expect(finalMd.text).not.toContain('Draft check');
    expect(finalTxt.text).toContain('\n\nFixes\n\n- The model drop-down opens again. (AOS-1)\n\nImprovements\n');
    expect(finalTxt.text).not.toContain('## ');
    // frozen: no save, no free-text edit, the draft view answers with the frozen revision
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 3, items: [] }, owner)).toThrow(/finalized/);
    expect(notes.draftForRelease('aos', release.id)).toMatchObject({ frozen: true, notesRevision: 2, saved: true });
    expect(notes.revisions('aos', release.id).map((r) => [r.revision, r.state, r.structured])).toEqual([[2, 'Finalized', true]]);
    expect(fs.readdirSync(buildsDir).map((n) => fs.readFileSync(path.join(buildsDir, n), 'utf8'))).toEqual(before);
    // the first, empty revision was never saved as a draft and its text is gone: said, not invented
    expect(() => notes.render('aos', release.id, { format: 'md', revision: 1 })).toThrow(/revision 1 of 0\.3\.0 is not kept/);
    void one;
  });

  it('an agent rewords but never adds an item or changes what is included; its release-note wording goes through the issue update; membership is untouched', () => {
    const { f, svc, one, two } = fixture();
    const notes = notesFor(svc);
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.1', channel: 'desktop', buildIds: ['B1'], notesDraft: '' }, owner).release;
    const buildFile = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos', 'builds', 'b_fixture1.json'), buildText = fs.readFileSync(buildFile, 'utf8');
    const bot = agent('writer');
    // no item that is not in the selected contents, for an agent or the owner
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [{ issueId: 'iss_invented', included: true, text: 'Teleportation' }] }, bot)).toThrow(/not in the selected builds' contents/);
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [{ issueId: 'iss_invented', included: true }] }, owner)).toThrow(/not in the selected builds' contents/);
    // an issue of the project the builds do not hold is not contents either
    const outside = capture(svc, 'Not built', 'bug', { releaseNote: 'Shipped?' });
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [{ issueId: outside.id, included: true }] }, owner)).toThrow(/not in the selected builds' contents/);
    // no inclusion change and no introduction from an agent
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [{ issueId: two.id, included: true }] }, bot)).toThrow(/only the owner decides/);
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, intro: 'We shipped everything.', items: [] }, bot)).toThrow(/introduction/);
    // nor free text or builds through the release itself, nor notes from an import
    expect(() => svc.updateRelease('aos', release.id, { expectedRevision: 1, notesDraft: '- Teleportation (AOS-99)' }, bot)).toThrow(/only through the notes draft/);
    expect(() => svc.updateRelease('aos', release.id, { expectedRevision: 1, buildIds: ['B2'] }, bot)).toThrow(/Only the owner chooses/);
    expect(() => svc.createRelease('aos', { idempotencyKey: key(), label: 'x', channel: 'c', buildIds: [], notesDraft: 'Invented' }, bot)).toThrow(/written by the owner/);
    expect(() => notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [] }, importer)).toThrow(/an import or a collector writes none/);
    expect(svc.listReleases('aos').find((r) => r.id === release.id)!.revision).toBe(1);
    // rewording is allowed, through the draft and through the issue's own release-note text
    const reworded = notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [{ issueId: one.id, text: 'Opening the model list works again.' }] }, bot);
    expect(reworded.doc.items.find((i) => i.issueId === one.id)).toMatchObject({ text: 'Opening the model list works again.', included: true });
    expect(reworded.doc.items.find((i) => i.issueId === two.id)).toMatchObject({ included: false });
    svc.update('aos', two.id, { expectedRevision: rev(svc, two.id), releaseNote: 'The board is quicker to scroll.' }, bot);
    expect(notes.draftForRelease('aos', release.id).doc.items.find((i) => i.issueId === two.id)).toMatchObject({ note: 'The board is quicker to scroll.', included: false, missingNote: false });
    expect(fs.readFileSync(buildFile, 'utf8')).toBe(buildText);
  });

  it('a planning preview says it is one; moving planned scope leaves finalized notes and their builds unchanged', () => {
    const { svc, one, three } = fixture();
    const notes = notesFor(svc);
    const v1 = svc.createVersion('aos', { idempotencyKey: key(), label: '0.3.0', notesDraft: '', state: 'planning' }, owner).version;
    const v2 = svc.createVersion('aos', { idempotencyKey: key(), label: '0.4.0', notesDraft: '', state: 'planning' }, owner).version;
    for (const i of [one, three]) svc.update('aos', i.id, { expectedRevision: rev(svc, i.id), targetVersionId: v1.id }, owner);
    const pre = notes.preview('aos', v1.id);
    expect(pre.doc.kind).toBe('preview');
    expect(pre.doc.items.map((i) => [i.key, i.certainty])).toEqual([['AOS-1', 'planned'], ['AOS-3', 'planned']]);
    expect(pre.markdown).toMatch(/^# Planning preview: 0\.3\.0\n\n\*\*Planning preview of intended scope, not release notes · Agentic OS · planned version 0\.3\.0 · nothing here was built\*\*/);
    expect(pre.text.startsWith('Planning preview: 0.3.0\n')).toBe(true);
    expect(pre.fileName).toBe('Agentic-OS-0.3.0-planning-preview.md');
    expect(applyNotesEdit(pre.doc, { items: [] }, 'owner').problems[0]).toMatch(/preview is not notes/);
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.0', channel: 'desktop', versionId: v1.id, buildIds: ['B1'], notesDraft: '' }, owner).release;
    notes.saveDraft('aos', release.id, { expectedRevision: 1, items: [] }, owner);
    svc.finalizeRelease('aos', release.id, 2, owner);
    const frozen = notes.render('aos', release.id, { format: 'md' }).text, record = JSON.stringify(svc.listReleases('aos').find((r) => r.id === release.id)!.notes.finalized);
    svc.moveUnfinished('aos', v1.id, v2.id, owner);
    svc.update('aos', one.id, { expectedRevision: rev(svc, one.id), targetVersionId: v2.id, releaseNote: 'Changed after the release.' }, owner);
    expect(notes.render('aos', release.id, { format: 'md' }).text).toBe(frozen);
    expect(JSON.stringify(svc.listReleases('aos').find((r) => r.id === release.id)!.notes.finalized)).toBe(record);
    expect(notes.preview('aos', v2.id).doc.items.map((i) => i.key)).toEqual(['AOS-1', 'AOS-3']);
    expect(notes.preview('aos', v1.id).doc.items).toEqual([]);
  });

  it('routes: a draft for a build selection and a release, a save with the page\'s token, and Markdown or plain text as a download with a safe name', async () => {
    const { f, svc, two } = fixture();
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.0 beta', channel: 'desktop', buildIds: ['B1'], notesDraft: '' }, owner).release;
    const sel = await f.req('GET', '/api/issues/projects/aos/notes/draft?builds=B1,B2');
    expect(sel.status).toBe(200);
    expect(sel.json.doc.items.map((i: { key: string }) => i.key)).toEqual(['AOS-1', 'AOS-2', 'AOS-3', 'AOS-4']);
    expect((await f.req('GET', '/api/issues/projects/aos/notes/draft?builds=../x')).status).toBe(400);
    const draft = await f.req('GET', `/api/issues/projects/aos/releases/${release.id}/notes/draft`);
    expect(draft.json.release.revision).toBe(1);
    expect(draft.json.markdown).toContain('**Draft, not finalized');
    // a change needs the page's approval token and Origin; a body naming an actor is refused
    expect((await f.req('POST', `/api/issues/projects/aos/releases/${release.id}/notes/draft`, { expectedRevision: 1, items: [] }, { 'x-agentic-os-approval': 'wrong' })).status).toBe(403);
    expect((await f.req('POST', `/api/issues/projects/aos/releases/${release.id}/notes/draft`, { expectedRevision: 1, items: [], actor: { kind: 'owner' } })).status).toBe(400);
    const saved = await f.req('POST', `/api/issues/projects/aos/releases/${release.id}/notes/draft`, { expectedRevision: 1, items: [{ issueId: two.id, included: true }] });
    expect(saved.status).toBe(200);
    expect(saved.json.revisions.map((r: { revision: number }) => r.revision)).toEqual([2]);
    const res = await f.h.app.request(`http://127.0.0.1:4871/api/issues/projects/aos/releases/${release.id}/notes?format=txt&revision=2&download=1`, { headers: { origin: ORIGIN, cookie: (await import('./helpers.js')).pageCookieOf(f.h.ctx) } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('content-disposition')).toContain('attachment; filename="Agentic-OS-0.3.0-beta-notes-r2-draft.txt"');
    const text = await res.text();
    expect(text.startsWith('Release notes: 0.3.0 beta\nDraft, not finalized · Agentic OS · channel desktop · build B1 · notes revision 2\n')).toBe(true);
    expect((await f.req('GET', `/api/issues/projects/aos/releases/${release.id}/notes?format=html`)).status).toBe(400);
    expect((await f.req('GET', `/api/issues/projects/aos/releases/${release.id}/notes?format=json`)).json.revisions[0]).toMatchObject({ revision: 2, state: 'Draft', structured: true });
    expect((await f.req('GET', `/api/issues/projects/aos/releases/${release.id}/notes?revision=x`)).status).toBe(400);
  });
});

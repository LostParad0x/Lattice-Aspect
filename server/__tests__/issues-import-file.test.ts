import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { agent, issuesApp, key, owner } from './issues-fixture.js';
import { fileImportsFor, importKeyFor } from '../issues/import-issues.js';
import { coded } from '../lib/http.js';
import type { IssueService } from '../issues/service.js';
import type { IssueActor } from '../../shared/issues.js';
import { ISSUE_IMPORT_FORMAT, ISSUE_IMPORT_LIMITS, resolveImportProject, validateIssueImport, type ImportProjectCandidate } from '../../shared/issue-import.js';

/**
 * Importing new issues from a file (2026-11-20; shared/issue-import.ts, server/issues/import-issues.ts). The validator on its
 * own (good file, a bad item among good ones, unknown fields, oversize, versions, the project by id, by name, ambiguous and
 * archived); then preview and apply through the routes: selective apply, a repeat adds nothing, a retried request, a crash
 * between two creates finished without a duplicate, the claimed author kept apart from the principal, an import asserts no
 * trusted fact, and the guards and the module switch.
 */
type Item = Record<string, unknown>;
const AUTHOR = 'Orion (Claude Code session)';
const fileOf = (issues: Item[], over: Record<string, unknown> = {}) => JSON.stringify({ format: ISSUE_IMPORT_FORMAT, version: 1, project: { id: 'aos', name: 'Agentic OS' }, author: AUTHOR, note: 'Compiled from docs/STATE.md on 2026-11-20.', issues, ...over });
const PROJECTS: ImportProjectCandidate[] = [
  { projectId: 'aos', name: 'Agentic OS', registered: true, archived: false },
  { projectId: 'lod', name: 'Lodestone', registered: true, archived: false },
  { projectId: 'old', name: 'Old Thing', registered: true, archived: true },
  { projectId: 'he1', name: 'Harbor Echo', registered: true, archived: false },
  { projectId: 'he2', name: 'harbor  echo', registered: true, archived: false },
];
const three: Item[] = [
  { ref: 'aos-001', title: 'Voice drop-down closes at once', type: 'bug', priority: 'high', status: 'ready', labels: ['voice', 'ui'], description: 'It closes on open.', expected: 'Stays open', actual: 'Closes', repro: 'Open it', acceptance: ['It stays open'], releaseNote: 'The voice drop-down stays open.', source: 'docs/voice/README.md, "Known issues", 2026-11-19' },
  { ref: 'aos-002', title: 'Board scrolls slowly.', type: 'improvement', status: 'backlog' },
  { ref: 'aos-003', title: 'A new idea' },
];
const device: IssueActor = { kind: 'owner', id: 'device:ipad', label: 'The owner via iPad', via: 'remote' };

describe('the validator', () => {
  it('reads a good file: defaults applied, the project by id, the head kept', () => {
    const v = validateIssueImport(fileOf(three), PROJECTS);
    expect(v.problems).toEqual([]);
    expect(v.head).toEqual({ version: 1, project: { id: 'aos', name: 'Agentic OS' }, author: AUTHOR, note: 'Compiled from docs/STATE.md on 2026-11-20.', ignored: [] });
    expect(v.project).toEqual({ projectId: 'aos', name: 'Agentic OS', how: 'id', notes: [] });
    expect(v.items.map((i) => [i.ref, i.problems, !!i.issue])).toEqual([['aos-001', [], true], ['aos-002', [], true], ['aos-003', [], true]]);
    expect(v.items[2]!.issue).toEqual({ ref: 'aos-003', title: 'A new idea', description: '', type: 'general', priority: 'none', labels: [], status: 'inbox', acceptance: [] });
    expect(v.items[0]!.issue).toMatchObject({ type: 'bug', priority: 'high', status: 'ready', labels: ['voice', 'ui'], source: 'docs/voice/README.md, "Known issues", 2026-11-19' });
  });

  it('one bad item among good ones is listed with its reasons; the others stay importable', () => {
    const v = validateIssueImport(fileOf([
      three[0]!,
      { ref: 'aos-closed', title: 'Done already', status: 'closed' },
      { ref: 'aos-untitled' },
      { ref: '../escape', title: 'Bad ref' },
      { ref: 'aos-001', title: 'Same ref again' },
      { ref: 'aos-long', title: 'x'.repeat(201), priority: 'whenever' },
      'not an object',
      three[2]!,
    ]), PROJECTS);
    expect(v.problems).toEqual([]);
    expect(v.items.map((i) => !!i.issue)).toEqual([true, false, false, false, false, false, false, true]);
    expect(v.items[1]!.problems).toEqual(['status "closed" cannot be imported: an imported issue lands in Inbox, Backlog or Ready.']);
    expect(v.items[2]!.problems).toEqual(['title: missing.']);
    expect(v.items[3]!.problems).toEqual(['ref: a ref is 1 to 80 letters, digits or :_.-, starting with a letter or digit']);
    expect(v.items[4]!.problems).toEqual(['The ref "aos-001" is used twice in this file (items 1 and 5); each item needs its own.']);
    expect(v.items[5]!.problems).toEqual(['title: longer than 200 characters.', 'priority: "whenever" is not one of none, low, medium, high, urgent.']);
    expect(v.items[6]!.problems).toEqual(['This item is not an object.']);
  });

  it('the documented example file is valid, and its project id that is not registered here falls back to its name', () => {
    const example = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'issues', 'example.aos-issues.json'), 'utf8');
    const v = validateIssueImport(example, PROJECTS);
    expect(v.problems).toEqual([]);
    expect(v.items.map((i) => [i.ref, i.problems, i.ignored])).toEqual([['aos-2026-11-20-001', [], []], ['aos-2026-11-20-002', [], []], ['aos-2026-11-20-003', [], []]]);
    expect(v.project).toMatchObject({ projectId: 'aos', how: 'name' });
    // a byte-order mark at the start is read past
    expect(validateIssueImport(`${String.fromCharCode(0xfeff)}${example}`, PROJECTS).problems).toEqual([]);
  });

  it('the tester\'s report file (docs/TESTER-GUIDE.md) is valid as shipped, and its project, which no install has, waits for a choice', () => {
    const tester = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'issues', 'tester-report.aos-issues.json'), 'utf8');
    const v = validateIssueImport(tester, PROJECTS);
    expect(v.problems).toEqual([]);
    expect(v.items.map((i) => [i.ref, i.problems, i.ignored])).toEqual([['t-001', [], []], ['t-002', [], []]]);
    expect(v.project).toBeUndefined();
    expect(v.projectProblems.length).toBeGreaterThan(0);
    expect(validateIssueImport(tester, PROJECTS, { projectId: 'aos' }).project).toMatchObject({ projectId: 'aos' });
  });

  it('blockedBy (2026-11-21): refs of other items in this file; one naming no item (an issue key too) or the item itself makes it invalid; at most 10; an invalid blocker is still an item', () => {
    const v = validateIssueImport(fileOf([
      { ref: 'aos-001', title: 'One' },
      { ref: 'aos-002', title: 'Two', blockedBy: ['aos-001', 'aos-001'] },
      { ref: 'aos-003', title: 'Three', blockedBy: ['aos-001', 'aos-009'] },
      { ref: 'aos-004', title: 'Four', blockedBy: ['AOS-12'] },
      { ref: 'aos-005', title: 'Five', blockedBy: ['aos-005'] },
      { ref: 'aos-006', title: 'Six', blockedBy: Array.from({ length: ISSUE_IMPORT_LIMITS.blockedBy + 1 }, (_, n) => `aos-r${n}`) },
      { ref: 'aos-007', title: 'Seven', blockedBy: ['bad'] },
      { ref: 'bad', title: 'Closed', status: 'closed' },
      { ref: 'aos-008', title: 'Eight', blockedBy: 'aos-001' },
    ]), PROJECTS);
    expect(v.items.map((i) => !!i.issue)).toEqual([true, true, false, false, false, false, true, false, false]);
    expect([v.items[1]!.issue!.blockedBy, v.items[1]!.ignored, v.items[0]!.issue!.blockedBy]).toEqual([['aos-001'], [], undefined]);
    expect(v.items[2]!.problems).toEqual(['blockedBy: "aos-009" names no item in this file (it takes the refs of other items here, never an issue key).']);
    expect(v.items[3]!.problems).toEqual(['blockedBy: "AOS-12" names no item in this file (it takes the refs of other items here, never an issue key).']);
    expect(v.items[4]!.problems).toEqual(['blockedBy: an item cannot be blocked by itself.']);
    expect(v.items[5]!.problems).toEqual(['blockedBy: more than 10 entries.']);
    expect(v.items[8]!.problems).toEqual(['blockedBy: expected array, not string.']);
  });

  it('a file whose valid items name more than 200 blockedBy entries in all is refused whole; 200 is read', () => {
    // 10 blockers, and items naming all 10 each: 20 of them is 200 entries, 21 is 210
    const blockers = Array.from({ length: ISSUE_IMPORT_LIMITS.blockedBy }, (_, n) => ({ ref: `blk-${n}`, title: `Blocker ${n}` }));
    const asking = (count: number) => Array.from({ length: count }, (_, n) => ({ ref: `dep-${n}`, title: `Blocked ${n}`, blockedBy: blockers.map((b) => b.ref) }));
    expect([ISSUE_IMPORT_LIMITS.blockedBy, ISSUE_IMPORT_LIMITS.blockedByPerFile]).toEqual([10, 200]);
    const at = validateIssueImport(fileOf([...blockers, ...asking(20)]), PROJECTS);
    expect([at.problems, at.items.filter((i) => i.issue).length]).toEqual([[], 30]);
    const past = validateIssueImport(fileOf([...blockers, ...asking(21)]), PROJECTS);
    expect([past.problems, past.head, past.items]).toEqual([['The file\'s items name 210 blockedBy entries; at most 200 are read from one file. Split it. Nothing was read.'], undefined, []]);
    // entries of invalid items do not count
    expect(validateIssueImport(fileOf([...blockers, ...asking(20), { ref: 'dep-x', blockedBy: blockers.map((b) => b.ref) }]), PROJECTS).problems).toEqual([]);
  });

  it('unknown fields are ignored and listed, never an error; a field claiming a trusted fact is simply not read', () => {
    const v = validateIssueImport(fileOf([{ ...three[2]!, verified: true, buildId: 'B9', installed: 'yes', assignee: 'me' }], { generatedBy: 'a script' }), PROJECTS);
    expect(v.head!.ignored).toEqual(['generatedBy']);
    expect(v.items[0]!.ignored).toEqual(['verified', 'buildId', 'installed', 'assignee']);
    expect(v.items[0]!.problems).toEqual([]);
    expect(Object.keys(v.items[0]!.issue!)).not.toEqual(expect.arrayContaining(['verified']));
  });

  it('refuses a whole file that is too large, has too many issues, another format or version, or is not JSON', () => {
    const big = fileOf([{ ref: 'a', title: 'x', description: 'y'.repeat(ISSUE_IMPORT_LIMITS.fileBytes) }]);
    expect(validateIssueImport(big, PROJECTS).problems[0]).toMatch(/^The file is \d+ bytes; an issue import file is at most 2097152 bytes \(2 MB\)\. Nothing was read\.$/);
    const many = fileOf(Array.from({ length: ISSUE_IMPORT_LIMITS.issues + 1 }, (_, n) => ({ ref: `r${n}`, title: `t${n}` })));
    expect(validateIssueImport(many, PROJECTS).problems).toEqual(['The file has 501 issues; at most 500 are read from one file. Split it.', 'Nothing was read.']);
    expect(validateIssueImport(fileOf(three, { version: 2 }), PROJECTS).problems).toEqual(['Unsupported version 2; this Lattice Aspect reads version 1. Nothing was read.']);
    expect(validateIssueImport(fileOf(three, { format: 'agentic-os.issue-results' }), PROJECTS).problems[0]).toMatch(/^This is not a Lattice Aspect issue import file/);
    expect(validateIssueImport('{ nope', PROJECTS).problems).toEqual(['The file is not JSON. Nothing was read.']);
    expect(validateIssueImport(fileOf([]), PROJECTS).problems).toEqual(['The file\'s "issues" list is empty.', 'Nothing was read.']);
    for (const v of [validateIssueImport(big, PROJECTS), validateIssueImport('{ nope', PROJECTS)]) expect([v.head, v.items]).toEqual([undefined, []]);
  });

  it('the project: by id (the id wins), by name, an unknown id rescued by its name, ambiguous names, archived projects, the dialog\'s own choice', () => {
    expect(resolveImportProject({ id: 'lod', name: 'Agentic OS' }, PROJECTS)).toEqual({ project: { projectId: 'lod', name: 'Lodestone', how: 'id', notes: ['The file\'s project name "Agentic OS" is not Lodestone\'s; its id (lod) wins.'] }, problems: [] });
    expect(resolveImportProject({ name: '  agentic   os ' }, PROJECTS).project).toMatchObject({ projectId: 'aos', how: 'name' });
    expect(resolveImportProject({ id: 'proj_agentic_os', name: 'Agentic OS' }, PROJECTS).project).toEqual({ projectId: 'aos', name: 'Agentic OS', how: 'name', notes: ['The file\'s project id "proj_agentic_os" is not registered here; its name matched.'] });
    expect(resolveImportProject({ name: 'Harbor Echo' }, PROJECTS).problems).toEqual(['"Harbor Echo" names several projects: Harbor Echo (id he1), harbor  echo (id he2). Name the project by its id, or choose one.']);
    expect(resolveImportProject({ name: 'Nowhere' }, PROJECTS).problems[0]).toMatch(/^No registered project is named "Nowhere"\. Registered projects: Agentic OS \(id aos\), Lodestone \(id lod\), Harbor Echo \(id he1\)/);
    expect(resolveImportProject({ id: 'old' }, PROJECTS).problems).toEqual(['The file\'s project, Old Thing, is archived; nothing is imported into it. Choose another project.']);
    expect(resolveImportProject({ name: 'Old Thing' }, PROJECTS).problems).toEqual(['The file\'s project, Old Thing, is archived; nothing is imported into it. Choose another project.']);
    expect(resolveImportProject({ id: 'proj_x' }, PROJECTS).problems[0]).toMatch(/^The file's project id "proj_x" is not registered here\. Registered projects: /);
    expect(resolveImportProject({}, PROJECTS).problems[0]).toMatch(/^The file names no project/);
    expect(resolveImportProject({ id: 'aos' }, PROJECTS, 'lod').project).toEqual({ projectId: 'lod', name: 'Lodestone', how: 'chosen', notes: ['You chose Lodestone; the file names id aos.'] });
    expect(resolveImportProject({ name: 'Harbor Echo' }, PROJECTS, 'he2').project).toMatchObject({ projectId: 'he2', how: 'chosen' });
    expect(resolveImportProject({ id: 'aos' }, PROJECTS, 'old').problems).toEqual(['Old Thing is archived; nothing is imported into it.']);
    // an unresolved project still reads every item, so the dialog can show them while the owner chooses
    const v = validateIssueImport(fileOf(three, { project: { name: 'Harbor Echo' } }), PROJECTS);
    expect([v.project, v.projectProblems.length, v.items.filter((i) => i.issue).length]).toEqual([undefined, 1, 3]);
  });
});

function setup() {
  const f = issuesApp(), svc = f.h.ctx.issues!;
  const board = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'board scrolls   SLOWLY', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
  return { f, svc, board };
}
const count = (svc: IssueService, projectId = 'aos') => svc.store.meta(projectId) ? svc.store.index(projectId).size : 0;
const preview = (f: ReturnType<typeof issuesApp>, text: string, extra: Record<string, unknown> = {}) => f.req('POST', '/api/issues/import-file/preview', { text, fileName: 'C:\\Users\\x\\backlog.aos-issues.json', ...extra });
const apply = (f: ReturnType<typeof issuesApp>, text: string, accept: string[], extra: Record<string, unknown> = {}) => f.req('POST', '/api/issues/import-file/apply', { text, fileName: 'backlog.aos-issues.json', accept, ...extra });
const ledgerFile = (f: ReturnType<typeof issuesApp>, projectId = 'aos') => path.join(f.h.config.dataDir, 'issues', 'file-imports', `${projectId}.json`);

describe('preview and apply through the routes', () => {
  it('a preview changes nothing and says each item\'s fate: new, likely duplicate (still importable) and invalid', async () => {
    const { f, svc, board } = setup();
    const res = await preview(f, fileOf([...three, { ref: 'bad', title: 'Closed', status: 'closed' }]));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ format: ISSUE_IMPORT_FORMAT, version: 1, fileName: 'backlog.aos-issues.json', author: AUTHOR, principal: { id: 'owner' }, project: { projectId: 'aos', how: 'id' }, counts: { new: 2, duplicate: 1, imported: 0, invalid: 1 } });
    expect(res.json.rows.map((r: { ref: string; status: string }) => [r.ref, r.status])).toEqual([['aos-001', 'new'], ['aos-002', 'duplicate'], ['aos-003', 'new'], ['bad', 'invalid']]);
    expect(res.json.rows[1].duplicates).toEqual([{ issueId: board.id, key: 'AOS-1', title: 'board scrolls   SLOWLY' }]);
    expect(res.json.rows[1].warnings).toEqual(['Looks like AOS-1: an open issue with the same title. It is still imported if you select it.']);
    expect(res.json.provenance).toMatch(/^Submitted by .+; written \(as the file says\) by Orion \(Claude Code session\)\./);
    expect(count(svc)).toBe(1);
    expect(fs.existsSync(ledgerFile(f))).toBe(false);
  });

  it('applies only the accepted items, each a plain issue in its named status, the claimed author kept apart from the principal, no trusted fact asserted', async () => {
    const { f, svc } = setup();
    const text = fileOf(three);
    const res = await apply(f, text, ['aos-001', 'aos-002']);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ projectId: 'aos', projectName: 'Agentic OS', failed: [], skipped: [], notSelected: 1 });
    expect(res.json.added.map((a: { ref: string; key: string }) => [a.ref, a.key])).toEqual([['aos-001', 'AOS-2'], ['aos-002', 'AOS-3']]);
    expect(count(svc)).toBe(3);
    const d = svc.detail('aos', res.json.added[0].issueId), i = d.issue;
    expect(i).toMatchObject({ title: 'Voice drop-down closes at once', type: 'bug', priority: 'high', status: 'ready', labels: ['voice', 'ui'], description: 'It closes on open.', details: { expected: 'Stays open', actual: 'Closes', repro: 'Open it', acceptance: ['It stays open'] }, releaseNote: 'The voice drop-down stays open.', revision: 1 });
    expect(i.origin).toEqual({ kind: 'import-file', ref: 'aos-001', author: AUTHOR, source: 'docs/voice/README.md, "Known issues", 2026-11-19', file: 'backlog.aos-issues.json', importedAt: i.createdAt });
    expect(i.createdBy).toMatchObject({ kind: 'import', id: 'owner', via: 'import', claimedAuthor: { label: AUTHOR } });
    expect(i.createdBy.label).toMatch(/\(importing issues from a file\)$/);
    expect(i.createdBy.label).not.toContain(AUTHOR);
    expect(i.source).toEqual({ channel: 'import', note: expect.stringMatching(/^Imported from a file \(backlog\.aos-issues\.json\) written by Orion \(Claude Code session\), as the file says; submitted by .+\.$/) });
    // an import asserts no trusted fact: no attempt, verification, evidence, link, build or running state; nothing moved
    expect([i.attempts, i.verifications, i.evidence, i.links, i.history]).toEqual([[], [], [], [], []]);
    expect(d.verification).toMatchObject({ state: 'unverified', applicable: [], stale: [], failed: [] });
    expect(d.availability.builds).toEqual([]);
    expect(d.tasks).toEqual([]);
    expect(svc.get('aos', res.json.added[1].issueId).status).toBe('backlog');
    const acts = svc.activity('aos').events.map((e) => e.op);
    expect(acts).toEqual(expect.arrayContaining(['issues.import-file', 'issue.create']));
    expect(svc.activity('aos').events.find((e) => e.op === 'issues.import-file')!.actor).toMatchObject({ kind: 'import', claimedAuthor: { label: AUTHOR } });
  });

  it('a repeat import adds nothing for what it added before and says "already imported" with the key; an edit since is said; another principal adds nothing either', async () => {
    const { f, svc } = setup();
    const text = fileOf(three);
    await apply(f, text, ['aos-001']);
    const again = await apply(f, text, ['aos-001', 'aos-002', 'aos-003']);
    expect(again.json.skipped).toEqual([{ ref: 'aos-001', key: 'AOS-2', reason: 'Already imported as AOS-2; nothing was added.' }]);
    expect(again.json.added.map((a: { ref: string }) => a.ref)).toEqual(['aos-002', 'aos-003']);
    expect(count(svc)).toBe(4);
    const p = (await preview(f, text)).json;
    expect(p.counts).toEqual({ new: 0, duplicate: 0, imported: 3, invalid: 0 });
    expect(p.rows[0].existing).toMatchObject({ key: 'AOS-2', edited: false, archived: false });
    // The owner edits the imported issue's text: the preview says so, and still adds nothing
    const first = svc.get('aos', p.rows[0].existing.issueId);
    svc.update('aos', first.id, { expectedRevision: first.revision, title: 'Voice drop-down closes at once (edited)' }, owner);
    expect((await preview(f, text)).json.rows[0].existing.edited).toBe(true);
    // the same file through a paired device (another principal): keyed by project and ref, so nothing twice
    const viaDoor = fileImportsFor(svc).apply(text, { accept: ['aos-001', 'aos-002', 'aos-003'] }, device);
    expect([viaDoor.added, viaDoor.skipped.length]).toEqual([[], 3]);
    expect(count(svc)).toBe(4);
    expect(svc.get('aos', first.id).title).toBe('Voice drop-down closes at once (edited)');
  });

  it('a retry of the same request (after a timeout) adds nothing more', async () => {
    const { f, svc } = setup();
    const text = fileOf(three);
    const a = await apply(f, text, ['aos-001', 'aos-003']);
    const b = await apply(f, text, ['aos-001', 'aos-003']);
    expect(a.json.added).toHaveLength(2);
    expect([b.json.added, b.json.skipped.map((s: { key: string }) => s.key)]).toEqual([[], ['AOS-2', 'AOS-3']]);
    expect(count(svc)).toBe(3);
  });

  it('a crash between two creates is finished by the next apply without a duplicate; a refusal before any write frees the item', async () => {
    const { f, svc } = setup();
    const text = fileOf(three);
    const real = svc.create.bind(svc);
    let n = 0;
    // the second create is written, then the process "dies" before the import's ledger line is marked done
    const spy = vi.spyOn(svc, 'create').mockImplementation((input, actor, opts) => { const out = real(input, actor, opts); if (++n === 2) throw new Error('Stopped mid-way.'); return out; });
    const first = fileImportsFor(svc).apply(text, { accept: ['aos-001', 'aos-002', 'aos-003'] }, owner);
    expect(first.added.map((a) => a.ref)).toEqual(['aos-001', 'aos-003']);
    expect(first.failed).toEqual([{ ref: 'aos-002', reason: 'Interrupted; importing this file again finishes it without adding it twice. Stopped mid-way.' }]);
    spy.mockRestore();
    expect(count(svc)).toBe(4);
    const ledger = JSON.parse(fs.readFileSync(ledgerFile(f), 'utf8')) as { lines: Array<{ ref: string; state: string; idempotencyKey: string }> };
    expect(ledger.lines.map((l) => [l.ref, l.state])).toEqual([['aos-001', 'done'], ['aos-002', 'pending'], ['aos-003', 'done']]);
    expect(ledger.lines[1]!.idempotencyKey).toBe(importKeyFor('aos', 'aos-002'));
    const pre = (await preview(f, text)).json.rows[1];
    expect(pre).toMatchObject({ ref: 'aos-002', status: 'new', resume: true });
    const second = await apply(f, text, ['aos-001', 'aos-002', 'aos-003']);
    expect(second.json.added).toEqual([expect.objectContaining({ ref: 'aos-002', resumed: true })]);
    expect(count(svc)).toBe(4);
    const titles = [...svc.store.index('aos').values()].map((e) => e.title).sort();
    expect(titles).toEqual(['A new idea', 'Board scrolls slowly.', 'Voice drop-down closes at once', 'board scrolls   SLOWLY']);
    expect((await preview(f, text)).json.counts.imported).toBe(3);
    // a refusal before anything is written (the service frees its key) leaves no line: a later import starts afresh
    const refuse = vi.spyOn(svc, 'create').mockImplementationOnce(() => { throw coded('A project keeps at most 20000 issues. Nothing was captured.', 'TOO_LARGE'); });
    const out = fileImportsFor(svc).apply(fileOf([{ ref: 'aos-004', title: 'Fourth' }]), { accept: ['aos-004'] }, owner);
    refuse.mockRestore();
    expect(out.failed).toEqual([{ ref: 'aos-004', reason: 'Nothing was added: A project keeps at most 20000 issues. Nothing was captured.' }]);
    expect(fileImportsFor(svc).ledger('aos').has('aos-004')).toBe(false);
  });

  it('blockedBy becomes a blocked-by link by the import\'s actor between issues it files in the same pass; each entry not linked is said with why; a later apply links nothing to or from what an earlier one filed (2026-11-21)', async () => {
    const { f, svc, board } = setup();
    const text = fileOf([
      { ref: 'b-api', title: 'Fix the API' },
      { ref: 'b-docs', title: 'Write the docs' },
      { ref: 'b-ui', title: 'Ship the dialog', blockedBy: ['b-api', 'b-docs', 'b-bad'] },
      { ref: 'b-bad', title: 'Done already', status: 'closed' },
      { ref: 'b-key', title: 'Names an issue by its key', blockedBy: ['AOS-1'] },
    ]);
    const p = (await preview(f, text)).json;
    expect(p.rows.map((r: { ref: string; status: string; blockedBy?: string[] }) => [r.ref, r.status, r.blockedBy])).toEqual([['b-api', 'new', undefined], ['b-docs', 'new', undefined], ['b-ui', 'new', ['b-api', 'b-docs', 'b-bad']], ['b-bad', 'invalid', undefined], ['b-key', 'invalid', undefined]]);
    // b-docs left unselected: the dependent is still filed, and each link not made says why
    const first = await apply(f, text, ['b-api', 'b-ui']);
    expect(first.status).toBe(200);
    const ui = first.json.added.find((a: { ref: string }) => a.ref === 'b-ui'), api = first.json.added.find((a: { ref: string }) => a.ref === 'b-api');
    expect(first.json.links).toEqual({ made: 1, notMade: [
      { ref: 'b-ui', key: ui.key, blockedBy: 'b-docs', reason: 'b-docs was not selected, so it was not filed.' },
      { ref: 'b-ui', key: ui.key, blockedBy: 'b-bad', reason: 'b-bad was not filed: it is invalid.' },
    ] });
    const issue = svc.get('aos', ui.issueId);
    expect(issue.links).toEqual([expect.objectContaining({ kind: 'issue', relation: 'blocked-by', ref: { issueId: api.issueId, projectId: 'aos' }, addedBy: expect.objectContaining({ kind: 'import', id: 'owner', via: 'import', claimedAuthor: { label: AUTHOR } }) })]);
    expect(svc.get('aos', api.issueId).links).toEqual([expect.objectContaining({ relation: 'blocks', ref: { issueId: ui.issueId, projectId: 'aos' } })]);
    // nothing else asserted, and an issue given by key is never linked
    expect([issue.status, issue.attempts, issue.verifications, issue.history, svc.get('aos', board.id).links]).toEqual(['inbox', [], [], [], []]);
    expect(svc.activity('aos').events.find((e) => e.op === 'issues.import-file')!.text).toMatch(/ 1 blocking link\(s\) made between them\. Nothing was verified, built or started\.$/);
    // the next apply files b-docs, but b-ui was filed by the earlier one: no link to or from it, and each entry says why
    const before = { ui: svc.get('aos', ui.issueId).revision, api: svc.get('aos', api.issueId).revision };
    const second = await apply(f, text, ['b-docs']);
    const docs = second.json.added[0];
    const earlier = `b-ui was filed by an earlier import (as ${ui.key}); an import links only issues it files in the same pass (link them on the board, or with link_issue).`;
    expect(second.json.links).toEqual({ made: 0, notMade: ['b-api', 'b-docs', 'b-bad'].map((blockedBy) => ({ ref: 'b-ui', key: ui.key, blockedBy, reason: earlier })) });
    expect([svc.get('aos', ui.issueId).revision, svc.get('aos', api.issueId).revision, svc.get('aos', docs.issueId).links]).toEqual([before.ui, before.api, []]);
    // a link-only repeat (every item already imported, by another principal too) adds no issue and no link, and leaves
    // both old issues as they were; the dialog row's "Importing again adds nothing" holds
    const third = fileImportsFor(svc).apply(text, { accept: ['b-api', 'b-docs', 'b-ui'] }, device);
    expect([third.added, third.links!.made, third.links!.notMade.map((l) => l.reason)]).toEqual([[], 0, [earlier, earlier, earlier]]);
    expect([svc.get('aos', ui.issueId).revision, svc.get('aos', api.issueId).revision, svc.get('aos', ui.issueId).links.length]).toEqual([before.ui, before.api, 1]);
    // a file whose items name no blockedBy says nothing about links
    expect((await apply(f, fileOf(three), ['aos-003'])).json.links).toBeUndefined();
  });

  it('if the app stops between filing and linking, the next import of that file lists those links as not made, with the reason, and links nothing', () => {
    const { svc } = setup();
    const text = fileOf([{ ref: 'c-1', title: 'First' }, { ref: 'c-2', title: 'Second' }, { ref: 'c-3', title: 'Third', blockedBy: ['c-1', 'c-2'] }]);
    // the link step fails once filing is done (as the app stopping there would leave it)
    const spy = vi.spyOn(svc, 'link').mockImplementation(() => { throw new Error('Stopped mid-way.'); });
    const first = fileImportsFor(svc).apply(text, { accept: ['c-1', 'c-2', 'c-3'] }, owner);
    spy.mockRestore();
    const c3 = first.added[2]!;
    expect([first.added.length, first.links]).toEqual([3, { made: 0, notMade: ['c-1', 'c-2'].map((blockedBy) => ({ ref: 'c-3', key: c3.key, blockedBy, reason: 'Not linked: Stopped mid-way.' })) }]);
    const again = fileImportsFor(svc).apply(text, { accept: ['c-1', 'c-2', 'c-3'] }, owner);
    const why = `c-3 was filed by an earlier import (as ${c3.key}); an import links only issues it files in the same pass (link them on the board, or with link_issue).`;
    expect([again.added, again.links]).toEqual([[], { made: 0, notMade: ['c-1', 'c-2'].map((blockedBy) => ({ ref: 'c-3', key: c3.key, blockedBy, reason: why })) }]);
    expect(svc.get('aos', c3.issueId).links).toEqual([]);
  });

  it('a ref used twice, its first item valid but its create failed, the second invalid: the link not made says the create failed', () => {
    const { svc } = setup();
    const text = fileOf([{ ref: 'x-1', title: 'The blocker' }, { ref: 'x-dep', title: 'Blocked by it', blockedBy: ['x-1'] }, { ref: 'x-1', title: 'The same ref again' }]);
    const refuse = vi.spyOn(svc, 'create').mockImplementationOnce(() => { throw coded('A project keeps at most 20000 issues. Nothing was captured.', 'TOO_LARGE'); });
    const out = fileImportsFor(svc).apply(text, { accept: ['x-1', 'x-dep'] }, owner);
    refuse.mockRestore();
    expect([out.added.map((a) => a.ref), out.failed.map((x) => x.ref)]).toEqual([['x-dep'], ['x-1']]);
    expect(out.links).toEqual({ made: 0, notMade: [{ ref: 'x-dep', key: out.added[0]!.key, blockedBy: 'x-1', reason: 'x-1 was not filed this time: Nothing was added: A project keeps at most 20000 issues. Nothing was captured.' }] });
  });

  it('the file limits through the routes: more than 200 blockedBy entries refuses the preview and the apply with nothing made', async () => {
    const { f, svc } = setup();
    const blockers = Array.from({ length: 10 }, (_, n) => ({ ref: `blk-${n}`, title: `Blocker ${n}` }));
    const text = fileOf([...blockers, ...Array.from({ length: 21 }, (_, n) => ({ ref: `dep-${n}`, title: `Blocked ${n}`, blockedBy: blockers.map((b) => b.ref) }))]);
    for (const res of [await preview(f, text), await apply(f, text, ['blk-0', 'dep-0'])]) expect([res.status, res.json.error]).toEqual([400, 'This file cannot be imported. The file\'s items name 210 blockedBy entries; at most 200 are read from one file. Split it. Nothing was read.']);
    expect(count(svc)).toBe(1);
  });

  it('the dialog\'s own project choice wins and is said; an unresolved project refuses apply with nothing made', async () => {
    const { f, svc } = setup();
    const lost = fileOf(three, { project: { name: 'Nowhere' } });
    const p = (await preview(f, lost)).json;
    expect([p.project, p.projectProblems[0]]).toEqual([undefined, expect.stringMatching(/^No registered project is named "Nowhere"/)]);
    const refused = await apply(f, lost, ['aos-001']);
    expect([refused.status, refused.json.error]).toEqual([400, expect.stringMatching(/^Choose the project these issues go to\./)]);
    expect([count(svc, 'aos'), count(svc, 'lod')]).toEqual([1, 0]);
    const chosen = await apply(f, lost, ['aos-001'], { projectId: 'lod' });
    expect(chosen.json).toMatchObject({ projectId: 'lod', projectName: 'Lodestone', added: [{ ref: 'aos-001', key: expect.stringMatching(/^[A-Z0-9]+-1$/) }] });
    expect(chosen.json.preview.project).toEqual({ projectId: 'lod', name: 'Lodestone', how: 'chosen', notes: ['You chose Lodestone; the file names "Nowhere".'] });
    // the same ref into another project is another item: keyed by project and ref
    expect((await apply(f, fileOf(three), ['aos-001'])).json.added).toHaveLength(1);
    // a project whose issues are archived refuses the apply, nothing made
    svc.archiveProject('lod', 'Paused', owner);
    const archived = await apply(f, fileOf(three), ['aos-003'], { projectId: 'lod' });
    expect([archived.status, archived.json.error]).toEqual([400, 'Choose the project these issues go to. Lodestone is archived; nothing is imported into it. Nothing was imported.']);
    expect(count(svc, 'lod')).toBe(1);
  });

  it('only the owner imports, through the page\'s guards; with the module off the routes say so and nothing is made', async () => {
    const { f, svc } = setup();
    const text = fileOf(three);
    expect(() => fileImportsFor(svc).preview(text, {}, agent())).toThrow(/Only the owner imports issues from a file/);
    expect(() => fileImportsFor(svc).apply(text, { accept: ['aos-001'] }, { kind: 'assistant', id: 'aura', label: 'Aura', via: 'mcp' })).toThrow(/Only the owner/);
    expect((await f.req('POST', '/api/issues/import-file/preview', { text }, { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await f.req('POST', '/api/issues/import-file/apply', { text, accept: ['aos-001'] }, { origin: 'http://evil.test' })).status).toBe(403);
    // a body naming an actor or anything else is refused whole
    expect((await f.req('POST', '/api/issues/import-file/apply', { text, accept: ['aos-001'], actor: 'agent' })).status).toBe(400);
    const tooBig = await f.req('POST', '/api/issues/import-file/preview', { text: 'x'.repeat(ISSUE_IMPORT_LIMITS.fileBytes * 2 + 70_000) });
    expect([tooBig.status, tooBig.json.code]).toEqual([413, 'TOO_LARGE']);
    expect(count(svc)).toBe(1);
    // an import cannot be given an origin by anyone else, and an import actor still cannot edit or move an issue
    expect(() => svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'x', description: '', type: 'general', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner, { origin: { kind: 'import-file', ref: 'r' } })).toThrow(/Only an import records where an issue was imported from/);
    const off = issuesApp({ modulesOff: ['issues'] });
    for (const url of ['/api/issues/import-file/preview', '/api/issues/import-file/apply']) {
      const r = await off.req('POST', url, { text, accept: [] });
      expect([r.status, r.json]).toEqual([404, expect.objectContaining({ code: 'MODULE_OFF', module: 'issues' })]);
    }
    expect(fs.existsSync(path.join(off.h.config.dataDir, 'issues'))).toBe(false);
  });
});

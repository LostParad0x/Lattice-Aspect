import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { issuesApp, key, owner } from './issues-fixture.js';
import { tmpDir } from './helpers.js';
import { IssuesDropFolder, safeStem, type DropFolderDeps } from '../issues/drop-folder.js';
import { fileImportsFor } from '../issues/import-issues.js';
import { readConfigFile } from '../config/file.js';
import { userPaths } from '../lib/user-paths.js';
import type { IssueNotice } from '../issues/notices.js';
import type { IssueService } from '../issues/service.js';
import { ISSUE_IMPORT_FORMAT, ISSUE_IMPORT_LIMITS } from '../../shared/issue-import.js';
import { DROP_RESULT_FORMAT, describeDropPass, type DropResult } from '../../shared/issues-drop-folder.js';
import { dropName, inboxFolder } from '../../scripts/file-issues.mjs';

/**
 * The issues drop folder (2026-11-20; the owner: "Yes, build it"; server/issues/drop-folder.ts, docs/issues/MAINTAINERS.md "The
 * issues drop folder"). A file still being written is left until it settles; a good file is filed and moved to done/
 * beside its result; a repeat adds nothing; a crash between two creates is finished without a duplicate, and a claim a
 * crash left is finished at the next start; an invalid item among valid ones; every whole-file refusal lands in refused/
 * with nothing changed; a likely duplicate is left for the owner; the caps leave files waiting and say so; off reads
 * nothing; the routes' guards; the actor and no trusted fact; one notice per file; housekeeping; links and junctions are
 * never followed; and scripts/file-issues.mjs as a child process with a hard time limit.
 */
type Item = Record<string, unknown>;
const AUTHOR = 'Codex (a terminal session)';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const fileOf = (issues: Item[], over: Record<string, unknown> = {}) => JSON.stringify({ format: ISSUE_IMPORT_FORMAT, version: 1, project: { id: 'aos', name: 'Agentic OS' }, author: AUTHOR, issues, ...over });
const three: Item[] = [
  { ref: 'aos-001', title: 'Voice drop-down closes at once', type: 'bug', priority: 'high', status: 'ready', labels: ['voice'], source: 'docs/voice/README.md, "Known issues"' },
  { ref: 'aos-002', title: 'Board scrolls slowly.', type: 'improvement', status: 'backlog' },
  { ref: 'aos-003', title: 'A new idea' },
];

function setup(opts: { enabled?: boolean; settleMs?: number; limits?: DropFolderDeps['limits']; faults?: DropFolderDeps['faults']; now?: () => number; center?: boolean } = {}) {
  const f = issuesApp(), svc = f.h.ctx.issues!;
  const folder = path.join(tmpDir('aos-drop-'), 'issues-inbox');
  let on = opts.enabled ?? true;
  const notices: IssueNotice[] = [];
  const deps = (): DropFolderDeps => ({
    issues: svc, dataDir: f.h.config.dataDir, folder, from: 'environment', enabled: () => on, settleMs: opts.settleMs ?? 0,
    notify: (due) => { notices.push(...due); if (opts.center) f.h.ctx.notifications!.issues(due); },
    ...(opts.limits ? { limits: opts.limits } : {}), ...(opts.faults ? { faults: opts.faults } : {}), ...(opts.now ? { now: opts.now } : {}),
  });
  const drop = new IssuesDropFolder(deps());
  /** A file written in the folder, its time ageMs in the past (so it has settled unless a test says otherwise). */
  const put = (name: string, text: string, ageMs = 60_000) => {
    fs.mkdirSync(folder, { recursive: true });
    const p = path.join(folder, name);
    fs.writeFileSync(p, text);
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(p, t, t);
    return p;
  };
  const results = (sub: 'done' | 'refused' = 'done'): DropResult[] => {
    const dir = path.join(folder, sub);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.result.json')).sort().map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as DropResult) : [];
  };
  return { f, svc, folder, drop, deps, put, results, notices, setOn: (v: boolean) => { on = v; } };
}
const count = (svc: IssueService, projectId = 'aos') => (svc.store.meta(projectId) ? svc.store.index(projectId).size : 0);
const listed = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const DONE_FILE = /^\d{8}-\d{6}-backlog(-\d+)?\.aos-issues\.json$/;
const DONE_RESULT = /^\d{8}-\d{6}-backlog(-\d+)?\.result\.json$/;

describe('reading the folder', () => {
  it('leaves a file still being written: .tmp and .part names, then a file whose size or time still changes, until it settles', async () => {
    const { drop, put, folder, svc } = setup({ settleMs: 60_000 });
    put('a.aos-issues.json.tmp', fileOf(three), 0);
    put('b.part', '{', 0);
    const p = put('backlog.aos-issues.json', fileOf(three).slice(0, 40), 0);
    let pass = await drop.run();
    expect([pass.writing, pass.waiting.settling, pass.files, count(svc)]).toEqual([2, 1, [], 0]);
    // the writer goes on: its size and time change, so it is still not taken
    fs.writeFileSync(p, fileOf(three));
    pass = await drop.run();
    expect([pass.waiting.settling, pass.files, count(svc)]).toEqual([1, [], 0]);
    // unchanged since the previous pass: complete
    pass = await drop.run();
    expect(pass.files.map((x) => [x.file, x.outcome])).toEqual([['backlog.aos-issues.json', 'imported']]);
    expect(count(svc)).toBe(3);
    expect(listed(folder)).toEqual(['a.aos-issues.json.tmp', 'b.part', 'done', 'refused']);
    expect(describeDropPass(pass)).toBe('Read 1 file and filed 3 issues; 2 temporary files still being written.');
  });

  it('files a good file and moves it to done/ under a time-stamped name beside its result; the drop folder is the principal, the author a claim, and no trusted fact is asserted', async () => {
    const { drop, deps, put, folder, results, svc } = setup();
    put('backlog.aos-issues.json', fileOf(three));
    const pass = await drop.run();
    expect(pass.files).toEqual([{ file: 'backlog.aos-issues.json', movedTo: expect.stringMatching(/^done\/\d{8}-\d{6}-backlog\.aos-issues\.json$/), outcome: 'imported', projectId: 'aos', projectName: 'Agentic OS', author: AUTHOR, counts: { added: 3, alreadyImported: 0, likelyDuplicates: 0, invalid: 0, failed: 0 } }]);
    const done = listed(path.join(folder, 'done'));
    expect(done).toEqual([expect.stringMatching(DONE_FILE), expect.stringMatching(DONE_RESULT)]);
    expect(done[1]!.replace('.result.json', '')).toBe(done[0]!.replace('.aos-issues.json', ''));
    expect(listed(folder)).toEqual(['done', 'refused']);
    expect(fs.readFileSync(path.join(folder, 'done', done[0]!), 'utf8')).toBe(fileOf(three));
    const [r] = results();
    expect(r).toMatchObject({ format: DROP_RESULT_FORMAT, version: 1, file: 'backlog.aos-issues.json', movedTo: `done/${done[0]}`, outcome: 'imported', author: AUTHOR, project: { id: 'aos', name: 'Agentic OS' }, counts: { added: 3, alreadyImported: 0, likelyDuplicates: 0, invalid: 0, failed: 0 }, alreadyImported: [], likelyDuplicates: [], invalid: [], failed: [] });
    expect(Date.parse(r!.at)).toBeGreaterThan(Date.now() - 60_000);
    expect(r!.added.map((a) => [a.ref, a.key])).toEqual([['aos-001', 'AOS-1'], ['aos-002', 'AOS-2'], ['aos-003', 'AOS-3']]);
    expect(r!.summary).toBe('Filed 3 issues to Agentic OS: AOS-1, AOS-2, AOS-3.');
    const d = svc.detail('aos', r!.added[0]!.issueId), i = d.issue;
    // the actor: the drop folder submitted it; the file's author is a claim, kept apart
    expect(i.createdBy).toEqual({ kind: 'import', id: 'drop-folder', label: 'the issues drop folder', via: 'import', claimedAuthor: { label: AUTHOR } });
    expect(i.origin).toEqual({ kind: 'import-file', ref: 'aos-001', author: AUTHOR, source: 'docs/voice/README.md, "Known issues"', file: 'backlog.aos-issues.json', via: 'drop-folder', importedAt: i.createdAt });
    expect(i.source).toEqual({ channel: 'import', note: 'Imported from a file (backlog.aos-issues.json) written by Codex (a terminal session), as the file says; submitted by the issues drop folder.' });
    // no trusted fact: no attempt, verification, evidence, link, history, build membership or running state; the status the item names
    expect([i.status, i.attempts, i.verifications, i.evidence, i.links, i.history]).toEqual(['ready', [], [], [], [], []]);
    expect(d.verification).toMatchObject({ state: 'unverified', applicable: [], stale: [], failed: [] });
    expect(d.availability.builds).toEqual([]);
    expect(d.tasks).toEqual([]);
    expect(svc.listBuilds('aos')).toEqual([]);
    expect(svc.runtime('aos').receipts).toEqual([]);
    expect(svc.activity('aos').events.find((e) => e.op === 'issues.import-file')!.actor).toEqual({ kind: 'import', id: 'drop-folder', label: 'the issues drop folder', via: 'import', claimedAuthor: { label: AUTHOR } });
    // today's count and the last pass that took a file are kept across a restart (data/issues/drop-folder.json)
    expect(drop.status().today).toMatchObject({ created: 3, limit: 1000 });
    const restarted = new IssuesDropFolder(deps()).status();
    expect([restarted.today.created, restarted.lastTaken?.files[0]?.file, restarted.lastPass]).toEqual([3, 'backlog.aos-issues.json', undefined]);
  });

  it('the same file again adds nothing: its items are already imported, with their keys; and the owner importing it by hand adds nothing either', async () => {
    const { drop, put, folder, results, svc } = setup();
    put('backlog.aos-issues.json', fileOf(three));
    await drop.run();
    put('backlog.aos-issues.json', fileOf(three));
    const again = await drop.run();
    expect(again.files[0]).toMatchObject({ outcome: 'imported', counts: { added: 0, alreadyImported: 3, likelyDuplicates: 0, invalid: 0, failed: 0 } });
    expect(count(svc)).toBe(3);
    // (in one second the second file is named -2, which sorts before the first: found by what it says, not by place)
    const second = results().find((x) => !x.added.length)!;
    expect([second.added, second.alreadyImported, second.summary]).toEqual([[], [{ ref: 'aos-001', key: 'AOS-1' }, { ref: 'aos-002', key: 'AOS-2' }, { ref: 'aos-003', key: 'AOS-3' }], 'Filed no new issue to Agentic OS. 3 items already imported before.']);
    // two pairs in done/, no name overwritten (a clash in the same second gets -2)
    const done = listed(path.join(folder, 'done'));
    expect(done).toHaveLength(4);
    expect(new Set(done).size).toBe(4);
    expect(fileImportsFor(svc).apply(fileOf(three), { accept: ['aos-001', 'aos-002', 'aos-003'] }, owner).added).toEqual([]);
    expect(count(svc)).toBe(3);
  });

  it('a crash between two creates: the file goes back and the next pass finishes it without a duplicate; a claim a crash left is finished at the next start', async () => {
    let n = 0;
    const a = setup({ faults: { afterItem: () => { if (++n === 1) throw new Error('Stopped mid-way.'); } } });
    a.put('backlog.aos-issues.json', fileOf(three));
    const first = await a.drop.run();
    expect(first.files).toEqual([]);
    expect(first.problems).toEqual(['backlog.aos-issues.json was interrupted (Stopped mid-way.); it is back in the folder and read again next pass, without filing anything twice.']);
    expect(count(a.svc)).toBe(1);
    expect(listed(a.folder)).toEqual(['backlog.aos-issues.json', 'done', 'refused']);
    const second = await a.drop.run();
    expect(second.files[0]).toMatchObject({ outcome: 'imported', counts: { added: 2, alreadyImported: 1 } });
    const r = a.results()[0]!;
    expect([r.added.map((x) => [x.ref, x.key]), r.alreadyImported]).toEqual([[['aos-002', 'AOS-2'], ['aos-003', 'AOS-3']], [{ ref: 'aos-001', key: 'AOS-1' }]]);
    expect([...a.svc.store.index('aos').values()].map((e) => e.title).sort()).toEqual(['A new idea', 'Board scrolls slowly.', 'Voice drop-down closes at once']);
    // the one filed before the interruption counts against the day too
    expect(a.drop.status().today.created).toBe(3);

    // a real crash leaves the file claimed in done/ with part of it filed; the next start's first pass finishes it
    const b = setup();
    fs.mkdirSync(path.join(b.folder, 'done'), { recursive: true });
    fs.writeFileSync(path.join(b.folder, 'done', '.taking-20261120-101500-backlog.aos-issues.json'), fileOf(three));
    let m = 0;
    expect(() => fileImportsFor(b.svc).dropped(fileOf(three), { fileName: 'backlog.aos-issues.json', afterItem: () => { if (++m === 1) throw new Error('The process ended.'); } })).toThrow('The process ended.');
    expect(count(b.svc)).toBe(1);
    const pass = await new IssuesDropFolder(b.deps()).run('start');
    expect(pass.files).toEqual([expect.objectContaining({ file: '20261120-101500-backlog.aos-issues.json', outcome: 'imported', counts: expect.objectContaining({ added: 2, alreadyImported: 1 }) })]);
    expect(count(b.svc)).toBe(3);
    expect(listed(path.join(b.folder, 'done'))).toEqual(['20261120-101500-backlog.aos-issues.json', '20261120-101500-backlog.result.json']);
  });

  it('one invalid item among valid ones: the valid go in, each invalid one is listed with its reasons', async () => {
    const { drop, put, results, svc } = setup();
    put('mixed.aos-issues.json', fileOf([three[0]!, { ref: 'bad', title: 'Closed already', status: 'closed' }, { ref: 'aos-untitled' }, three[2]!]));
    await drop.run();
    const r = results()[0]!;
    expect(r.added.map((a) => a.ref)).toEqual(['aos-001', 'aos-003']);
    expect(r.invalid).toEqual([
      { index: 1, ref: 'bad', title: 'Closed already', reasons: ['status "closed" cannot be imported: an imported issue lands in Inbox, Backlog or Ready.'] },
      { index: 2, ref: 'aos-untitled', reasons: ['title: missing.'] },
    ]);
    expect(r.summary).toBe('Filed 2 issues to Agentic OS: AOS-1, AOS-2. 2 invalid items not filed.');
    expect(count(svc)).toBe(2);
  });

  it('a whole file that cannot be used lands in refused/ beside its reason and changes nothing: not JSON, another format or version, too large, no project, several, archived', async () => {
    const { drop, put, folder, results, svc, f } = setup();
    const at = new Date().toISOString();
    f.h.ctx.store.state.projects.push({ id: 'he1', name: 'Harbor Echo', kind: 'software', description: '', rootPath: f.cwd, tags: [], archived: false, createdAt: at, updatedAt: at } as never);
    f.h.ctx.store.state.projects.push({ id: 'he2', name: 'harbor  echo', kind: 'software', description: '', rootPath: f.cwd, tags: [], archived: false, createdAt: at, updatedAt: at } as never);
    svc.archiveProject('lod', 'Paused', owner);
    const cases: Array<[string, string, RegExp]> = [
      ['a-notjson', '{ nope', /^The file is not JSON\. Nothing was read\.$/],
      ['b-format', fileOf(three, { format: 'agentic-os.issue-results' }), /^This is not a Lattice Aspect issue import file/],
      ['c-version', fileOf(three, { version: 2 }), /^Unsupported version 2/],
      ['d-large', fileOf([{ ref: 'big', title: 'Big', description: 'y'.repeat(ISSUE_IMPORT_LIMITS.fileBytes) }]), /^The file is \d+ bytes; an issue import file is at most 2097152 bytes \(2 MB\)\. Nothing was read\.$/],
      ['e-nowhere', fileOf(three, { project: { name: 'Nowhere' } }), /^No registered project is named "Nowhere"\. Registered projects: .+\.$/],
      ['f-several', fileOf(three, { project: { name: 'Harbor Echo' } }), /^"Harbor Echo" names several projects: [Hh]arbor +[Ee]cho \(id he[12]\), [Hh]arbor +[Ee]cho \(id he[12]\)\./],
      ['g-archived', fileOf(three, { project: { id: 'lod' } }), /^(The file's project, Lodestone, is archived|Lodestone is archived)/],
    ];
    for (const [name, text] of cases) put(`${name}.aos-issues.json`, text);
    const pass = await drop.run();
    expect(pass.files.map((x) => [x.file, x.outcome])).toEqual(cases.map(([name]) => [`${name}.aos-issues.json`, 'refused']));
    const refused = results('refused');
    expect(refused).toHaveLength(cases.length);
    cases.forEach(([name, , why], n) => {
      const r = refused[n]!;
      expect([r.file, r.outcome, r.added, r.counts.added]).toEqual([`${name}.aos-issues.json`, 'refused', [], 0]);
      expect(r.refused!.reasons[0]).toMatch(why);
      expect(r.refused!.reasons.join(' ')).not.toMatch(/Choose (one|another project)\./);
      expect(r.summary).toMatch(/^Refused: .+ Nothing was filed\.$/);
      expect(r.movedTo).toMatch(new RegExp(`^refused/\\d{8}-\\d{6}-${name}\\.aos-issues\\.json$`));
    });
    expect(listed(path.join(folder, 'done'))).toEqual([]);
    expect(listed(folder)).toEqual(['done', 'refused']);
    expect([count(svc, 'aos'), count(svc, 'lod'), count(svc, 'he1'), count(svc, 'he2')]).toEqual([0, 0, 0, 0]);
    expect(drop.status().today.created).toBe(0);
  });

  it('a likely duplicate is not filed but named with what it looks like; the owner can still import that file by hand to accept it', async () => {
    const { drop, put, results, svc } = setup();
    svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'board scrolls   SLOWLY', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner);
    put('backlog.aos-issues.json', fileOf(three));
    await drop.run();
    const r = results()[0]!;
    expect(r.added.map((a) => [a.ref, a.key])).toEqual([['aos-001', 'AOS-2'], ['aos-003', 'AOS-3']]);
    expect(r.likelyDuplicates).toEqual([{ index: 1, ref: 'aos-002', title: 'Board scrolls slowly.', of: [{ key: 'AOS-1', title: 'board scrolls   SLOWLY' }] }]);
    expect(r.summary).toBe('Filed 2 issues to Agentic OS: AOS-2, AOS-3. 1 likely duplicate not filed (an open issue has the same title; the owner can import this file by hand to accept it).');
    expect(count(svc)).toBe(3);
    // by hand, through the dialog's import, the owner accepts it; the two filed already add nothing
    const byHand = fileImportsFor(svc).apply(fileOf(three), { accept: ['aos-001', 'aos-002', 'aos-003'] }, owner);
    expect([byHand.added.map((a) => a.ref), byHand.skipped.map((s) => s.ref)]).toEqual([['aos-002'], ['aos-001', 'aos-003']]);
    expect(count(svc)).toBe(4);
  });

  it('blockedBy (2026-11-21): the result says how many blocking links were made and lists each entry not made with why; the same file again (link-only) links nothing and leaves both old issues as they were', async () => {
    const { drop, put, results, svc } = setup();
    svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'board scrolls   SLOWLY', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner);
    const items: Item[] = [{ ref: 'd-api', title: 'Fix the API' }, { ...three[1]! }, { ref: 'd-ui', title: 'Ship the dialog', blockedBy: ['d-api', 'aos-002'] }];
    put('backlog.aos-issues.json', fileOf(items));
    await drop.run();
    const r = results()[0]!;
    expect(r.counts).toEqual({ added: 2, alreadyImported: 0, likelyDuplicates: 1, invalid: 0, failed: 0 });
    const [api, ui] = r.added;
    expect(r.links).toEqual({ made: 1, notMade: [{ ref: 'd-ui', key: ui!.key, blockedBy: 'aos-002', reason: 'aos-002 was not filed: it looks like AOS-1, an open issue with the same title, so it was left for the owner.' }] });
    expect(r.summary).toMatch(/\. Made 1 blocking link\. 1 blocking link not made \(each listed with why\)\.$/);
    expect(svc.get('aos', ui!.issueId).links).toEqual([expect.objectContaining({ relation: 'blocked-by', ref: { issueId: api!.issueId, projectId: 'aos' }, addedBy: { kind: 'import', id: 'drop-folder', label: 'the issues drop folder', via: 'import', claimedAuthor: { label: AUTHOR } } })]);
    const revs = () => [svc.get('aos', ui!.issueId).revision, svc.get('aos', api!.issueId).revision, svc.get('aos', ui!.issueId).links.length, svc.get('aos', api!.issueId).links.length];
    const before = revs();
    put('backlog.aos-issues.json', fileOf(items));
    await drop.run();
    const again = results().find((x) => !x.added.length)!;
    const earlier = `d-ui was filed by an earlier import (as ${ui!.key}); an import links only issues it files in the same pass (link them on the board, or with link_issue).`;
    expect([again.counts.alreadyImported, again.links]).toEqual([2, { made: 0, notMade: [{ ref: 'd-ui', key: ui!.key, blockedBy: 'd-api', reason: earlier }, { ref: 'd-ui', key: ui!.key, blockedBy: 'aos-002', reason: earlier }] }]);
    expect(revs()).toEqual(before);
    // a file with no blockedBy writes no links field
    put('other.aos-issues.json', fileOf([{ ref: 'e-1', title: 'Plain' }]));
    await drop.run();
    expect(results().find((x) => x.added[0]?.ref === 'e-1')!.links).toBeUndefined();
  });

  it('refs of an earlier import are never linked: as the blocked item, or as an invalid stub naming one (its ref has a ledger line); nothing old changes', async () => {
    const { drop, put, results, svc } = setup();
    put('first.aos-issues.json', fileOf([{ ref: 'P', title: 'Old one' }, { ref: 'Q', title: 'Old two' }]));
    await drop.run();
    const [p, q] = results()[0]!.added;
    svc.transition('aos', q!.issueId, { expectedRevision: 1, to: 'cancelled', reason: 'Not needed.' }, owner);
    const old = () => [p, q].map((x) => [svc.get('aos', x!.issueId).revision, svc.get('aos', x!.issueId).links.length]);
    const before = old();
    // P, already imported, blocked by Q, an invalid stub whose ref the ledger knows; and a new item blocked by that stub too
    put('second.aos-issues.json', fileOf([{ ref: 'P', title: 'x', blockedBy: ['Q'] }, { ref: 'Q' }, { ref: 'N', title: 'New one', blockedBy: ['Q'] }]));
    await drop.run();
    const r = results().find((x) => x.file === 'second.aos-issues.json')!;
    const n = r.added.find((a) => a.ref === 'N')!;
    expect([r.added.map((a) => a.ref), r.alreadyImported.map((a) => a.ref), r.invalid.map((i) => i.ref)]).toEqual([['N'], ['P'], ['Q']]);
    expect(r.links).toEqual({ made: 0, notMade: [
      { ref: 'P', key: p!.key, blockedBy: 'Q', reason: `P was filed by an earlier import (as ${p!.key}); an import links only issues it files in the same pass (link them on the board, or with link_issue).` },
      { ref: 'N', key: n.key, blockedBy: 'Q', reason: 'Q was not filed: it is invalid.' },
    ] });
    expect(old()).toEqual(before);
    expect(svc.get('aos', n.issueId).links).toEqual([]);
    expect(drop.status().today.created).toBe(3);
  });

  it('a file whose items name more than 200 blockedBy entries is refused whole into refused/, with nothing filed', async () => {
    const { drop, put, results, svc } = setup();
    const blockers = Array.from({ length: ISSUE_IMPORT_LIMITS.blockedBy }, (_, n) => ({ ref: `blk-${n}`, title: `Blocker ${n}` }));
    put('many.aos-issues.json', fileOf([...blockers, ...Array.from({ length: 21 }, (_, n) => ({ ref: `dep-${n}`, title: `Blocked ${n}`, blockedBy: blockers.map((b) => b.ref) }))]));
    await drop.run();
    const [r] = results('refused');
    expect([r!.outcome, r!.refused!.reasons, r!.links]).toEqual(['refused', ['The file\'s items name 210 blockedBy entries; at most 200 are read from one file. Split it. Nothing was read.'], undefined]);
    expect(count(svc)).toBe(0);
  });
});

describe('bounds', () => {
  it('a pass takes at most so many files and a day so many issues: the rest wait in place, whole, and the pass and one notice say so', async () => {
    let clock = Date.now();
    const s = setup({ limits: { filesPerPass: 2, issuesPerDay: 5 }, now: () => clock, center: true });
    const one = (p: string, n: number) => Array.from({ length: n }, (_, i) => ({ ref: `${p}${i + 1}`, title: `${p.toUpperCase()} item ${i + 1}` }));
    s.put('a.aos-issues.json', fileOf(one('a', 1)), 40_000);
    s.put('b.aos-issues.json', fileOf(one('b', 2)), 30_000);
    s.put('c.aos-issues.json', fileOf(one('c', 3)), 20_000);
    s.put('d.aos-issues.json', fileOf(one('d', 1)), 10_000);
    const first = await s.drop.run();
    expect([first.files.map((x) => x.file), first.created, first.waiting]).toEqual([['a.aos-issues.json', 'b.aos-issues.json'], 3, { settling: 0, perPass: 2, dailyLimit: 0, locked: 0 }]);
    expect(describeDropPass(first)).toBe('Read 2 files and filed 3 issues; left 2 for the next pass.');
    // c's three new items do not fit the two left today: it goes back, whole and untouched; d's one does
    const second = await s.drop.run();
    expect([second.files.map((x) => x.file), second.created, second.waiting.dailyLimit]).toEqual([['d.aos-issues.json'], 1, 1]);
    expect(listed(s.folder)).toEqual(['c.aos-issues.json', 'done', 'refused']);
    expect(fs.readFileSync(path.join(s.folder, 'c.aos-issues.json'), 'utf8')).toBe(fileOf(one('c', 3)));
    expect(describeDropPass(second)).toBe('Read 1 file and filed 1 issue; left 1 until tomorrow (today\'s limit).');
    // looked at again, it is not taken again today
    const third = await s.drop.run();
    expect([third.files, third.waiting.dailyLimit]).toEqual([[], 1]);
    expect(s.drop.status().today).toMatchObject({ created: 4, limit: 5 });
    // the limit is said once a day, through the center (deduplicated by its key)
    const said = s.f.h.ctx.notifications!.pending().items.filter((i) => /today's limit/.test(i.title));
    expect(said.map((i) => i.title)).toEqual(['The issues drop folder reached today\'s limit']);
    expect(said[0]!.body).toBe('4 issues filed through it today (the limit is 5); 1 file waits in the folder and is read tomorrow. Nothing was dropped.');
    // the next day it fits
    clock += 24 * 60 * 60_000;
    const fourth = await s.drop.run();
    expect([fourth.files.map((x) => x.file), fourth.created]).toEqual([['c.aos-issues.json'], 3]);
    expect(count(s.svc)).toBe(7);
    expect(s.drop.status().today.created).toBe(3);
  });

  it('keeps the newest result pairs in done/ and deletes older ones it named; anything else there is left alone', async () => {
    const { drop, put, folder } = setup({ limits: { keepResults: 2 } });
    const done = path.join(folder, 'done');
    fs.mkdirSync(done, { recursive: true });
    for (const stamp of ['20200101-000000', '20200102-000000']) for (const end of ['.aos-issues.json', '.result.json']) fs.writeFileSync(path.join(done, `${stamp}-old${end}`), '{}');
    fs.writeFileSync(path.join(done, 'notes.txt'), 'the owner\'s');
    fs.mkdirSync(path.join(done, '20190101-000000-a-folder.result.json'));
    put('backlog.aos-issues.json', fileOf(three));
    await drop.run();
    expect(listed(done)).toEqual(['20190101-000000-a-folder.result.json', '20200102-000000-old.aos-issues.json', '20200102-000000-old.result.json', expect.stringMatching(DONE_FILE), expect.stringMatching(DONE_RESULT), 'notes.txt']);
  });

  it('files of other kinds are left alone and counted, and never stop the pass', async () => {
    const { drop, put, folder } = setup();
    put('notes.txt', 'mine');
    put('report.json', '{}');
    put('backlog.aos-issues.json', fileOf(three));
    const pass = await drop.run();
    expect([pass.unknown, pass.files.length]).toEqual([2, 1]);
    expect(listed(folder)).toEqual(['done', 'notes.txt', 'refused', 'report.json']);
  });
});

describe('links, junctions and names never lead out of the folder', () => {
  it('only regular files directly in the folder are read: a junction, a subfolder and a link are left alone, and an odd name stays inside done/', async () => {
    const { drop, put, folder, results, svc } = setup();
    const outside = tmpDir('aos-drop-outside-');
    fs.writeFileSync(path.join(outside, 'outside.aos-issues.json'), fileOf([{ ref: 'out-1', title: 'From outside' }]));
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(outside, path.join(folder, 'linked.aos-issues.json'), 'junction');
    fs.mkdirSync(path.join(folder, 'sub'));
    fs.writeFileSync(path.join(folder, 'sub', 'inner.aos-issues.json'), fileOf([{ ref: 'in-1', title: 'From a subfolder' }]));
    let fileLink = true;
    try { fs.symlinkSync(path.join(outside, 'outside.aos-issues.json'), path.join(folder, 'link.aos-issues.json'), 'file'); } catch { fileLink = false; /* Windows without the right to make file links */ }
    put('..odd name!.aos-issues.json', fileOf([{ ref: 'odd-1', title: 'An odd name' }]));
    const pass = await drop.run();
    expect(pass.notRegular).toBe(fileLink ? 3 : 2);
    expect(pass.files.map((x) => [x.file, x.movedTo])).toEqual([['..odd name!.aos-issues.json', expect.stringMatching(/^done\/\d{8}-\d{6}-odd-name\.aos-issues\.json$/)]]);
    expect(safeStem('..odd name!.aos-issues.json')).toBe('odd-name');
    expect(safeStem('...aos-issues.json')).toBe('issues');
    expect(results()[0]!.added.map((a) => a.ref)).toEqual(['odd-1']);
    expect(count(svc)).toBe(1);
    // nothing outside was read or moved, and the links are where they were
    expect(listed(outside)).toEqual(['outside.aos-issues.json']);
    expect(listed(path.join(folder, 'sub'))).toEqual(['inner.aos-issues.json']);
    expect(fs.lstatSync(path.join(folder, 'linked.aos-issues.json')).isSymbolicLink()).toBe(true);
  });

  it('a done/ or refused/ folder that is a junction, or a drop folder that is one, is not used: nothing is read or moved', async () => {
    const a = setup();
    const elsewhere = tmpDir('aos-drop-elsewhere-');
    fs.mkdirSync(a.folder, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(a.folder, 'done'), 'junction');
    a.put('backlog.aos-issues.json', fileOf(three));
    const pass = await a.drop.run();
    expect(pass.files).toEqual([]);
    expect(pass.problems[0]).toMatch(/done is a link or not a folder, so it is not used.+Nothing was read\.$/);
    expect([listed(elsewhere), count(a.svc)]).toEqual([[], 0]);
    expect(listed(a.folder)).toContain('backlog.aos-issues.json');

    const b = setup();
    const real = tmpDir('aos-drop-real-');
    fs.writeFileSync(path.join(real, 'backlog.aos-issues.json'), fileOf(three));
    fs.mkdirSync(path.dirname(b.folder), { recursive: true });
    fs.symlinkSync(real, b.folder, 'junction');
    const linked = await b.drop.run();
    expect(linked.problems[0]).toMatch(/issues-inbox is a link or not a folder/);
    expect([listed(real), count(b.svc)]).toEqual([['backlog.aos-issues.json'], 0]);
  });
});

describe('the switch, the module, the routes and the notice', () => {
  /** An app whose drop folder is its own (AOS_ISSUES_INBOX for this app only, as a test's TEMP holds it). */
  const appWithInbox = (opts: Parameters<typeof issuesApp>[0] = {}) => {
    const inbox = path.join(tmpDir('aos-drop-app-'), 'inbox'), before = process.env.AOS_ISSUES_INBOX;
    process.env.AOS_ISSUES_INBOX = inbox;
    try { return { ...issuesApp(opts), inbox }; } finally { process.env.AOS_ISSUES_INBOX = before; }
  };
  const drop = (inbox: string, name: string, text: string) => { fs.mkdirSync(inbox, { recursive: true }); const p = path.join(inbox, name); fs.writeFileSync(p, text); const t = (Date.now() - 60_000) / 1000; fs.utimesSync(p, t, t); };

  it('switched off it reads nothing and makes no folder; the route says so; turning it on reads again', async () => {
    const s = setup({ enabled: false });
    await expect(s.drop.run()).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^The issues drop folder is switched off: nothing is read/) });
    expect(fs.existsSync(s.folder)).toBe(false);
    expect(s.drop.status()).toMatchObject({ on: false, reads: false, why: expect.stringMatching(/switched off/), everyMs: null });
    s.put('backlog.aos-issues.json', fileOf(three));
    await expect(s.drop.run()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect([listed(s.folder), count(s.svc)]).toEqual([['backlog.aos-issues.json'], 0]);
    s.setOn(true);
    expect((await s.drop.run()).files).toHaveLength(1);
  });

  it('the switch route writes data/config.json and applies at once; off, POST says so and the folder is left as it is', async () => {
    const a = appWithInbox();
    expect((await a.req('GET', '/api/issues/drop-folder')).json).toMatchObject({ on: true, reads: true, folder: a.inbox, from: 'environment', everyMs: null, today: { created: 0, limit: 1000 } });
    const off = await a.req('POST', '/api/issues/drop-folder/switch', { on: false });
    expect([off.status, off.json.on, off.json.reads]).toEqual([200, false, false]);
    expect(readConfigFile(a.h.config.dataDir).config.issues).toEqual({ dropFolder: false });
    drop(a.inbox, 'backlog.aos-issues.json', fileOf(three));
    const refused = await a.req('POST', '/api/issues/drop-folder');
    expect([refused.status, refused.json.code, refused.json.error]).toEqual([409, 'CONFLICT', expect.stringMatching(/switched off/)]);
    expect([listed(a.inbox), count(a.h.ctx.issues!)]).toEqual([['backlog.aos-issues.json'], 0]);
    expect((await a.req('POST', '/api/issues/drop-folder/switch', { on: true })).json.on).toBe(true);
    const read = await a.req('POST', '/api/issues/drop-folder');
    expect([read.status, read.json.pass.files.map((x: { file: string }) => x.file), read.json.status.lastPass.id]).toEqual([200, ['backlog.aos-issues.json'], read.json.pass.id]);
    expect(count(a.h.ctx.issues!)).toBe(3);
    expect(readConfigFile(a.h.config.dataDir).config.issues).toEqual({ dropFolder: true });
  });

  it('the routes hold the page key, the app\'s Origin and this start\'s approval token, and take no facts', async () => {
    const a = appWithInbox();
    drop(a.inbox, 'backlog.aos-issues.json', fileOf(three));
    expect((await a.req('POST', '/api/issues/drop-folder', undefined, { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await a.req('POST', '/api/issues/drop-folder', undefined, { origin: 'http://evil.test' })).status).toBe(403);
    expect((await a.req('POST', '/api/issues/drop-folder/switch', { on: false }, { 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    const facts = await a.req('POST', '/api/issues/drop-folder', { file: 'backlog.aos-issues.json', author: 'me', verified: true });
    expect([facts.status, facts.json.error]).toEqual([400, expect.stringMatching(/^This request takes no facts/)]);
    expect((await a.req('POST', '/api/issues/drop-folder/switch', { on: true, folder: 'C:\\elsewhere' })).status).toBe(400);
    expect((await a.req('POST', '/api/issues/drop-folder/switch', { on: 'yes' })).status).toBe(400);
    expect([listed(a.inbox), count(a.h.ctx.issues!)]).toEqual([['backlog.aos-issues.json'], 0]);
    // with no page key at all, the app's guard refuses before any handler (page-access.test.ts holds every route to it)
    const { call } = await import('./helpers.js');
    expect((await call(a.h.app, 'GET', '/api/issues/drop-folder', undefined, { cookie: 'aos-page-0=none' })).status).toBe(403);
    expect((await a.req('POST', '/api/issues/drop-folder', {})).status).toBe(200);
    expect(count(a.h.ctx.issues!)).toBe(3);
  });

  it('with the module off its routes say so, nothing is made and nothing is read; a copy on another data folder does not read the shared default', async () => {
    const a = appWithInbox({ modulesOff: ['issues'] });
    drop(a.inbox, 'backlog.aos-issues.json', fileOf(three));
    for (const [method, url, body] of [['GET', '/api/issues/drop-folder', undefined], ['POST', '/api/issues/drop-folder', undefined], ['POST', '/api/issues/drop-folder/switch', { on: false }]] as const) {
      const r = await a.req(method, url, body);
      expect([r.status, r.json]).toEqual([404, expect.objectContaining({ code: 'MODULE_OFF', module: 'issues' })]);
    }
    expect([a.h.ctx.issuesDropFolder, listed(a.inbox), fs.existsSync(path.join(a.h.config.dataDir, 'issues'))]).toEqual([undefined, ['backlog.aos-issues.json'], false]);
    expect(readConfigFile(a.h.config.dataDir).exists).toBe(false);

    // the shared default (no AOS_ISSUES_INBOX) is read only by the service on the app's own data folder
    const before = process.env.AOS_ISSUES_INBOX;
    delete process.env.AOS_ISSUES_INBOX;
    try {
      const b = issuesApp();
      const st = b.h.ctx.issuesDropFolder!.status();
      expect([st.on, st.reads, st.from, st.folder]).toEqual([true, false, 'default', userPaths({ appRoot: b.h.config.appRoot, env: {} }).issuesInbox]);
      expect(st.why).toMatch(/^This copy of Lattice Aspect runs on another data folder than the app's own, so it does not read the shared drop folder/);
      const r = await b.req('POST', '/api/issues/drop-folder');
      expect([r.status, r.json.error]).toEqual([409, st.why]);
    } finally { process.env.AOS_ISSUES_INBOX = before; }
  });

  it('one notice per file through the center, under Needs you\'s switch; a click opens the project\'s Issues; nothing with the notifications module off', async () => {
    const s = setup({ center: true });
    const center = s.f.h.ctx.notifications!;
    s.put('backlog.aos-issues.json', fileOf(three));
    s.put('broken.aos-issues.json', '{ nope', 90_000);
    await s.drop.run();
    const items = center.pending().items.filter((i) => /drop folder/.test(i.title));
    expect(items.map((i) => [i.kind, i.title, i.target])).toEqual([
      ['needs', 'The issues drop folder refused a file', { kind: 'app' }],
      ['needs', `${AUTHOR} filed 3 issues to Agentic OS through the drop folder`, { kind: 'app', open: { kind: 'issues', projectId: 'aos' } }],
    ]);
    expect(items[0]!.body).toBe('broken.aos-issues.json: The file is not JSON. Nothing was read. Nothing was filed; its result is in refused.');
    expect(items[1]!.body).toBe('Filed 3 issues to Agentic OS: AOS-1, AOS-2, AOS-3.');
    // the same notice again is not said twice
    expect(center.issues([s.notices[1]!])).toEqual([]);
    expect(s.notices.map((n) => n.key)).toEqual([expect.stringMatching(/^issue:drop:\d{8}-\d{6}-broken\.aos-issues\.json$/), expect.stringMatching(/^issue:drop:\d{8}-\d{6}-backlog\.aos-issues\.json$/)]);
    // Needs you off: let go, not saved up
    center.update({ needs: false });
    s.put('later.aos-issues.json', fileOf([{ ref: 'aos-004', title: 'Later' }]));
    await s.drop.run();
    expect(center.pending().items.filter((i) => /drop folder/.test(i.title))).toHaveLength(2);

    const a = appWithInbox({ modulesOff: ['notifications'] });
    drop(a.inbox, 'backlog.aos-issues.json', fileOf(three));
    const r = await a.req('POST', '/api/issues/drop-folder');
    expect([r.status, r.json.pass.files.length, a.h.ctx.notifications]).toEqual([200, 1, undefined]);
  });
});

describe('scripts/file-issues.mjs', () => {
  const script = path.join(repo, 'scripts', 'file-issues.mjs');
  /** The helper as a child process, with a hard time limit; ended by its PID if it overruns. */
  const run = (args: string[], limitMs = 60_000) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: repo, env: { ...process.env }, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    const timer = setTimeout(() => child.kill(), limitMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  const write = (dir: string, name: string, text: string) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };

  it('works the folder out as the app does, and names a drop after the file with a time and a random part', () => {
    const abs = path.resolve(tmpDir('aos-drop-env-'), 'inbox');
    expect(inboxFolder({ AOS_ISSUES_INBOX: abs })).toBe(abs);
    expect(inboxFolder({ AOS_ISSUES_INBOX: 'relative' }, os.homedir())).toBe(userPaths({ appRoot: repo, env: {} }).issuesInbox);
    expect(inboxFolder({}, os.homedir())).toBe(path.join(os.homedir(), '.agentic-os', 'issues-inbox'));
    expect(dropName('C:\\x\\My backlog!.aos-issues.json', new Date('2026-11-20T10:15:00Z'))).toMatch(/^My-backlog-20261120-101500-[0-9a-f]{6}\.aos-issues\.json$/);
  });

  it('refuses a file the app would refuse, with the reasons, and drops nothing', async () => {
    const dir = tmpDir('aos-drop-script-'), inbox = path.join(dir, 'inbox');
    const bad = await run([write(dir, 'bad.json', JSON.stringify({ format: 'x' })), '--inbox', inbox]);
    expect([bad.code, bad.err]).toEqual([1, expect.stringMatching(/^Refused, nothing dropped:\n {2}- This is not a Lattice Aspect issue import file/)]);
    const nameless = await run([write(dir, 'nameless.json', fileOf(three, { project: undefined })), '--inbox', inbox]);
    expect([nameless.code, nameless.err]).toEqual([1, expect.stringMatching(/the file names no project/)]);
    const none = await run([write(dir, 'none.json', fileOf([{ ref: 'x' }])), '--inbox', inbox]);
    expect([none.code, none.err]).toEqual([1, expect.stringMatching(/no item in the file can be filed\.\n {2}- item 1 \(x\): title: missing\./)]);
    expect((await run([path.join(dir, 'missing.json'), '--inbox', inbox])).code).toBe(2);
    expect((await run([write(dir, 'ok.json', fileOf(three)), '--inbox', path.join(repo, 'data', 'inbox')])).code).toBe(1);
    expect(fs.existsSync(inbox)).toBe(false);
  }, 120_000);

  it('drops a good file under a temporary name and renames it, then with --wait prints the result the service wrote', async () => {
    const s = setup();
    const src = write(tmpDir('aos-drop-script-'), 'backlog.aos-issues.json', fileOf([three[0]!, three[1]!, { ...three[2]!, blockedBy: ['aos-001', 'bad'] }, { ref: 'bad', title: 'Closed', status: 'closed' }]));
    const child = run([src, '--inbox', s.folder, '--wait', '45'], 90_000);
    // the service's side: read the folder once the dropped file is there (never a .tmp)
    const deadline = Date.now() + 45_000;
    let dropped: string | undefined;
    while (!dropped && Date.now() < deadline) {
      dropped = listed(s.folder).find((n) => n.endsWith('.aos-issues.json'));
      if (!dropped) await new Promise((r) => setTimeout(r, 100));
    }
    expect(dropped).toMatch(/^backlog-\d{8}-\d{6}-[0-9a-f]{6}\.aos-issues\.json$/);
    expect(listed(s.folder).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    const pass = await s.drop.run();
    expect(pass.files.map((x) => x.file)).toEqual([dropped]);
    const r = await child;
    expect(r.code).toBe(0);
    expect(r.out).toContain('1 item will not be filed:\n  - item 4 (bad): status "closed" cannot be imported');
    expect(r.out).toContain(`Dropped 3 issues for "Agentic OS" as ${path.join(s.folder, dropped!)}.`);
    expect(r.out).toContain('Filed 3 issues to Agentic OS: AOS-1, AOS-2, AOS-3.');
    expect(r.out).toContain('  filed AOS-1 (aos-001)');
    expect(r.out).toContain('  invalid bad: status "closed" cannot be imported');
    // blockedBy (2026-11-21): the links made and each one not made, with why
    expect(r.out).toContain('  blocking links: 1 made, 1 not made');
    expect(r.out).toContain('  link not made, AOS-3 blocked by bad: bad was not filed: it is invalid.');
    expect(count(s.svc)).toBe(3);
  }, 120_000);

  it('says so when no result comes within the time, and the file stays for the next read', async () => {
    const dir = tmpDir('aos-drop-script-'), inbox = path.join(dir, 'inbox');
    const r = await run([write(dir, 'backlog.aos-issues.json', fileOf(three)), '--inbox', inbox, '--wait', '1']);
    expect([r.code, r.err]).toEqual([4, expect.stringMatching(/^No result within 1 seconds\. The file stays in the drop folder/)]);
    expect(listed(inbox)).toEqual([expect.stringMatching(/^backlog-\d{8}-\d{6}-[0-9a-f]{6}\.aos-issues\.json$/)]);
  }, 120_000);
});

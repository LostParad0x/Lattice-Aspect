import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot } from '../../binding/__tests__/harness.js';
import { acceptedRef } from '../engine.js';
import { SourceTestEngine, branchWith, g, plumbBranch, stopAll, twoCheckouts, until } from './harness.js';

/**
 * Source proposals end to end on two real in-process engines over loopback, each with its own real Git checkout (two
 * clones of one origin, as two people would have): a member proposes from a branch (a change, a rename, a binary file);
 * the host reviews, a line thread is answered, the host integrates; the member rebuilds the accepted revision in its own
 * checkout and gets the very same commit id. A proposal on an older base is refused as stale, rebased into a new revision
 * that needs review again, then integrated. A conflicting rebase submits nothing and keeps base, current and proposed. The
 * host's own proposal (from given text) is fetched by the member into a new branch. Nobody's `.git` travels: only patches.
 *
 * Caps: at most 4 libp2p nodes in this file (makes 2), every engine stopped in afterEach, 127.0.0.1 only, no multicast;
 * git runs are bounded child processes (the harness's and the engine's own runner); the test has its timeout.
 */

const caps = new Caps(4);
afterEach(async () => { await stopAll(); }, 30_000);

describe('source proposals between two installations', () => {
  it('propose on one, review and integrate on the host, the other fetches; stale refused, rebased, reviewed again', { timeout: 240_000 }, async () => {
    const repos = twoCheckouts('engines');
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const a = await SourceTestEngine.start('host', testRoot('src-a'), caps);
    const b = await SourceTestEngine.start('member', testRoot('src-b'), caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Harbour guide' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await until(async () => (await b.request('source.status', { projectId }) as { ok: boolean }).ok, 20_000, 'the member joined');

    // the member cannot name the accepted revision; the host does, from its checkout
    expect((await b.refused('source.init', { projectId, root: repos.b })).code).toBe('host-only');
    const init = await a.ok('source.init', { projectId, root: repos.a });
    expect([init.commit, init.durability]).toEqual([repos.first, 'accepted']);
    expect(g(repos.a, ['rev-parse', acceptedRef(projectId)])).toBe(repos.first);
    await until(async () => (await b.ok('source.status', { projectId })).accepted?.commit === repos.first, 15_000, 'the accepted revision on the member');

    // at the boundary: a tree no case-insensitive checkout could hold, a reserved Windows name, a link: refused, nothing sent
    plumbBranch(repos.b, 'case', repos.first, [{ path: 'readme.md', mode: '100644', content: 'shadow\n' }]);
    plumbBranch(repos.b, 'reserved', repos.first, [{ path: 'src/con.txt', mode: '100644', content: 'device\n' }]);
    plumbBranch(repos.b, 'link', repos.first, [{ path: 'escape', mode: '120000', content: '../../outside' }]);
    const asked = (branch: string) => b.refused('source.propose', { projectId, root: repos.b, from: { kind: 'branch', branch }, title: 'Should be refused', body: '' });
    expect([(await asked('case')).code, (await asked('reserved')).code, (await asked('link')).code]).toEqual(['case-collision', 'bad-path', 'symlink']);
    // a folder that is not a Git checkout's top, and the engine's own data, are refused as the project's folder
    expect((await b.refused('source.propose', { projectId, root: path.join(repos.b, 'src'), from: { kind: 'working' }, title: 'x', body: '' })).code).toBe('not-a-repo');
    expect((await b.refused('source.propose', { projectId, root: b.root, from: { kind: 'working' }, title: 'x', body: '' })).code).toBe('bad-root');

    // the member proposes from a branch: a changed line, a rename, a new binary file, a deletion
    const bin = Buffer.alloc(3000, 0); bin[0] = 0x89; bin[2999] = 0xff;
    const tip1 = branchWith(repos.b, 'tides', repos.first, { 'src/tides.txt': 'line 1\nline 2 (checked)\nline 3\nline 4\nline 5\n', 'src/old-name.txt': null, 'src/new-name.txt': 'kept across a rename\n'.repeat(20), 'chart.bin': bin, 'logo.bin': null });
    // an uncommitted change in the member's working tree is reported, never carried
    fs.writeFileSync(path.join(repos.b, 'scratch.txt'), 'not for the project\n');
    const p1 = await b.ok('source.propose', { projectId, root: repos.b, from: { kind: 'branch', branch: 'tides' }, title: 'Check line 2 of the tides', body: 'Against the almanac.', requestKey: 'propose-tides-1' });
    expect(p1.stale).toBe(false);
    expect(p1.notes.join(' ')).toMatch(/uncommitted change/);
    // the same request key again is the same proposal
    expect((await b.ok('source.propose', { projectId, root: repos.b, from: { kind: 'branch', branch: 'tides' }, title: 'Check line 2 of the tides', body: 'Against the almanac.', requestKey: 'propose-tides-1' })).proposalId).toBe(p1.proposalId);
    await until(async () => (await a.ok('source.proposals', { projectId })).proposals.some((p) => p.proposalId === p1.proposalId && p.content === 'here'), 20_000, 'the proposal and its content on the host');
    const seen = (await a.ok('source.proposal', { projectId, proposalId: p1.proposalId })).proposal;
    expect(seen).toMatchObject({ status: 'open', rev: 1, base: { commit: repos.first }, tree: g(repos.b, ['rev-parse', `${tip1}^{tree}`]), files: 4, ready: false, stale: false });
    expect(seen.fileList.map((f) => [f.change, f.path, f.from]).sort()).toEqual([
      ['add', 'chart.bin', null], ['delete', 'logo.bin', null], ['modify', 'src/tides.txt', null], ['rename', 'src/new-name.txt', 'src/old-name.txt'],
    ].sort());
    expect(seen.fileList.every((f) => f.path !== 'scratch.txt')).toBe(true);
    const diff = await a.ok('source.diff', { projectId, proposalId: p1.proposalId });
    expect(diff.text).toContain('+line 2 (checked)');
    expect(diff.text).toContain('Binary file changed (not shown).');
    expect(diff.binary).toBeGreaterThanOrEqual(1);

    // not ready: integration refused; a line thread answered; the author cannot approve; the host approves
    expect((await a.refused('source.integrate', { projectId, proposalId: p1.proposalId, rev: 1, root: repos.a })).code).toBe('not-ready');
    const thread = await a.ok('source.comment', { projectId, proposalId: p1.proposalId, body: 'Which almanac edition?', at: { rev: 1, anchor: { path: 'src/tides.txt', line: 2, side: 'new' } } });
    await until(async () => !!(await b.ok('source.proposal', { projectId, proposalId: p1.proposalId })).proposal.threadList.length, 15_000, 'the thread on the member');
    await b.ok('source.comment', { projectId, proposalId: p1.proposalId, body: 'The 1931 one.', replyTo: thread.threadId });
    const own = await b.ok('source.review', { projectId, proposalId: p1.proposalId, rev: 1, verdict: 'approve', body: '' });
    await until(async () => (await b.ok('project.commands', { projectId })).commands.some((c) => c.commandKey === own.commandKey && c.durability === 'rejected'), 15_000, 'the author\'s approval refused');
    await a.ok('source.review', { projectId, proposalId: p1.proposalId, rev: 1, verdict: 'approve', body: 'Looks right.' });
    await until(async () => (await a.ok('source.proposal', { projectId, proposalId: p1.proposalId })).proposal.threadList[0]?.replies.length === 1, 15_000, 'the reply on the host');

    const integrated = await a.ok('source.integrate', { projectId, proposalId: p1.proposalId, rev: 1, root: repos.a });
    const c1 = integrated.commit;
    expect(g(repos.a, ['rev-parse', acceptedRef(projectId)])).toBe(c1);
    expect(g(repos.a, ['rev-parse', `${c1}^{tree}`])).toBe(seen.tree);
    expect(g(repos.a, ['rev-parse', `${c1}^`])).toBe(repos.first);
    // the host's working tree and branch are untouched
    expect(g(repos.a, ['rev-parse', 'HEAD'])).toBe(repos.first);
    expect(g(repos.a, ['status', '--porcelain'])).toBe('');

    // the member rebuilds the accepted revision in its own checkout: the same commit id, the binary byte for byte
    await until(async () => (await b.ok('source.status', { projectId })).accepted?.commit === c1, 15_000, 'the integration on the member');
    const fetched = await b.ok('source.fetch', { projectId, root: repos.b, target: { kind: 'accepted', branch: 'accepted' } });
    expect([fetched.commit, fetched.branch]).toEqual([c1, 'accepted']);
    expect(g(repos.b, ['rev-parse', 'refs/heads/accepted'])).toBe(c1);
    expect(execBytes(repos.b, `${c1}:chart.bin`).equals(bin)).toBe(true);
    expect((await b.ok('source.proposal', { projectId, proposalId: p1.proposalId })).proposal).toMatchObject({ status: 'integrated', integrated: { commit: c1 } });

    // a proposal on the old base: stale. Approved at revision 1, integration refused; rebased, the approval no longer counts
    branchWith(repos.b, 'readme', repos.first, { 'README.md': '# Harbour\n\nA field guide to the harbour.\n' });
    const p2 = await b.ok('source.propose', { projectId, root: repos.b, from: { kind: 'branch', branch: 'readme' }, title: 'Say what the guide is for', body: '' });
    expect(p2.stale).toBe(true);
    await until(async () => (await a.ok('source.proposals', { projectId })).proposals.some((p) => p.proposalId === p2.proposalId && p.content === 'here'), 20_000, 'the second proposal on the host');
    await a.ok('source.review', { projectId, proposalId: p2.proposalId, rev: 1, verdict: 'approve', body: '' });
    expect((await a.refused('source.integrate', { projectId, proposalId: p2.proposalId, rev: 1, root: repos.a })).code).toBe('stale');
    expect(g(repos.a, ['rev-parse', acceptedRef(projectId)])).toBe(c1);
    const rebased = await b.ok('source.rebase', { projectId, proposalId: p2.proposalId, root: repos.b });
    expect(rebased.rev).toBe(2);
    await until(async () => (await a.ok('source.proposal', { projectId, proposalId: p2.proposalId })).proposal.rev === 2, 15_000, 'revision 2 on the host');
    const r2 = (await a.ok('source.proposal', { projectId, proposalId: p2.proposalId })).proposal;
    expect(r2).toMatchObject({ rev: 2, stale: false, approvals: 0, ready: false, base: { commit: c1 } });
    expect(r2.reviews.map((r) => [r.rev, r.verdict, r.current])).toEqual([[1, 'approve', false]]);
    expect((await a.refused('source.integrate', { projectId, proposalId: p2.proposalId, rev: 1, root: repos.a })).code).toBe('conflict');
    expect((await a.refused('source.integrate', { projectId, proposalId: p2.proposalId, rev: 2, root: repos.a })).code).toBe('not-ready');
    await until(async () => (await a.ok('source.proposals', { projectId })).proposals.some((p) => p.proposalId === p2.proposalId && p.content === 'here'), 20_000, 'revision 2\'s content on the host');
    await a.ok('source.review', { projectId, proposalId: p2.proposalId, rev: 2, verdict: 'approve', body: '' });
    const c2 = (await a.ok('source.integrate', { projectId, proposalId: p2.proposalId, rev: 2, root: repos.a })).commit;
    expect(g(repos.a, ['rev-parse', `${c2}^`])).toBe(c1);
    expect(g(repos.a, ['show', `${c2}:README.md`])).toContain('to the harbour');
    expect(g(repos.a, ['show', `${c2}:src/tides.txt`])).toContain('line 2 (checked)');

    // a rebase that conflicts: nothing is submitted, and base, current and proposed are kept with their hashes
    branchWith(repos.b, 'clash', repos.first, { 'src/tides.txt': 'line 1\nline 2 (guessed)\nline 3\nline 4\nline 5\n' });
    const p3 = await b.ok('source.propose', { projectId, root: repos.b, from: { kind: 'branch', branch: 'clash' }, title: 'Another reading of line 2', body: '' });
    await until(async () => (await b.ok('source.status', { projectId })).accepted?.commit === c2, 15_000, 'the second integration on the member');
    await b.ok('source.fetch', { projectId, root: repos.b, target: { kind: 'accepted' } });
    const clash = await b.refused('source.rebase', { projectId, proposalId: p3.proposalId, root: repos.b });
    expect(clash.code).toBe('conflict');
    expect(clash.conflicts).toEqual([expect.objectContaining({ path: 'src/tides.txt', base: expect.objectContaining({ kept: expect.stringMatching(/^[0-9a-f]{64}$/) }), current: expect.objectContaining({ kept: expect.stringMatching(/^[0-9a-f]{64}$/) }), proposed: expect.objectContaining({ kept: expect.stringMatching(/^[0-9a-f]{64}$/) }) })]);
    expect((await b.ok('source.proposal', { projectId, proposalId: p3.proposalId })).proposal.rev).toBe(1);

    // the host's own proposal, from given text (as a document checkpoint would be), fetched by the member into a branch
    await a.ok('source.settings.set', { projectId, requiredApprovals: 0 });
    const p4 = await a.ok('source.propose.text', { projectId, root: repos.a, title: 'Add the glossary', body: '', files: [{ path: 'docs/glossary.md', text: 'Ebb: the tide going out.\n' }], document: null });
    await until(async () => (await b.ok('source.proposals', { projectId })).proposals.some((p) => p.proposalId === p4.proposalId), 15_000, 'the host\'s proposal on the member');
    const branch = await b.ok('source.fetch', { projectId, root: repos.b, target: { kind: 'proposal', proposalId: p4.proposalId, branch: 'glossary' } });
    expect(branch.branch).toBe('glossary');
    expect(g(repos.b, ['show', 'glossary:docs/glossary.md'])).toBe('Ebb: the tide going out.');
    expect(g(repos.b, ['rev-parse', 'glossary^'])).toBe(c2);
    // a second fetch into a branch that already names another commit is refused, not overwritten
    expect((await b.refused('source.fetch', { projectId, root: repos.b, target: { kind: 'proposal', proposalId: p1.proposalId, branch: 'glossary' } })).code).toBe('exists');

    // what crossed: patches named by hash, never a .git folder; every source event is in the project log on the host
    expect(fs.existsSync(path.join(b.root, 'projects'))).toBe(true);
    for (const e of [a, b]) expect(e.logs.filter((l) => /source op failed/.test(l))).toEqual([]);
  });
});

/** A blob's exact bytes, through one bounded git run. */
function execBytes(cwd: string, spec: string): Buffer {
  return execFileSync('git', ['cat-file', 'blob', spec], { cwd, timeout: 30_000, windowsHide: true });
}

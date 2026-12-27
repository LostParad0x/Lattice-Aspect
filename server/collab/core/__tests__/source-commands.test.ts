import { describe, expect, it } from 'vitest';
import { CORE_COMMAND_TYPES } from '../../../../shared/collab/commands.js';
import { ROOM_COMMAND_TYPES, recordIdOf } from '../../../../shared/collab/room.js';
import { DOCUMENT_COMMAND_TYPES } from '../../../../shared/collab/doc-commands.js';
import { SOURCE_COMMAND_TYPES, caseCollision, sourceFilesSchema, sourcePathProblem, sourceProposePayload } from '../../../../shared/collab/source.js';
import { coreRegistry } from '../commands.js';
import { sourceExt } from '../commands-source.js';
import { answer, brief, team, type Who } from './fixtures.js';

/**
 * Package 4D's command types through the core's host, deterministically (the core's harness: a seeded random source, a
 * fake clock, an in-memory store). Who may propose, review, comment, integrate and reject, role by role; the host-only
 * steps; a review attached to one revision and cleared by a revise; the base checked again at integration; a removed
 * member's proposal refused; and the path rule at the boundary (traversal, drives, reserved Windows names, `.git`, case
 * collisions).
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

const oid = (c: string) => c.repeat(40).slice(0, 40);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const BASE = { commit: oid('a'), tree: oid('b') };
const file = (path: string) => ({ path, from: null, change: 'modify' as const, mode: '100644' as const, oldMode: '100644' as const, blob: oid('d'), oldBlob: oid('e') });
const proposeBody = (over: Record<string, unknown> = {}) => ({
  title: 'Fix the tides', body: '', base: BASE, tree: oid('c'), patch: { hash: sha('1'), length: 100 }, files: [file('src/tides.txt')],
  links: { task: null, issue: null }, evidence: [], document: null, ...over,
});

type Team = ReturnType<typeof team>;
function made(r: ReturnType<Team['h']['send']>): string {
  const o = answer(r);
  if (!('status' in o) || o.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(o)}`);
  return recordIdOf(o.commandKey);
}
function initialised(seed: string): Team {
  const t = team(seed);
  expect(brief(t.h.send(t.who.owner, 'source.init', BASE))).toBe('accepted');
  return t;
}
const integrateBody = (t: Team, proposalId: string, rev = 1, over: Record<string, unknown> = {}) => ({
  proposalId, rev, from: sourceExt(t.state()).accepted!.commit, to: oid('f'), tree: oid('c'),
  meta: { author: { name: 'Contributor', email: 'c@members.lattice.invalid' }, committer: { name: 'Owner', email: 'o@members.lattice.invalid' }, time: 1_700_000_000, message: 'Fix the tides\n' },
  ...over,
});

describe('source command types are registered after the room\'s', () => {
  it('registers each source type once, after the core, document and room types', { timeout: 10_000 }, () => {
    const types = coreRegistry().types();
    const at = CORE_COMMAND_TYPES.length + DOCUMENT_COMMAND_TYPES.length + ROOM_COMMAND_TYPES.length;
    expect(types.slice(at).filter((t) => (SOURCE_COMMAND_TYPES as readonly string[]).includes(t))).toEqual([...SOURCE_COMMAND_TYPES]); // other packages register after the room's too
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('who may do what with source proposals, through the host', () => {
  it('the host names the first accepted revision; propose needs edit; review and comment need discuss; integrate and reject need integrate', { timeout: 30_000 }, () => {
    const t = team('source-roles');
    // nothing to propose against yet; a maintainer with integrate on another device may not name the accepted revision
    expect(brief(t.h.send(t.who.contributor, 'source.propose', proposeBody()))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.maintainer, 'source.init', BASE))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'source.init', BASE))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'source.init', BASE))).toBe('rejected:exists');

    const got: Record<string, string> = {};
    for (const role of ['owner', 'maintainer', 'contributor', 'reviewer', 'viewer'] as const) got[role] = brief(t.h.send(t.who[role], 'source.propose', proposeBody({ title: `From ${role}` })));
    expect(got).toEqual({ owner: 'accepted', maintainer: 'accepted', contributor: 'accepted', reviewer: 'rejected:not-allowed', viewer: 'rejected:not-allowed' });

    const pid = made(t.h.send(t.who.contributor, 'source.propose', proposeBody({ title: 'The one' })));
    const thread = { kind: 'thread', proposalId: pid, rev: 1, threadId: `th_${'0'.repeat(32)}`, anchor: { path: 'src/tides.txt', line: 2, side: 'new' }, body: 'Which edition?' };
    expect(brief(t.h.send(t.who.reviewer, 'source.comment', thread))).toBe('accepted');
    expect(brief(t.h.send(t.who.viewer, 'source.comment', { ...thread, threadId: `th_${'1'.repeat(32)}` }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'source.comment', { kind: 'reply', proposalId: pid, threadId: thread.threadId, replyId: `re_${'2'.repeat(32)}`, body: '1931.' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'source.comment', { kind: 'reply', proposalId: pid, threadId: `th_${'9'.repeat(32)}`, replyId: `re_${'3'.repeat(32)}`, body: 'Lost.' }))).toBe('rejected:unknown-resource');
    // the author does not approve their own proposal; a reviewer may; a viewer may not
    expect(brief(t.h.send(t.who.contributor, 'source.review', { proposalId: pid, rev: 1, verdict: 'approve', body: '' }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.viewer, 'source.review', { proposalId: pid, rev: 1, verdict: 'approve', body: '' }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: pid, rev: 1, verdict: 'approve', body: '' }))).toBe('accepted');
    // integrating: only on the host's device, with integrate
    expect(brief(t.h.send(t.who.contributor, 'source.integrate', integrateBody(t, pid)))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.maintainer, 'source.integrate', integrateBody(t, pid)))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid, 1, { tree: oid('9') })))).toBe('rejected:invalid-payload');
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid)))).toBe('accepted');
    expect(sourceExt(t.state()).accepted).toMatchObject({ commit: oid('f'), tree: oid('c'), proposalId: pid });
    expect(sourceExt(t.state()).proposals[pid]!.st).toBe('integrated');
    // rejecting needs integrate; a rejected proposal is kept, closed
    const other = made(t.h.send(t.who.contributor, 'source.propose', proposeBody({ base: { commit: oid('f'), tree: oid('c') }, tree: oid('7') })));
    expect(brief(t.h.send(t.who.contributor, 'source.reject', { proposalId: other, reason: 'no' }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.maintainer, 'source.reject', { proposalId: other, reason: 'Covered by the other.' }))).toBe('accepted');
    expect(sourceExt(t.state()).proposals[other]!.st).toBe('rejected');
    expect(brief(t.h.send(t.who.contributor, 'source.withdraw', { proposalId: other }))).toBe('rejected:not-allowed');
  });

  it('a review attaches to one revision: a revise clears approvals, and a stale base is refused at integration', { timeout: 30_000 }, () => {
    const t = initialised('source-revise');
    const pid = made(t.h.send(t.who.contributor, 'source.propose', proposeBody()));
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: pid, rev: 1, verdict: 'approve', body: '' }))).toBe('accepted');
    // another proposal is integrated first: the accepted revision moves
    const first = made(t.h.send(t.who.maintainer, 'source.propose', proposeBody({ tree: oid('5') })));
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: first, rev: 1, verdict: 'approve', body: '' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, first, 1, { to: oid('6'), tree: oid('5') })))).toBe('accepted');
    // the first proposal is approved but stale: refused, nothing moves
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid, 1, { from: oid('6') })))).toBe('rejected:revision-conflict');
    expect(sourceExt(t.state()).accepted!.commit).toBe(oid('6'));
    // a revise against the wrong revision is refused; against the right one it clears the approval
    const rebased = { proposalId: pid, base: { commit: oid('6'), tree: oid('5') }, tree: oid('8'), patch: { hash: sha('2'), length: 90 }, files: [file('src/tides.txt')] };
    expect(brief(t.h.send(t.who.contributor, 'source.revise', { ...rebased, rev: 2 }))).toBe('rejected:revision-conflict');
    expect(brief(t.h.send(t.who.reviewer, 'source.revise', { ...rebased, rev: 1 }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'source.revise', { ...rebased, rev: 1 }))).toBe('accepted');
    expect(sourceExt(t.state()).proposals[pid]).toMatchObject({ rev: 2, ok: [], base: oid('6') });
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid, 2, { tree: oid('8') })))).toBe('rejected:not-allowed');
    // a review of the earlier revision is stale
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: pid, rev: 1, verdict: 'approve', body: '' }))).toBe('rejected:revision-conflict');
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: pid, rev: 2, verdict: 'changes', body: 'Line 3 too.' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'source.review', { proposalId: pid, rev: 2, verdict: 'approve', body: '' }))).toBe('accepted');
    // changes asked: not ready, even with an approval
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid, 2, { tree: oid('8') })))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.reviewer, 'source.review', { proposalId: pid, rev: 2, verdict: 'approve', body: 'Done.' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'source.integrate', integrateBody(t, pid, 2, { tree: oid('8') })))).toBe('accepted');
    // a base that was never accepted is refused
    expect(brief(t.h.send(t.who.contributor, 'source.propose', proposeBody({ base: { commit: oid('4'), tree: oid('3') } })))).toBe('rejected:invalid-payload');
  });

  it('a removed member\'s proposal is refused, and nothing of it is stored', { timeout: 30_000 }, () => {
    const t = initialised('source-revoked');
    const who: Who = t.who.contributor;
    expect(brief(t.h.send(who, 'source.propose', proposeBody({ title: 'Before' })))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'member.remove', { personId: t.id(who) }))).toBe('accepted');
    const count = sourceExt(t.state()).count;
    const r = t.h.send(who, 'source.propose', proposeBody({ title: 'After' }));
    expect(brief(r)).not.toBe('accepted');
    expect(sourceExt(t.state()).count).toBe(count);
  });
});

describe('the path rule at the boundary', () => {
  it('refuses traversal, absolute and drive paths, reserved Windows names, .git, short names, bad characters', { timeout: 10_000 }, () => {
    const cases: Array<[string, string | null]> = [
      ['src/tides.txt', null], ['docs/a b/c.md', null], ['a.b.c', null],
      ['../escape', 'traversal'], ['src/../../escape', 'traversal'], ['/etc/passwd', 'absolute'], ['\\\\server\\share', 'absolute'], ['C:/Windows/x', 'drive'], ['c:x', 'drive'],
      ['CON', 'reserved-name'], ['con.txt', 'reserved-name'], ['src/aux/x', 'reserved-name'], ['LPT1.log', 'reserved-name'], ['nul', 'reserved-name'],
      ['.git/config', 'git-internals'], ['src/.GIT/hooks/pre-commit', 'git-internals'], ['GIT~1/config', 'short-name'],
      ['a\\b', 'invalid-character'], ['a:b', 'drive'], ['ab:c', 'invalid-character'], ['what?', 'invalid-character'], ['x\u0001y', 'invalid-character'],
      ['trail.', 'trailing-dot-or-space'], ['trail ', 'trailing-dot-or-space'], ['a//b', 'invalid-name'], ['./a', 'invalid-name'], ['', 'empty'], ['x'.repeat(1025), 'too-long'],
    ];
    expect(cases.map(([p]) => sourcePathProblem(p))).toEqual(cases.map(([, want]) => want));
  });

  it('refuses two paths that differ only in letter case, folders included, in a proposal and at the host', { timeout: 10_000 }, () => {
    expect(caseCollision(['README.md', 'Readme.md'])).toEqual(['README.md', 'Readme.md']);
    expect(caseCollision(['Docs/a.md', 'docs/b.md'])).toEqual(['Docs', 'docs']);
    expect(caseCollision(['docs/a.md', 'docs/b.md'])).toBeNull();
    expect(sourceFilesSchema.safeParse([file('README.md'), file('readme.md')]).success).toBe(false);
    expect(sourceProposePayload.safeParse(proposeBody({ files: [file('../outside')] })).success).toBe(false);
    const t = initialised('source-paths');
    expect(brief(t.h.send(t.who.contributor, 'source.propose', proposeBody({ files: [file('src/CON.txt')] })))).toBe('rejected:invalid-payload');
    expect(brief(t.h.send(t.who.contributor, 'source.propose', proposeBody({ files: [file('a/x.md'), file('A/y.md')] })))).toBe('rejected:invalid-payload');
  });
});

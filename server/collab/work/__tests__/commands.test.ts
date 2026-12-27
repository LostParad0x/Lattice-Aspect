import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE, targetKey } from '../../../../shared/collab/ids.js';
import { CORE_COMMAND_TYPES } from '../../../../shared/collab/commands.js';
import { ARTIFACT_COMMAND_TYPES } from '../../../../shared/collab/artifacts.js';
import { SHARED_ISSUE_COMMAND_TYPES } from '../../../../shared/collab/issues.js';
import { ROOM_COMMAND_TYPES, recordIdOf } from '../../../../shared/collab/room.js';
import { DOCUMENT_COMMAND_TYPES } from '../../../../shared/collab/doc-commands.js';
import { coreRegistry } from '../../core/commands.js';
import { artifactsExt } from '../../core/commands-artifacts.js';
import { projectEvents } from '../../core/projection.js';
import type { BlobStore } from '../../store/blobs.js';
import { decode, encode, serveBlobRequest } from '../transfer.js';
import { answer, brief, opaque, team, type Who } from '../../core/__tests__/fixtures.js';

/**
 * Package 3C's command types through the core's host, deterministically (a seeded random source, a fake clock the test
 * moves, an in-memory store; no file, socket or timer): reservations that lapse without losing anyone's work; two
 * replacements of one head that both survive; paths refused at the host; a stale issue edit refused; the chain from
 * issue to verified close, where a reported fix, an agent and evidence for another revision verify nothing; a replayed
 * receipt; and scopes: an excluded member receives nothing of a restricted artifact, issue or evidence, and the host's
 * transfer path answers a hidden version exactly as an absent one.
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

type Team = ReturnType<typeof team>;
const H = (c: string) => c.repeat(64);
const content = (c: string, length = 1000) => ({ hash: H(c), length, mediaType: 'application/octet-stream' });

function made(r: ReturnType<Team['h']['send']>): string {
  const o = answer(r);
  if (!('status' in o) || o.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(o)}`);
  return recordIdOf(o.commandKey);
}
function withRevision(t: Team, who: Who, type: string, payload: unknown, expectedRevision: number) {
  const command = t.h.command(who, type, payload);
  command.target = { ...command.target, expectedRevision };
  return t.h.submit(t.h.envelope(who, command), who.device.deviceId);
}
const rev = (t: Team, type: string, id: string) => t.state().revisions[targetKey({ type, id })] ?? 0;
const create = (t: Team, who: Who, path = 'assets/logo.png', extra: Record<string, unknown> = {}) =>
  t.h.send(who, 'artifact.create', { scopeId: PROJECT_SCOPE, path, name: 'Logo', kind: 'file', content: content('a'), note: '', ...extra });

describe('the 3C command types are registered after the earlier packages', () => {
  it('registers each artifact, issue and evidence type once, after the room\'s', { timeout: 10_000 }, () => {
    const types = coreRegistry().types();
    const before = CORE_COMMAND_TYPES.length + DOCUMENT_COMMAND_TYPES.length + ROOM_COMMAND_TYPES.length;
    const own: readonly string[] = [...ARTIFACT_COMMAND_TYPES, ...SHARED_ISSUE_COMMAND_TYPES]; // other packages register after the room's too
    expect(types.slice(before).filter((t) => own.includes(t))).toEqual(own);
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('artifacts: versions, proposals and reservations', () => {
  it('two replacements on one head both survive: the first becomes the head, the second stays a sibling proposal', { timeout: 10_000 }, () => {
    const t = team('3c-siblings');
    const id = made(create(t, t.who.owner));
    const a = made(t.h.send(t.who.owner, 'artifact.propose', { artifactId: id, base: id, content: content('b'), note: 'mine', accept: true }));
    const b = made(t.h.send(t.who.contributor, 'artifact.propose', { artifactId: id, base: id, content: content('c'), note: 'theirs', accept: true }));
    const ext = artifactsExt(t.state()).artifacts[id]!;
    expect(ext.head).toBe(a);
    expect([ext.versions[a]!.b, ext.versions[b]!.b, ext.versions[b]!.a, ext.versions[b]!.h]).toEqual([id, id, 0, H('c')]);
    // someone who may edit accepts the sibling against the artifact's revision; a stale revision is refused
    expect(brief(withRevision(t, t.who.maintainer, 'artifact.accept', { artifactId: id, versionId: b }, rev(t, 'artifact', id) - 1))).toBe('rejected:revision-conflict');
    expect(brief(withRevision(t, t.who.maintainer, 'artifact.accept', { artifactId: id, versionId: b }, rev(t, 'artifact', id)))).toBe('accepted');
    expect(artifactsExt(t.state()).artifacts[id]!.head).toBe(b);
    // a reviewer may suggest a version but never makes it the head
    const r = answer(t.h.send(t.who.reviewer, 'artifact.propose', { artifactId: id, base: b, content: content('d'), note: '', accept: true }));
    expect(r).toMatchObject({ status: 'accepted' });
    expect(artifactsExt(t.state()).artifacts[id]!.head).toBe(b);
    expect(brief(t.h.send(t.who.viewer, 'artifact.propose', { artifactId: id, base: b, content: content('e'), note: '', accept: false }))).toBe('rejected:not-allowed');
  });

  it('a reservation lapses by the host\'s clock without discarding the earlier holder\'s work', { timeout: 10_000 }, () => {
    const t = team('3c-reservation');
    const id = made(create(t, t.who.owner));
    expect(brief(withRevision(t, t.who.contributor, 'artifact.reserve', { artifactId: id, ttlMs: 60_000 }, rev(t, 'artifact', id)))).toBe('accepted');
    // while it holds, nobody else reserves or makes a version the head
    expect(brief(withRevision(t, t.who.maintainer, 'artifact.reserve', { artifactId: id, ttlMs: 60_000 }, rev(t, 'artifact', id)))).toBe('rejected:not-allowed');
    const held = made(t.h.send(t.who.maintainer, 'artifact.propose', { artifactId: id, base: id, content: content('b'), note: '', accept: true }));
    expect(artifactsExt(t.state()).artifacts[id]!.versions[held]!.a).toBe(0);
    // the contributor goes quiet (a disconnected device); the reservation lapses by the host's clock
    t.h.now += 61_000;
    expect(brief(withRevision(t, t.who.maintainer, 'artifact.reserve', { artifactId: id, ttlMs: 60_000 }, rev(t, 'artifact', id)))).toBe('accepted');
    const theirs = made(t.h.send(t.who.maintainer, 'artifact.propose', { artifactId: id, base: id, content: content('c'), note: '', accept: true }));
    expect(artifactsExt(t.state()).artifacts[id]!.head).toBe(theirs);
    // the contributor comes back with the work done while disconnected: kept as a proposal on its base, never discarded
    const late = answer(t.h.send(t.who.contributor, 'artifact.propose', { artifactId: id, base: id, content: content('f'), note: 'done offline', accept: true }));
    expect(late).toMatchObject({ status: 'accepted' });
    const ext = artifactsExt(t.state()).artifacts[id]!;
    const lateId = recordIdOf((late as { commandKey: string }).commandKey);
    expect([ext.head, ext.versions[lateId]!.h, ext.versions[lateId]!.a, ext.versions[lateId]!.b]).toEqual([theirs, H('f'), 0, id]);
    // the holder releases; an outsider to the reservation cannot
    expect(brief(t.h.send(t.who.contributor, 'artifact.release', { artifactId: id }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.maintainer, 'artifact.release', { artifactId: id }))).toBe('accepted');
  });

  it('refuses unsafe paths and a second spelling of a path or folder the sender can see', { timeout: 10_000 }, () => {
    const t = team('3c-paths');
    made(create(t, t.who.owner, 'Docs/Plan.pdf'));
    for (const bad of ['../outside.bin', '/etc/passwd', 'C:/Windows/x.dll', 'a\\b.bin', 'con.txt', 'docs/aux', 'x/./y', '.git/config', 'GIT~1/x', 'trailing.', '\\\\server\\share']) {
      expect([bad, brief(create(t, t.who.owner, bad))]).toEqual([bad, 'rejected:invalid-payload']);
    }
    expect(brief(create(t, t.who.owner, 'docs/plan.pdf'))).toBe('rejected:exists');
    expect(brief(create(t, t.who.owner, 'docs/Other.pdf'))).toBe('rejected:exists');
    expect(brief(create(t, t.who.owner, 'Docs/Plan.pdf/inner.bin'))).toBe('rejected:exists');
    expect(brief(create(t, t.who.owner, 'Docs/Other.pdf'))).toBe('accepted');
  });
});

/** An issue, a task claimed by `executor`, an attempt under it and a fix reported on `source`. */
function chain(t: Team, executor: Who, policy: 'check' | 'acceptance' | 'none', commit = 'abc1234') {
  const issueId = made(t.h.send(t.who.owner, 'issue.create', { scopeId: PROJECT_SCOPE, status: 'ready', title: 'Crash on export', description: '', type: 'bug', priority: 'high', criteria: ['Exports finish'], owners: [], dependsOn: [], links: [], policy }));
  const taskId = made(t.h.send(t.who.owner, 'room.task.create', { scopeId: PROJECT_SCOPE, title: 'Fix the export', body: '', status: 'open', priority: 'normal', owner: null, dependsOn: [], criteria: [], links: [] }));
  expect(brief(withRevision(t, executor, 'room.task.claim', { taskId, agent: null }, rev(t, 'task', taskId)))).toBe('accepted');
  // someone who is not the task's execution owner cannot start an attempt under it
  const other = executor === t.who.maintainer ? t.who.contributor : t.who.maintainer;
  expect(brief(withRevision(t, other, 'issue.attempt', { issueId, taskId, reason: '' }, rev(t, 'issue', issueId)))).toBe('rejected:not-allowed');
  const attemptId = made(withRevision(t, executor, 'issue.attempt', { issueId, taskId, reason: 'first try' }, rev(t, 'issue', issueId)));
  expect(brief(withRevision(t, executor, 'issue.fix', { issueId, attemptId, changes: [{ kind: 'commit', sha: commit }], source: { commit, dirty: false }, summary: 'Null check' }, rev(t, 'issue', issueId)))).toBe('accepted');
  return { issueId, taskId, attemptId };
}
const closeResolved = (t: Team, who: Who, issueId: string) => withRevision(t, who, 'issue.transition', { issueId, to: 'closed', reason: 'done', resolution: 'resolved', duplicateOf: null }, rev(t, 'issue', issueId));
const testEvidence = (t: Team, who: Who, issueId: string, attemptId: string, commit: string, result: 'passed' | 'failed', extra: Record<string, unknown> = {}) => t.h.send(who, 'evidence.record', {
  kind: 'tested-revision', issueId, attemptId, scopeId: null, source: { commit, dirty: false }, document: null, check: { command: 'npm test', exitCode: result === 'passed' ? 0 : 1, result, summary: '' },
  environment: { os: 'windows-11', node: '22' }, outputs: [], build: null, instance: null, receiptKey: null, causedBy: attemptId, summary: '', reportedAt: t.h.now, ...extra,
});

describe('shared issues: revisions, the chain and verification', () => {
  it('a concurrent edit against the same revision is refused, never silently lost', { timeout: 10_000 }, () => {
    const t = team('3c-stale');
    const { issueId } = chain(t, t.who.contributor, 'none');
    const r0 = rev(t, 'issue', issueId);
    expect(brief(withRevision(t, t.who.maintainer, 'issue.update', { issueId, set: { title: 'Crash on PDF export' } }, r0))).toBe('accepted');
    expect(brief(withRevision(t, t.who.owner, 'issue.update', { issueId, set: { priority: 'urgent' } }, r0))).toBe('rejected:revision-conflict');
    expect(brief(t.h.send(t.who.owner, 'issue.update', { issueId, set: { priority: 'urgent' } }))).toBe('rejected:invalid-payload');
  });

  it('closing as resolved follows the policy: a reported fix, an agent or evidence for another revision verifies nothing', { timeout: 10_000 }, () => {
    const t = team('3c-verify');
    const { issueId, attemptId } = chain(t, t.who.contributor, 'check', 'abc1234');
    // a reported fix is not verification
    expect(brief(closeResolved(t, t.who.owner, issueId))).toBe('rejected:not-allowed');
    // a collaborator's passing test on another revision applies to that revision only
    const elsewhere = made(testEvidence(t, t.who.contributor, issueId, attemptId, 'fff9999', 'passed'));
    expect(brief(withRevision(t, t.who.reviewer, 'issue.verify', { issueId, attemptId, evidenceIds: [elsewhere], result: 'passed', note: '' }, rev(t, 'issue', issueId)))).toBe('rejected:not-allowed');
    // a packaged artifact is not a test
    const pkg = made(t.h.send(t.who.contributor, 'evidence.record', { kind: 'packaged-artifact', issueId, attemptId, scopeId: null, source: { commit: 'abc1234', dirty: false }, document: null, check: null, environment: {}, outputs: [], build: { buildId: 'build-42', artifactSha256: null, label: 'Nightly' }, instance: null, receiptKey: null, causedBy: null, summary: '', reportedAt: t.h.now }));
    expect(brief(withRevision(t, t.who.reviewer, 'issue.verify', { issueId, attemptId, evidenceIds: [pkg], result: 'passed', note: '' }, rev(t, 'issue', issueId)))).toBe('rejected:not-allowed');
    // without evidence only an owner or a maintainer accepts; a reviewer's acceptance is refused
    expect(brief(withRevision(t, t.who.reviewer, 'issue.verify', { issueId, attemptId, evidenceIds: [], result: 'passed', note: '' }, rev(t, 'issue', issueId)))).toBe('rejected:not-allowed');
    // the matching revision's test, attested by a person, verifies it; then it closes
    const here = made(testEvidence(t, t.who.contributor, issueId, attemptId, 'abc1234', 'passed', { reportedAt: t.h.now - 86_400_000 }));
    expect(brief(withRevision(t, t.who.reviewer, 'issue.verify', { issueId, attemptId, evidenceIds: [here], result: 'passed', note: 'Ran it here too' }, rev(t, 'issue', issueId)))).toBe('accepted');
    // a viewer manages no issues; a contributor (who manages tasks by the default policy) closes it now
    expect(brief(closeResolved(t, t.who.viewer, issueId))).toBe('rejected:not-allowed');
    expect(brief(closeResolved(t, t.who.contributor, issueId))).toBe('accepted');
  });

  it('an owner\'s acceptance satisfies the acceptance policy; a new fix makes it stale; reopening fails the fix', { timeout: 10_000 }, () => {
    const t = team('3c-accept');
    const { issueId, attemptId } = chain(t, t.who.maintainer, 'acceptance', 'abc1234');
    expect(brief(withRevision(t, t.who.owner, 'issue.verify', { issueId, attemptId, evidenceIds: [], result: 'passed', note: 'Looks right' }, rev(t, 'issue', issueId)))).toBe('accepted');
    // the executor moves the fix to another revision: the acceptance no longer applies
    expect(brief(withRevision(t, t.who.maintainer, 'issue.fix', { issueId, attemptId, changes: [], source: { commit: 'def5678', dirty: false }, summary: 'Rebased' }, rev(t, 'issue', issueId)))).toBe('accepted');
    expect(brief(closeResolved(t, t.who.owner, issueId))).toBe('rejected:not-allowed');
    expect(brief(withRevision(t, t.who.owner, 'issue.verify', { issueId, attemptId, evidenceIds: [], result: 'passed', note: 'Again' }, rev(t, 'issue', issueId)))).toBe('accepted');
    expect(brief(closeResolved(t, t.who.owner, issueId))).toBe('accepted');
    expect(brief(withRevision(t, t.who.owner, 'issue.transition', { issueId, to: 'ready', reason: 'It came back', resolution: null, duplicateOf: null }, rev(t, 'issue', issueId)))).toBe('accepted');
    expect(brief(closeResolved(t, t.who.owner, issueId))).toBe('rejected:not-allowed');
  });

  it('a replayed receipt from the same execution device is the record it already is', { timeout: 10_000 }, () => {
    const t = team('3c-receipt');
    const { issueId, attemptId } = chain(t, t.who.contributor, 'check');
    const first = made(testEvidence(t, t.who.contributor, issueId, attemptId, 'abc1234', 'passed', { receiptKey: 'run-77' }));
    const again = answer(testEvidence(t, t.who.contributor, issueId, attemptId, 'abc1234', 'passed', { receiptKey: 'run-77', attemptId: null, causedBy: null }));
    expect(again).toMatchObject({ status: 'rejected', code: 'exists' });
    expect((again as { detail: string }).detail).toContain(first);
    // another device's receipt with the same words is its own
    expect(brief(testEvidence(t, t.who.reviewer, issueId, attemptId, 'abc1234', 'passed', { receiptKey: 'run-77', causedBy: null }))).toBe('accepted');
  });
});

describe('scopes: a member without the scope receives nothing of it', () => {
  it('projects none of a restricted artifact, issue or evidence, and the transfer path answers it as absent', { timeout: 10_000 }, async () => {
    const t = team('3c-scope');
    const scopeId = opaque('scope-board');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId, label: 'Board', restricted: true, overrides: [{ personId: t.id(t.who.maintainer), add: [], remove: [] }] }))).toBe('accepted');
    const artifactId = made(create(t, t.who.owner, 'board/pack.pdf', { scopeId }));
    const issueId = made(t.h.send(t.who.owner, 'issue.create', { scopeId, status: 'ready', title: 'Merger terms', description: '', type: 'general', priority: 'high', criteria: [], owners: [], dependsOn: [], links: [{ type: 'artifact', id: artifactId, versionId: null }], policy: 'check' }));
    made(t.h.send(t.who.maintainer, 'evidence.record', { kind: 'reported-fix', issueId, attemptId: null, scopeId: null, source: null, document: null, check: null, environment: {}, outputs: [{ artifactId, versionId: artifactId }], build: null, instance: null, receiptKey: null, causedBy: null, summary: 'Terms agreed', reportedAt: t.h.now }));
    // a public issue cannot point into the restricted scope, so nobody learns a hidden id from it
    expect(brief(t.h.send(t.who.owner, 'issue.create', { scopeId: PROJECT_SCOPE, status: 'ready', title: 'Leak', description: '', type: 'general', priority: 'low', criteria: [], owners: [], dependsOn: [], links: [{ type: 'issue', id: issueId, relation: 'related' }], policy: 'none' }))).toBe('rejected:not-allowed');
    const all = t.h.store.readEvents(0, 10_000);
    const seen = projectEvents(t.state(), t.id(t.who.contributor), all, t.h.log.registry).map((i) => JSON.stringify(i)).join('\n');
    for (const marker of [artifactId, issueId, 'board/pack.pdf', 'Merger terms', 'Terms agreed', scopeId]) expect([marker, seen.includes(marker)]).toEqual([marker, false]);
    const board = projectEvents(t.state(), t.id(t.who.maintainer), all, t.h.log.registry).map((i) => JSON.stringify(i)).join('\n');
    expect(board).toContain('Merger terms');
    // the host's transfer path: the contributor's device asks for the hidden version, and for one that never existed
    const stub = {} as BlobStore;
    const ctx = { state: () => t.state(), blobs: stub, chunkSize: 64 * 1024, hashes: null as never };
    const peer = t.who.contributor.device.deviceId;
    const hidden = decode(await serveBlobRequest(ctx, peer, encode({ op: 'manifest', artifactId, versionId: artifactId })))!.header;
    const absent = decode(await serveBlobRequest(ctx, peer, encode({ op: 'manifest', artifactId: `${peer}:cnever0000000000`, versionId: `${peer}:cnever0000000000` })))!.header;
    expect(hidden).toEqual(absent);
    expect(hidden).toEqual({ ok: false, code: 'not-found' });
    // and a viewer may send no bytes at all
    const send = decode(await serveBlobRequest(ctx, t.who.viewer.device.deviceId, encode({ op: 'begin', transferId: 'u-x', hash: H('a'), length: 10, chunkSize: 65_536, chunkHashes: [] })))!.header;
    expect(send).toEqual({ ok: false, code: 'not-allowed' });
  });
});

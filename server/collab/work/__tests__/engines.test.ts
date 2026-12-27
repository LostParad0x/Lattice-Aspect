import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { newOpaqueId } from '../../core/envelope.js';
import { cryptoRandom } from '../../core/identity.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { installAt } from '../install.js';
import { WorkTestEngine, stopAll, until } from './harness.js';

/**
 * Artifacts, shared issues and evidence on two real in-process engines over loopback (package 3C): a host (an owner) and
 * a contributor, with 64 KiB chunks so a file of a few hundred KiB is several chunks.
 *
 * - The host's file reaches the member through a cut connection: the transfer resumes with only the chunks it lacked, is
 *   verified, and installs at its place in the member's own folder (and does not replace local work unasked).
 * - A chunk the host sends damaged is refused by the member's store and fetched again; a generated output is not fetched
 *   until asked (on demand).
 * - The member's own version reaches the host through a cut; two replacements made at once on one head both survive.
 * - A stale issue edit is refused with the issue as it is now; a replayed evidence receipt is the record it already is.
 * - A member without a restricted scope sees neither its artifact nor its issue, nor counts them.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2), no engine process, every engine stopped in afterEach even
 * on failure, the test limited by its timeout, 127.0.0.1 only, no multicast; temporary folders only.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const CHUNK = 64 * 1024;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const folder = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `collab-3c-${name}-`));
const put = (root: string, rel: string, bytes: Uint8Array) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), bytes); };

describe('artifacts and shared issues between two engines', () => {
  it('transfers, resumes, verifies, refuses a corrupt chunk, keeps both replacements, refuses a stale edit and hides a scope', { timeout: 240_000 }, async () => {
    // the transfer seams: the host counts (and once damages) the chunks it sends; the member's connection is cut once
    const served = new Map<number, number>();
    let corruptOnce: number | null = null, cutAt: number | null = null;
    const hostFaults = { outgoing: (_p: string, i: number, b: Uint8Array) => {
      served.set(i, (served.get(i) ?? 0) + 1);
      if (corruptOnce !== i) return b;
      corruptOnce = null;
      const bad = Buffer.from(b);
      bad[10] = bad[10]! ^ 0xff;
      return new Uint8Array(bad);
    } };
    const memberFaults = { beforeChunk: (_p: string, i: number) => { if (cutAt === i) { cutAt = null; throw new Error('the connection was cut'); } } };

    const owner = makePerson('Owner'), member = makePerson('Member');
    const [ownerDev, memberDev] = await Promise.all([makeDevice(owner), makeDevice(member)]);
    const a = await WorkTestEngine.start('host', testRoot('3c-a'), caps, { faults: hostFaults });
    const b = await WorkTestEngine.start('member', testRoot('3c-b'), caps, { faults: memberFaults });
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(memberDev);
    const rootA = folder('a'), rootB = folder('b');
    const { projectId } = await a.ok('project.create', { name: 'Harbour models' });
    const pid = projectId as SharedProjectId;
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the member connected');

    // ---- 1. the host's file reaches the member through a cut, verified, and installs in the member's own folder
    const plan = randomBytes(5 * CHUNK + 1234);
    put(rootA, 'docs/plan.pdf', plan);
    served.clear();
    cutAt = 3;
    const created = await a.ok('artifact.create', { projectId: pid, file: path.join(rootA, 'docs/plan.pdf'), scopeId: 'project', path: 'docs/plan.pdf', kind: 'file', note: 'First cut', requestKey: 'plan-create-0001' });
    const again = await a.ok('artifact.create', { projectId: pid, file: path.join(rootA, 'docs/plan.pdf'), scopeId: 'project', path: 'docs/plan.pdf', kind: 'file', note: 'First cut', requestKey: 'plan-create-0001' });
    expect(again.artifactId).toBe(created.artifactId);
    const headOn = async (e: WorkTestEngine, artifactId: string) => {
      const r = await e.request('artifact.get', { projectId: pid, artifactId });
      return r.ok ? r.artifact.versions.find((v) => v.versionId === r.artifact.headId)?.availability ?? null : null;
    };
    await until(async () => (await headOn(b, created.artifactId)) === 'available', 30_000, 'the plan on the member');
    expect(cutAt).toBeNull(); // the cut happened
    // resumed: the chunks that had arrived before the cut were not sent again
    expect(served.get(0)).toBe(1);
    expect([...served.values()].reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(6 + 1);
    expect((await b.ok('artifact.get', { projectId: pid, artifactId: created.artifactId })).artifact).toMatchObject({ path: 'docs/plan.pdf', name: 'plan.pdf', kind: 'file', onDemand: false, versions: [{ hash: sha(plan), length: plan.length, mediaType: 'application/pdf', state: 'head' }] });
    // installed as the service installs it: the engine verifies the bytes again (deep), then they are copied into place
    const verified = await b.ok('artifact.local', { projectId: pid, artifactId: created.artifactId, versionId: created.versionId, deep: true });
    expect(verified).toMatchObject({ path: 'docs/plan.pdf', hash: sha(plan), length: plan.length, known: [sha(plan)] });
    const install = (replace: boolean) => installAt({ root: rootB, rel: verified.path, source: verified.file, hash: verified.hash, length: verified.length, known: new Set(verified.known), replace, keepFree: 0 });
    expect(await install(false)).toEqual({ path: 'docs/plan.pdf', replaced: false });
    expect(sha(fs.readFileSync(path.join(rootB, 'docs/plan.pdf')))).toBe(sha(plan));
    // local work at that path is not replaced unasked
    fs.writeFileSync(path.join(rootB, 'docs/plan.pdf'), 'my local edits');
    await expect(install(false)).rejects.toMatchObject({ code: 'local-changes' });
    expect(fs.readFileSync(path.join(rootB, 'docs/plan.pdf'), 'utf8')).toBe('my local edits');
    expect(await install(true)).toEqual({ path: 'docs/plan.pdf', replaced: true });
    expect(sha(fs.readFileSync(path.join(rootB, 'docs/plan.pdf')))).toBe(sha(plan));

    // ---- 2. a generated output waits until asked; a chunk sent damaged is refused and fetched again
    const build = randomBytes(2 * CHUNK + 77);
    put(rootA, 'build/app.zip', build);
    served.clear();
    corruptOnce = 1;
    const gen = await a.ok('artifact.create', { projectId: pid, file: path.join(rootA, 'build/app.zip'), scopeId: 'project', path: 'build/app.zip', kind: 'generated', note: '', requestKey: 'gen-create-00001' });
    await until(async () => (await headOn(b, gen.artifactId)) !== null, 15_000, 'the build on the member');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await headOn(b, gen.artifactId)).toBe('on-demand');
    expect(served.size).toBe(0);
    await b.ok('artifact.fetch', { projectId: pid, artifactId: gen.artifactId, versionId: gen.versionId });
    await until(async () => (await headOn(b, gen.artifactId)) === 'available', 30_000, 'the build fetched on demand');
    expect(served.get(1)).toBe(2);
    expect(corruptOnce).toBeNull();
    const local = await b.ok('artifact.local', { projectId: pid, artifactId: gen.artifactId, versionId: gen.versionId, deep: true });
    expect(sha(fs.readFileSync(local.file))).toBe(sha(build));

    // ---- 3. the member's own version reaches the host through a cut; two replacements on one head both survive
    const mine = randomBytes(3 * CHUNK + 5), theirs = randomBytes(2 * CHUNK + 9);
    put(rootB, 'docs/plan.pdf', mine);
    put(rootA, 'docs/plan.pdf', theirs);
    cutAt = 2;
    const [pa, pb] = await Promise.all([
      a.ok('artifact.propose', { projectId: pid, file: path.join(rootA, 'docs/plan.pdf'), artifactId: created.artifactId, base: created.versionId, note: 'Host edit', accept: true, requestKey: 'prop-host-00001' }),
      b.ok('artifact.propose', { projectId: pid, file: path.join(rootB, 'docs/plan.pdf'), artifactId: created.artifactId, base: created.versionId, note: 'Member edit', accept: true, requestKey: 'prop-member-0001' }),
    ]);
    await until(async () => {
      const r = await a.ok('artifact.get', { projectId: pid, artifactId: created.artifactId });
      return r.artifact.versions.length === 3 && r.artifact.versions.every((v) => v.availability === 'available');
    }, 30_000, 'both versions on the host, the member\'s bytes included');
    const view = (await a.ok('artifact.get', { projectId: pid, artifactId: created.artifactId })).artifact;
    const va = view.versions.find((v) => v.versionId === pa.versionId)!, vb = view.versions.find((v) => v.versionId === pb.versionId)!;
    expect([va.base, vb.base, va.hash, vb.hash]).toEqual([created.versionId, created.versionId, sha(theirs), sha(mine)]);
    expect([va.state, vb.state].sort()).toEqual(['head', 'proposal']);
    expect(view.proposals).toBe(1);
    expect(cutAt).toBeNull();
    // the member sees both, and fetches the host's version too
    await until(async () => {
      const r = await b.ok('artifact.get', { projectId: pid, artifactId: created.artifactId });
      return r.artifact.versions.length === 3 && r.artifact.versions.every((v) => v.availability === 'available');
    }, 30_000, 'both versions on the member');

    // ---- 4. a stale issue edit is refused with the issue as it is now
    const issue = await a.ok('issue.create', { projectId: pid, scopeId: 'project', status: 'ready', title: 'Hull mesh has holes', description: '', type: 'bug', priority: 'medium', criteria: ['Closed mesh'], owners: [], dependsOn: [], links: [{ type: 'artifact', id: created.artifactId, versionId: pb.versionId }], policy: 'check', requestKey: 'issue-create-0001' });
    await until(async () => (await b.request('issue.get', { projectId: pid, issueId: issue.issueId })).ok === true, 15_000, 'the issue on the member');
    const rev0 = (await b.ok('issue.get', { projectId: pid, issueId: issue.issueId })).issue.revision;
    const first = await b.ok('issue.update', { projectId: pid, issueId: issue.issueId, expectedRevision: rev0, set: { title: 'Hull mesh has two holes' } });
    expect(first.durability).toBe('accepted');
    const stale = await a.ok('issue.update', { projectId: pid, issueId: issue.issueId, expectedRevision: rev0, set: { priority: 'urgent' } });
    expect([stale.durability, stale.code, stale.current?.title, stale.current?.priority]).toEqual(['rejected', 'revision-conflict', 'Hull mesh has two holes', 'medium']);

    // ---- 5. a replayed receipt is the record it already is
    const record = { kind: 'tested-revision' as const, issueId: issue.issueId, attemptId: null, scopeId: null, source: { commit: 'abc1234', dirty: false }, document: null, check: { command: 'npm test', exitCode: 0, result: 'passed' as const, summary: '' }, environment: { os: 'windows-11' }, outputs: [], build: null, instance: null, receiptKey: 'run-0001', causedBy: null, summary: '', reportedAt: Date.now() };
    const ev1 = await b.ok('evidence.record', { projectId: pid, record, requestKey: 'ev-0000001' });
    expect([ev1.durability, ev1.replayed]).toEqual(['accepted', false]);
    const ev2 = await b.ok('evidence.record', { projectId: pid, record: { ...record, reportedAt: Date.now() + 3_600_000 }, requestKey: 'ev-0000002' });
    expect([ev2.evidenceId, ev2.replayed]).toEqual([ev1.evidenceId, true]);
    await until(async () => (await a.ok('evidence.list', { projectId: pid, issueId: issue.issueId })).total === 1, 15_000, 'the evidence on the host');
    expect((await a.ok('evidence.get', { projectId: pid, evidenceId: ev1.evidenceId })).evidence).toMatchObject({ executionDevice: memberDev.device.deviceId, actor: { personId: member.key.personId }, environment: { os: 'windows-11' } });

    // ---- 6. a restricted scope: the member sees neither its artifact nor its issue, nor counts them
    const scopeId = newOpaqueId(cryptoRandom, 'scope');
    await a.ok('project.submit', { projectId, type: 'scope.set', payload: { scopeId, label: 'Board only', restricted: true, overrides: [] } });
    put(rootA, 'board/terms.pdf', randomBytes(1000));
    const hidden = await a.ok('artifact.create', { projectId: pid, file: path.join(rootA, 'board/terms.pdf'), scopeId, path: 'board/terms.pdf', kind: 'file', note: '', requestKey: 'hidden-art-0001' });
    const hiddenIssue = await a.ok('issue.create', { projectId: pid, scopeId, status: 'ready', title: 'Merger terms', description: '', type: 'general', priority: 'high', criteria: [], owners: [], dependsOn: [], links: [], policy: 'none', requestKey: 'hidden-iss-0001' });
    // a public record after them, so the member is known to have caught up past them
    const last = await a.ok('issue.create', { projectId: pid, scopeId: 'project', status: 'backlog', title: 'Public follow-up', description: '', type: 'general', priority: 'low', criteria: [], owners: [], dependsOn: [], links: [], policy: 'none', requestKey: 'public-iss-0001' });
    await until(async () => (await b.request('issue.get', { projectId: pid, issueId: last.issueId })).ok === true, 15_000, 'the public follow-up on the member');
    expect((await a.ok('artifact.list', { projectId: pid })).total).toBe(3);
    expect((await b.ok('artifact.list', { projectId: pid })).total).toBe(2);
    expect((await b.ok('issue.list', { projectId: pid })).total).toBe(2);
    expect((await b.ok('issue.list', { projectId: pid })).issues.map((i) => i.issueId)).not.toContain(hiddenIssue.issueId);
    const absent = `${memberDev.device.deviceId}:cnever00000000000000000000000000000`;
    expect(await b.request('artifact.get', { projectId: pid, artifactId: hidden.artifactId })).toEqual(await b.request('artifact.get', { projectId: pid, artifactId: absent }));
    expect(await b.request('issue.get', { projectId: pid, issueId: hiddenIssue.issueId })).toEqual(await b.request('issue.get', { projectId: pid, issueId: absent }));
    const told = JSON.stringify([b.sent, b.events, b.logs]);
    for (const marker of [hidden.artifactId, hiddenIssue.issueId, 'board/terms.pdf', 'Merger terms', scopeId]) expect([marker, told.includes(marker)]).toEqual([marker, false]);
  });
});

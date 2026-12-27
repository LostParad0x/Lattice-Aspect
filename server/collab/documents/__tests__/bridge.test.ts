import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { Caps, converge, memberSees, shared, stopAll, waitFor } from './harness.js';

/**
 * The disk bridge end to end between two engines (package 4C; A12), on real temporary folders with the real recursive
 * watcher: an external save in one engine's folder reaches the other engine's folder; an overlapping save becomes a
 * conflict proposal holding all three texts; nothing loops; a file the bridge never wrote is never sent.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2), no engine process, every engine stopped in afterEach
 * (which stops their bridges and watchers) even on failure, the test limited by its timeout, only 127.0.0.1 listened
 * on, nearby discovery a stand-in that sends nothing; folders only under the system's temporary folder, removed after.
 */

const caps = new Caps(6);
const dirs: string[] = [];
afterEach(async () => {
  await stopAll();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

const BRIDGE_FAST = { debounceMs: 30, settleMs: 15, readRetries: 6, lockRetries: 3, lockBackoffMs: 5, retryMs: 200, rescanMs: 3_600_000, tickMs: 1_000, jumpMs: 60_000 };
const folder = (name: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `collab-4c-bridge-${name}-`)); dirs.push(d); return d; };
const read = (dir: string, rel: string) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } };

describe('the disk bridge between two engines', () => {
  it('an external save reaches the other folder, an overlapping one becomes a conflict proposal, nothing loops, and a file the bridge never wrote is never sent (A12)', { timeout: 120_000 }, async () => {
    const { host, member, projectId } = await shared(caps, { docs: { bridgeTiming: BRIDGE_FAST } });
    const pid = projectId as SharedProjectId;
    const notes = await host.ok('doc.create', { projectId: pid, path: 'notes.md', text: 'alpha\nbeta\ngamma\n' });
    const readme = await host.ok('doc.create', { projectId: pid, path: 'docs/readme.md', text: 'project readme\n' });
    await memberSees(member, projectId, notes.docId);
    await memberSees(member, projectId, readme.docId);

    const hostDir = folder('host'), memberDir = folder('member');
    // the member's folder already holds its own readme and a private file: neither was written by the bridge
    fs.mkdirSync(path.join(memberDir, 'docs'));
    fs.writeFileSync(path.join(memberDir, 'docs', 'readme.md'), 'MY-OWN-README never shared\n');
    fs.writeFileSync(path.join(memberDir, 'private.txt'), 'PRIVATE-NOTE\n');

    // the engine checks the root itself: a relative path, a missing folder and its own data folder are refused
    expect(await host.request('doc.bridge.attach', { projectId: pid, root: 'relative/folder' })).toMatchObject({ ok: false, code: 'bad-root' });
    expect(await host.request('doc.bridge.attach', { projectId: pid, root: path.join(hostDir, 'missing') })).toMatchObject({ ok: false, code: 'bad-root' });
    expect(await host.request('doc.bridge.attach', { projectId: pid, root: host.root })).toMatchObject({ ok: false, code: 'bad-root' });

    expect((await host.ok('doc.bridge.attach', { projectId: pid, root: hostDir })).status).toBe('running');
    expect((await member.ok('doc.bridge.attach', { projectId: pid, root: memberDir })).status).toBe('running');
    await waitFor(() => read(hostDir, 'notes.md') === 'alpha\nbeta\ngamma\n' && read(hostDir, 'docs/readme.md') === 'project readme\n', 10_000, 'the host folder written');
    await waitFor(() => read(memberDir, 'notes.md') === 'alpha\nbeta\ngamma\n', 10_000, 'the member folder written');
    // the member's own readme is held as local work, kept as it is, and nothing of it is sent
    const status = await member.ok('doc.bridge.status', { projectId: pid });
    expect(status.files.find((f) => f.path === 'docs/readme.md')?.state).toBe('dirty-local');
    expect(read(memberDir, 'docs/readme.md')).toBe('MY-OWN-README never shared\n');

    // an external save in the member's folder (an editor, a formatter) reaches the host's document and its folder
    fs.writeFileSync(path.join(memberDir, 'notes.md'), 'alpha\nbeta EDITED-IN-IDE\ngamma\n');
    await converge(host, member, projectId, notes.docId, (t) => t.includes('EDITED-IN-IDE'));
    await waitFor(() => read(hostDir, 'notes.md') === 'alpha\nbeta EDITED-IN-IDE\ngamma\n', 10_000, 'the host folder follows');
    // no loop: once both folders hold it, nothing more is written or submitted
    const hostSession = () => host.hostDocs(projectId).session(notes.docId as never)!;
    const settledSeq = hostSession().lastSeq;
    await new Promise((r) => setTimeout(r, 1500));
    expect(hostSession().lastSeq).toBe(settledSeq);
    expect(read(memberDir, 'notes.md')).toBe('alpha\nbeta EDITED-IN-IDE\ngamma\n');

    // an overlapping save: the member's bridge is paused while the host changes the first line and the member's
    // document catches up; then the person saves their own change to that line, against the old text
    const memberBridge = member.docsEngine.bridges.get(projectId)!;
    memberBridge.pause();
    await host.ok('doc.edit', { projectId: pid, docId: notes.docId, edits: [{ from: 0, to: 'alpha'.length, insert: 'ALPHA-FROM-HOST' }] });
    await converge(host, member, projectId, notes.docId, (t) => t.startsWith('ALPHA-FROM-HOST'));
    fs.writeFileSync(path.join(memberDir, 'notes.md'), 'alpha-from-member\nbeta EDITED-IN-IDE\ngamma\n');
    await member.ok('doc.bridge.resume', { projectId: pid, acceptRoot: false });
    await waitFor(() => memberBridge.proposals.length > 0, 10_000, 'a conflict proposal');
    const p = memberBridge.proposals[0]!.proposal;
    expect(p.base.text).toBe('alpha\nbeta EDITED-IN-IDE\ngamma\n');
    expect(p.current.text).toBe('ALPHA-FROM-HOST\nbeta EDITED-IN-IDE\ngamma\n');
    expect(p.proposed.text).toBe('alpha-from-member\nbeta EDITED-IN-IDE\ngamma\n');
    // nothing of the conflicting save was applied, and the person's file is left as they saved it
    await new Promise((r) => setTimeout(r, 500));
    expect(await host.text(projectId, notes.docId)).toBe('ALPHA-FROM-HOST\nbeta EDITED-IN-IDE\ngamma\n');
    expect(read(memberDir, 'notes.md')).toBe('alpha-from-member\nbeta EDITED-IN-IDE\ngamma\n');

    // files the bridge never wrote never left the member's disk
    expect(await host.text(projectId, readme.docId)).toBe('project readme\n');
    expect((await host.ok('doc.list', { projectId: pid })).docs.map((d) => d.path).sort()).toEqual(['docs/readme.md', 'notes.md']);
    const hostAll = JSON.stringify(host.events) + host.logs.join('\n');
    expect(hostAll).not.toContain('MY-OWN-README');
    expect(hostAll).not.toContain('PRIVATE-NOTE');
    expect(read(hostDir, 'private.txt')).toBeNull();
    for (const docId of [notes.docId, readme.docId]) expect(host.hostDocs(projectId).session(docId as never)!.text()).not.toMatch(/MY-OWN-README|PRIVATE-NOTE/);
  });
});

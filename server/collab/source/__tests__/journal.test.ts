import { afterEach, describe, expect, it } from 'vitest';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot } from '../../binding/__tests__/harness.js';
import { acceptedRef } from '../engine.js';
import { SourceTestEngine, g, stopAll, twoCheckouts, until } from './harness.js';

/**
 * An integration cut at each step of its journal recovers to the complete old accepted state or the complete new one,
 * never a half (BRIEF 8.2). The steps: the journal row written (ref not moved), the accepted ref moved (log not yet
 * written), the log written (journal not yet cleared). A cut throws where a crash would stop the work. After the cut the
 * ref and the log must agree again: on the same engine (its next op or tick recovers), and across a real engine restart
 * from its data folder (recovery reads only the journal row, the log and the ref).
 *
 * Caps: at most 3 libp2p nodes in this file (makes 3: one host engine, started again twice from its data folder), every
 * engine stopped in afterEach, 127.0.0.1 only; git runs bounded; the test has its timeout.
 */

const caps = new Caps(3);
afterEach(async () => { await stopAll(); }, 30_000);

type Step = 'journal' | 'ref' | 'logged';

describe('an integration cut at each journal step', () => {
  it('recovers to the whole old or the whole new accepted revision, on the same engine and after a restart', { timeout: 180_000 }, async () => {
    const repos = twoCheckouts('journal');
    const owner = makePerson('Owner'), dev = await makeDevice(owner);
    const root = testRoot('src-journal');
    let cut: Step | null = null;
    const faults = (step: Step) => { if (step === cut) { cut = null; throw new Error(`cut at ${step}`); } };
    let a = await SourceTestEngine.start('host', root, caps, { source: { faults, tickMs: 100 } });
    await a.ok('net.configure', LOOPBACK_LAN);
    await a.provide(dev);
    const { projectId } = await a.ok('project.create', { name: 'Journal' });
    await a.ok('source.init', { projectId, root: repos.a });
    await a.ok('source.settings.set', { projectId, requiredApprovals: 0 });
    const ref = acceptedRef(projectId);
    const refNow = () => g(repos.a, ['rev-parse', ref]);
    const accepted = async (e: SourceTestEngine) => (await e.ok('source.status', { projectId, root: repos.a })).accepted!.commit;
    let n = 0;
    const proposal = async (e: SourceTestEngine) => (await e.ok('source.propose.text', { projectId, root: repos.a, title: `Change ${++n}`, body: '', files: [{ path: `notes/${n}.md`, text: `note ${n}\n` }], document: null })).proposalId;

    // each cut on the same engine
    for (const step of ['journal', 'ref', 'logged'] as const) {
      const before = await accepted(a);
      const pid = await proposal(a);
      cut = step;
      const r = await a.request('source.integrate', { projectId, proposalId: pid, rev: 1, root: repos.a }) as { ok: boolean };
      expect(r.ok).toBe(false);
      // the next op (or the engine's tick) recovers; the journal goes and the ref agrees with the log
      await until(async () => !(await a.ok('source.status', { projectId, root: repos.a })).journal, 10_000, `recovery after a cut at ${step}`);
      const after = await accepted(a);
      expect(refNow()).toBe(after);
      const view = (await a.ok('source.proposal', { projectId, proposalId: pid })).proposal;
      if (step === 'logged') {
        // the log holds it: the whole new state
        expect(after).not.toBe(before);
        expect(g(repos.a, ['rev-parse', `${after}^`])).toBe(before);
        expect(g(repos.a, ['show', `${after}:notes/${n}.md`])).toBe(`note ${n}`);
        expect(view.status).toBe('integrated');
      } else {
        // the log does not: the whole old state, and the proposal still open to integrate again
        expect(after).toBe(before);
        expect(view.status).toBe('open');
        const again = await a.ok('source.integrate', { projectId, proposalId: pid, rev: 1, root: repos.a });
        expect(refNow()).toBe(again.commit);
        expect(await accepted(a)).toBe(again.commit);
      }
    }

    // a cut after the ref moved, then the engine is gone: a new engine from the same data folder puts it back
    await a.stop();
    a = await SourceTestEngine.start('host', root, caps, { source: { faults, tickMs: 3_600_000 } });
    await a.ok('net.configure', LOOPBACK_LAN);
    await a.provide(dev);
    await until(async () => !!(await a.request('source.status', { projectId }) as { ok: boolean }).ok, 20_000, 'the project reopened');
    const before = await accepted(a);
    const pid = await proposal(a);
    cut = 'ref';
    expect(((await a.request('source.integrate', { projectId, proposalId: pid, rev: 1, root: repos.a })) as { ok: boolean }).ok).toBe(false);
    // the half state the cut left: the ref moved, the log did not
    expect(refNow()).not.toBe(before);
    await a.stop();
    a = await SourceTestEngine.start('host', root, caps, { source: { faults, tickMs: 3_600_000 } });
    await a.ok('net.configure', LOOPBACK_LAN);
    await a.provide(dev);
    await until(async () => !!(await a.request('source.status', { projectId }) as { ok: boolean }).ok, 20_000, 'the project reopened after the cut');
    const status = await a.ok('source.status', { projectId, root: repos.a });
    expect([status.journal, status.accepted!.commit, refNow()]).toEqual([false, before, before]);
    expect(a.logs.some((l) => /interrupted integration was undone/.test(l))).toBe(true);
    const done = await a.ok('source.integrate', { projectId, proposalId: pid, rev: 1, root: repos.a });
    expect([refNow(), await accepted(a)]).toEqual([done.commit, done.commit]);
  });
});

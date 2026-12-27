import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, tmpDir, waitFor, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RuntimeCustody, type ProcessInspector } from '../agents/managed/custody.js';
import { KEPT_BY_RUNTIME, KEPT_FULL, KEPT_IN_ALL, KEPT_PER_CONVERSATION, KeptProcesses, type KeptJobs } from '../agents/managed/kept-processes.js';
import { RuntimeJobs, runtimeJobs, type JobSnapshot } from '../agents/managed/runtime-job.js';
import { ownedProcess } from '../agents/managed/owned-process.js';
import { TurnCommands, type CommandJobs } from '../agents/managed/local-command.js';
import { ClaudeManagedAdapter, keptRoomProblem } from '../agents/managed/claude.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import { BACKGROUND_SHELLS } from '../../shared/access.js';
import { RUNTIME_KEYS } from '../../shared/runtimes.js';
import { emptyManaged, type KeptProcess, type OwnedProcessIdentity, type RuntimeTree } from '../../shared/unified.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';

/**
 * Kept processes (the owner, 2026-11-20). Asked "when a Claude turn ends normally and leaves a background shell running,
 * should the app keep it as a named, stoppable process and free the folder, or end it with the turn?", he answered "Keep it,
 * free folder". The first part needs no process; the second runs real ones (Windows only): a stand-in runtime (a node script)
 * per turn under ownedProcess and the real job broker, which on its first line starts one detached child that sleeps (as a
 * background shell or a dev server does) and holds none of its pipes.
 * Caps: at most four node processes alive at once in a test (two runtimes and two children), and for the Git Bash-like shell
 * one PowerShell wrapper beside its child; tests run one at a time; every child ends by itself within 40 s, every wrapper
 * within 60 s of its child and every runtime within 60 s; afterEach ends each one this file started by its exact identity,
 * and the kept jobs of each service it made. Nothing here starts a real agent.
 */

const now = () => new Date().toISOString();
/** A creation time for a stand-in process (18 digits, exact: no number arithmetic beyond 2^53). */
const ct = (pid: number) => `13370000000${String(pid).padStart(7, '0')}`;
const survivor = (pid: number, extra: Partial<NonNullable<NonNullable<RuntimeTree['atExit']>['survivors']>[number]> = {}) => ({ pid, createdAt: ct(pid), executable: `C:\\synthetic\\p${pid}.exe`, role: 'other' as const, appContainer: false, parentAlive: false, reason: 'still running in the job of this generation when its runtime exited', ...extra });
const atExit = (...pids: number[]): NonNullable<RuntimeTree['atExit']> => ({ live: pids.length, at: now(), survivors: pids.map((p) => survivor(p)) });

/** A stand-in broker for the store: each key's members as a test sets them; endJob empties a key unless it is refused. */
function fakeJobs() {
  const members = new Map<string, number[]>(), attached = new Set<string>(), refused = new Set<string>(), detached: string[] = [], ended: string[] = [];
  const jobs: KeptJobs = {
    isAttached: (key) => attached.has(key),
    members: async (key): Promise<JobSnapshot> => attached.has(key) ? { attached: true, members: (members.get(key) ?? []).map((pid) => ({ pid, createdAt: ct(pid), executable: `C:\\synthetic\\p${pid}.exe`, role: 'other' as const, state: 'running' as const })) } : { attached: false, members: [] },
    endJob: async (key) => { if (!attached.has(key)) return { result: 'detached' as const }; if (refused.has(key)) return { result: 'refused' as const }; ended.push(key); members.set(key, []); return { result: 'ended' as const, remaining: 0 }; },
    detach: (key) => { attached.delete(key); detached.push(key); },
  };
  const hold = (key: string, ...pids: number[]) => { attached.add(key); members.set(key, pids); };
  return { jobs, hold, members, attached, refused, detached, ended };
}
const store = (dir = tmpDir('aos-kept-'), jobs = fakeJobs(), inspect: ProcessInspector = async () => ({ state: 'gone' }), boot = 'boot-1') => ({ dir, f: jobs, kept: new KeptProcesses(dir, boot, jobs.jobs, inspect) });
const keepOne = (kept: KeptProcesses, sessionId: string, key: string, pids: number[], cwd = 'C:\\work\\site', commands = ['npm run dev']) =>
  kept.keep({ sessionId, actionId: randomUUID(), generation: randomUUID(), provider: 'claude', agent: 'Orion', cwd, keys: [key], atExit: [atExit(...pids)], commands });

describe('the kept processes ledger', () => {
  it('keeps what a turn left with its command, agent, folder and each process by exact identity, and holds no folder', () => {
    const { kept, dir } = store();
    const r = keepOne(kept, 's1', 'g1', [11, 12]);
    expect(r).toMatchObject({ sessionId: 's1', agent: 'Orion', cwd: 'C:\\work\\site', commands: ['npm run dev'], keys: ['g1'], live: 2, state: 'kept' });
    expect(r.processes).toEqual([{ pid: 11, createdAt: '133700000000000011', executable: 'C:\\synthetic\\p11.exe' }, { pid: 12, createdAt: '133700000000000012', executable: 'C:\\synthetic\\p12.exe' }]);
    expect(kept.holds()).toEqual([]);
    // durable, beside custody.json, and read back by the next start
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'kept-processes.json'), 'utf8')).records).toHaveLength(1);
    expect(new KeptProcesses(dir, 'boot-2', fakeJobs().jobs, async () => ({ state: 'gone' })).list()).toHaveLength(1);
  });

  it('refuses one that cannot all be named by exact identity', () => {
    const { kept } = store();
    expect(() => kept.keep({ sessionId: 's', actionId: 'a', generation: 'g', provider: 'codex', agent: 'K', cwd: 'C:\\w', keys: ['k'], atExit: [{ live: 2, at: now(), survivors: [survivor(1)] }], commands: [] })).toThrow(/cannot all be named/);
    expect(() => kept.keep({ sessionId: 's', actionId: 'a', generation: 'g', provider: 'codex', agent: 'K', cwd: 'C:\\w', keys: ['k'], atExit: [{ live: 1, at: now(), survivors: [survivor(1, { executable: undefined })] }], commands: [] })).toThrow(/cannot all be named/);
    expect(kept.list()).toEqual([]);
  });

  it(`its limit: ${KEPT_PER_CONVERSATION} per conversation and ${KEPT_IN_ALL} in all; the next is refused with a plain sentence and nothing older is ended`, () => {
    const { kept, f } = store();
    for (let i = 0; i < KEPT_PER_CONVERSATION; i++) keepOne(kept, 'busy', `b${i}`, [100 + i]);
    expect(kept.room('busy')).toEqual({ conversation: 0, all: KEPT_IN_ALL - KEPT_PER_CONVERSATION });
    expect(() => keepOne(kept, 'busy', 'b9', [199])).toThrow(KEPT_FULL(true));
    for (let i = 0; kept.list().length < KEPT_IN_ALL; i++) keepOne(kept, `other-${Math.floor(i / KEPT_PER_CONVERSATION)}`, `o${i}`, [300 + i]);
    expect(kept.room('fresh')).toEqual({ conversation: KEPT_PER_CONVERSATION, all: 0 });
    expect(() => keepOne(kept, 'fresh', 'f1', [499])).toThrow(KEPT_FULL(false));
    expect(kept.list()).toHaveLength(KEPT_IN_ALL);
    expect(f.ended).toEqual([]);
    expect(KEPT_FULL(true)).toMatch(/^Not started: this conversation already keeps 4 processes it left running .* Nothing older was stopped to make room\.$/);
    // the sentence on the card and the Shell commands row says the same numbers
    expect(BACKGROUND_SHELLS).toContain(`Up to ${KEPT_PER_CONVERSATION} are kept per conversation and ${KEPT_IN_ALL} in all`);
  });

  it('Stop ends the whole job, lets it go and says so; one whose job end is refused stays listed and says plainly that it could not', async () => {
    const { kept, f } = store();
    f.hold('g1', 11); const r = keepOne(kept, 's1', 'g1', [11]);
    const out = await kept.stop(r.id);
    expect(out).toMatchObject({ ended: true, text: expect.stringMatching(/^Ended `npm run dev` \(you stopped it\): its whole Windows job, 1 process when last looked at\.$/) });
    expect(f.ended).toEqual(['g1']); expect(f.detached).toEqual(['g1']); expect(kept.list()).toEqual([]);
    f.hold('g2', 21); f.refused.add('g2'); const r2 = keepOne(kept, 's1', 'g2', [21], 'C:\\w2', []);
    const no = await kept.stop(r2.id);
    expect(no.ended).toBe(false);
    expect(no.text).toMatch(/^p21\.exe was not confirmed ended \(refused; 1 still running\)\. It is still listed and still held in its job; Stop again, or quit Lattice Aspect, which ends it\.$/);
    expect(kept.list()[0]).toMatchObject({ id: r2.id, state: 'kept', note: no.text });
    // a Stop of one already gone says so
    expect(await kept.stop(randomUUID())).toMatchObject({ ended: true, text: /already ended/ });
  });

  it('the slow look drops one whose job has emptied, refreshes a live one, and settles one whose job is no longer held by exact identity', async () => {
    const inspected: string[] = [];
    const { kept, f } = store(undefined, undefined, async (pid, _id, end) => { inspected.push(`${pid}:${end ? 'end' : 'look'}`); return { state: end ? 'gone' : 'same' }; });
    f.hold('a', 1); f.hold('b', 2); f.hold('c', 3);
    keepOne(kept, 's', 'a', [1]); const b = keepOne(kept, 's', 'b', [2]); keepOne(kept, 't', 'c', [3]);
    f.members.set('a', []); f.members.set('b', [2, 4]); f.attached.delete('c');
    await kept.look(true);
    expect(kept.list().map((r) => r.keys[0])).toEqual(['b']);
    expect(kept.list()[0]).toMatchObject({ id: b.id, live: 2, processes: [{ pid: 2 }, { pid: 4 }] });
    expect(inspected).toEqual(['3:look', '3:end']);
    expect(kept.view().recent.map((r) => r.text)).toEqual([expect.stringMatching(/^Ended `npm run dev` \(its job was no longer held by Lattice Aspect\) by the exact identity of its process/), '`npm run dev` ended by itself.']);
  });

  it('archive (stopForSession) ends its conversation\'s only; Quit (endAll) ends every one', async () => {
    const { kept, f } = store();
    f.hold('x', 1); f.hold('y', 2); f.hold('z', 3);
    keepOne(kept, 'one', 'x', [1]); keepOne(kept, 'two', 'y', [2]); keepOne(kept, 'two', 'z', [3]);
    await kept.stopForSession('one', 'its conversation was archived');
    expect(kept.list().map((r) => r.sessionId)).toEqual(['two', 'two']);
    expect(kept.view().recent[0]!.text).toMatch(/\(its conversation was archived\)/);
    await kept.endAll('Lattice Aspect quit');
    expect(kept.list()).toEqual([]);
    expect(f.ended.sort()).toEqual(['x', 'y', 'z']);
  });
});

describe('after a restart: each record of an earlier start settled by the exact identity of its processes', () => {
  const earlier = (dir: string, processes: OwnedProcessIdentity[], cwd = 'C:\\work\\site') => {
    const record: KeptProcess = { version: 1, id: randomUUID(), sessionId: 's1', actionId: 'a1', generation: 'g1', provider: 'claude', agent: 'Orion', cwd, commands: ['ping -n 300 127.0.0.1'], keys: ['g1'], processes, live: processes.length, startedAt: now(), keptAt: now(), checkedAt: now(), boot: 'boot-before', state: 'kept' };
    fs.writeFileSync(path.join(dir, 'kept-processes.json'), JSON.stringify({ version: 1, records: [record] }));
    return record;
  };
  const p = { pid: 4242, createdAt: '133700000000004242', executable: 'C:\\Windows\\System32\\PING.EXE' };
  it('gone: the record is dropped', async () => {
    const dir = tmpDir('aos-kept-boot-'); earlier(dir, [p]);
    const { kept } = store(dir, undefined, async () => ({ state: 'gone' }), 'boot-now');
    await kept.reconcileAtBoot();
    expect(kept.list()).toEqual([]);
    expect(kept.view().recent[0]!.text).toBe('`ping -n 300 127.0.0.1` had already ended (Lattice Aspect started again).');
  });
  it('still that process: ended by that identity and reported, never by its number alone', async () => {
    const dir = tmpDir('aos-kept-boot-'); earlier(dir, [p]); const asked: Array<[number, OwnedProcessIdentity | undefined, boolean | undefined]> = [];
    const { kept } = store(dir, undefined, async (pid, id, end) => { asked.push([pid, id, end]); return { state: end ? 'gone' : 'same' }; }, 'boot-now');
    await kept.reconcileAtBoot();
    expect(asked).toEqual([[p.pid, p, false], [p.pid, p, true]]);
    expect(kept.list()).toEqual([]);
    expect(kept.view().recent[0]!.text).toMatch(/^Ended `ping -n 300 127\.0\.0\.1` \(Lattice Aspect started again\) by the exact identity of its process: its job was no longer held/);
  });
  it('not provable: it turns unproven and holds its folder, as an unidentified leftover does, until the owner confirms', async () => {
    const dir = tmpDir('aos-kept-boot-'); earlier(dir, [p], 'C:\\work\\site');
    const { kept } = store(dir, undefined, async () => ({ state: 'inaccessible' }), 'boot-now');
    await kept.reconcileAtBoot();
    const [r] = kept.list();
    expect(r).toMatchObject({ state: 'unproven', note: expect.stringMatching(/1 of its processes could not be proven ended \(Lattice Aspect started again\), so its folder C:\\work\\site stays locked/) });
    expect(kept.holds()).toEqual([{ sessionId: 's1', actionId: 'a1', cwd: 'C:\\work\\site' }]);
    const custody = new RuntimeCustody(dir, emptyManaged());
    custody.keptHolds = () => kept.holds();
    expect(() => custody.assertWriter('C:\\work\\site\\sub')).toThrow(/A process kept from s1\/a1 couldn't be confirmed stopped, so C:\\work\\site stays locked\. Check it and confirm it in Unfinished programs/);
    expect(() => custody.assertWriter('C:\\elsewhere')).not.toThrow();
    expect(() => custody.assertWriter('C:\\work\\site', undefined, [], 'read')).not.toThrow();
    expect(() => kept.attest(r!.id, 'short')).toThrow(/at least 10/);
    kept.attest(r!.id, 'Checked Task Manager: no PING.EXE left.');
    expect(kept.holds()).toEqual([]);
    expect(() => custody.assertWriter('C:\\work\\site')).not.toThrow();
  });
  it('a ledger that cannot be read holds every writer until the owner sets it aside (renamed, never deleted)', () => {
    const dir = tmpDir('aos-kept-bad-'); fs.writeFileSync(path.join(dir, 'kept-processes.json'), '{"version": 9, "records": []}');
    const { kept } = store(dir);
    expect(kept.unavailable).toMatch(/Kept processes cannot be read safely/);
    expect(kept.holds()).toEqual([{ sessionId: '', actionId: '', cwd: '', every: true }]);
    expect(kept.room('s')).toEqual({ conversation: 0, all: 0 });
    const custody = new RuntimeCustody(dir, emptyManaged()); custody.keptHolds = () => kept.holds();
    expect(() => custody.assertWriter('C:\\anywhere')).toThrow(/can't be read, so no agent that edits files starts until you look at it in Unfinished programs and set it aside/);
    const { file } = kept.setAside('Looked in Task Manager; nothing an agent left.');
    expect(fs.existsSync(file)).toBe(true); expect(fs.existsSync(path.join(dir, 'kept-processes.json'))).toBe(false);
    expect(() => custody.assertWriter('C:\\anywhere')).not.toThrow();
  });
});

describe('custody: a kept leftover frees the folder; an unidentified one still holds it', () => {
  const custodyWith = () => {
    const dir = tmpDir('aos-kept-custody-'), state = emptyManaged();
    const session = { id: 's1', provider: 'claude', cwd: 'C:\\work\\site', config: { policy: 'workspace' }, binding: {} } as never;
    (state.sessions as unknown[]).push({ ...(session as object), key: 'claude:s1', version: 1, kind: 'managed', title: 'Orion', createdBy: 'user', execution: 'idle', connection: 'disconnected', outcome: 'unreviewed', binding: { execution: 'idle' } });
    const custody = new RuntimeCustody(dir, state);
    const r = custody.reserve(session, 'act1', 'gen1');
    custody.identified('s1', 'act1', { pid: 10, createdAt: '1', executable: 'C:\\claude.exe' });
    custody.submitted('s1', 'act1'); custody.outcome('s1', 'act1', { state: 'finished' });
    return { custody, r };
  };
  const tree: RuntimeTree = { job: 'attached', atExit: atExit(77) };
  it('an unclean exit after a finished turn whose leftover is kept is released, its kept process named, and the next writer enters', () => {
    const { custody } = custodyWith();
    custody.exited('s1', 'act1', false, 'forced', tree, true, undefined, { name: '`ping -n 300 127.0.0.1`', live: 1 });
    expect(custody.get('s1')).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', cleanupCause: 'forced' });
    expect(custody.get('s1')!.detail).toMatch(/^The AI tool closed \(forced\) after its finished reply was saved\. 1 program it started \(`ping -n 300 127\.0\.0\.1`\) was still running when the reply ended, and keeps running\. You can stop it in Unfinished programs\. It doesn’t hold up the folder\.$/);
    expect(() => custody.assertWriter('C:\\work\\site')).not.toThrow();
  });
  it('the same exit with the leftover not kept (no job held, a name missing, the limit) stays unresolved and holds the folder, as before', () => {
    const { custody } = custodyWith();
    custody.exited('s1', 'act1', false, 'forced', tree, true);
    expect(custody.get('s1')).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
    expect(() => custody.assertWriter('C:\\work\\site')).toThrow(/may still be working in C:\\work\\site/);
  });
  it('a turn whose result is unknown is never released by a kept leftover', () => {
    const { custody } = custodyWith();
    custody.outcome('s1', 'act1', { state: 'unknown' });
    custody.exited('s1', 'act1', false, 'forced', tree, false, undefined, { name: 'x', live: 1 });
    expect(custody.get('s1')).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
  });
});

describe('the job broker holds a normal end\'s job for the service to keep or let go', () => {
  it('holdAfterExit, heldFor, claimHeld and releaseHeld (no broker: the registry only)', () => {
    const jobs = new RuntimeJobs('linux'), detached: string[] = [], released: string[] = [];
    (jobs as unknown as { attached: Set<string> }).attached.add('gen-a'); (jobs as unknown as { attached: Set<string> }).attached.add('gen-a:1'); (jobs as unknown as { attached: Set<string> }).attached.add('strata-command:x:1');
    const real = jobs.detach.bind(jobs); jobs.detach = (key) => { detached.push(key); real(key); };
    jobs.holdAfterExit('gen-a', 'gen-a', { atExit: atExit(1) });
    jobs.holdAfterExit('gen-a:1', 'gen-a', { atExit: atExit(2) });
    jobs.holdAfterExit('strata-command:x:1', 'gen-b', { atExit: atExit(3), command: 'npm run dev', release: () => { released.push('strata-command:x:1'); } });
    // one that is not attached is let go at once, its own way
    jobs.holdAfterExit('not-attached', 'gen-c', { atExit: atExit(4), release: () => { released.push('not-attached'); } });
    expect(jobs.heldFor('gen-a').map((h) => h.key)).toEqual(['gen-a', 'gen-a:1']);
    expect(jobs.heldFor('gen-b')).toEqual([{ key: 'strata-command:x:1', atExit: expect.any(Object), command: 'npm run dev' }]);
    expect(jobs.claimHeld('gen-a')).toEqual(['gen-a', 'gen-a:1']);
    expect(jobs.heldFor('gen-a')).toEqual([]); expect(jobs.isAttached('gen-a')).toBe(true); expect(detached).toEqual([]);
    jobs.releaseHeld('gen-b');
    expect(jobs.heldFor('gen-b')).toEqual([]);
    return new Promise<void>((resolve) => setTimeout(() => { expect(released).toEqual(['not-attached', 'strata-command:x:1']); resolve(); }, 10));
  });
});

describe('a Strata turn\'s command jobs at its end', () => {
  const jobsFor = (live: Record<string, number>) => {
    const calls: string[] = [], held: Array<{ key: string; generation: string; command?: string }> = [];
    const jobs: CommandJobs = {
      ownCommand: async () => undefined, limitHit: async () => false,
      endJob: async (key) => { calls.push(`end ${key}`); return { result: 'ended' }; },
      detach: (key) => { calls.push(`detach ${key}`); },
      members: async (key) => ({ attached: true, members: Array.from({ length: live[key] ?? 0 }, (_, i) => ({ pid: 900 + i, createdAt: String(900 + i), executable: 'C:\\node\\node.exe', role: 'other' as const, state: 'running' as const })) }),
      holdAfterExit: (key, generation, info) => { held.push({ key, generation, command: info.command }); },
    };
    return { jobs, calls, held };
  };
  const turn = (jobs: CommandJobs, entries: Array<[string, string, boolean]>) => {
    const t = new TurnCommands({ cwd: 'C:\\w', env: {}, jobs, platform: 'win32' });
    for (const [key, command, finished] of entries) { (t as unknown as { keys: Set<string> }).keys.add(key); (t as unknown as { commands: Map<string, unknown> }).commands.set(key, { command, finished }); }
    return t;
  };
  it('a normal end holds the job of a finished command still running something, named by its command; ends the rest', async () => {
    const { jobs, calls, held } = jobsFor({ server: 2, empty: 0, running: 1 });
    await turn(jobs, [['server', 'npm run dev', true], ['empty', 'echo hi', true], ['running', 'sleep 9', false]]).closeAll({ generation: 'gen-s' });
    expect(held).toEqual([{ key: 'server', generation: 'gen-s', command: 'npm run dev' }]);
    expect(calls).toEqual(['end empty', 'end running', 'detach empty', 'detach running']);
  });
  it('a turn that did not end normally ends every job, as before', async () => {
    const { jobs, calls, held } = jobsFor({ server: 2 });
    await turn(jobs, [['server', 'npm run dev', true]]).closeAll();
    expect(held).toEqual([]); expect(calls).toEqual(['end server', 'detach server']);
  });
});

describe('Claude: the limit before a background shell starts', () => {
  const spec = (conversation: number, all: number) => ({ keptRoom: () => ({ conversation, all }) });
  it('refuses a turn\'s first background shell when the conversation or the app has no room; later ones share its job', () => {
    expect(keptRoomProblem(spec(0, 5), 'PowerShell', { command: 'npm run dev', run_in_background: true }, 0)).toBe(KEPT_FULL(true));
    expect(keptRoomProblem(spec(2, 0), 'Bash', { command: 'npm run dev', run_in_background: true }, 0)).toBe(KEPT_FULL(false));
    expect(keptRoomProblem(spec(0, 0), 'PowerShell', { command: 'npm run dev', run_in_background: true }, 1)).toBeUndefined();
    expect(keptRoomProblem(spec(0, 0), 'PowerShell', { command: 'npm test' }, 0)).toBeUndefined();
    expect(keptRoomProblem(spec(1, 1), 'PowerShell', { command: 'npm run dev', run_in_background: true }, 0)).toBeUndefined();
    expect(keptRoomProblem({}, 'PowerShell', { command: 'npm run dev', run_in_background: true }, 0)).toBeUndefined();
  });
});

// Every runtime, the same rule (the owner's standing rule): each of the eight is wired to keep what it leaves, and the table
// says how. A runtime handled differently (its own job not held through runtimeJobs, a Strata turn's end not told it ended
// normally) fails here.
describe('every runtime keeps what it leaves running at a normal end the same way', () => {
  const src = (file: string) => fs.readFileSync(path.join(__dirname, '..', 'agents', 'managed', file), 'utf8');
  it.skip('the file is named where the app lists what it keeps on disk, and the decision is recorded as the owner gave it', () => {
    const doc = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
    expect(doc('docs/UPGRADE-ROLLBACK.md')).toContain('| `orchestration/kept-processes.json` (');
    expect(doc('docs/DECISIONS.md').replace(/\r?\n/g, ' ')).toContain('*Robin*, 2026-11-20. Asked "when a Claude turn ends normally and leaves a background shell running, should the app keep it as a named, stoppable process and free the folder, or end it with the turn?", he answered "Keep it, free folder"');
  });
  it('names every runtime in the tested runtime inventory', () => {
    const { cursor: retired, ...active } = KEPT_BY_RUNTIME;
    expect(retired).toMatchObject({ leaves: 'Cursor (removed)', kept: 'Historical record' });
    expect(Object.keys(active).sort()).toEqual([...RUNTIME_KEYS].sort());
    for (const row of Object.values(active)) { expect(row.leaves.length).toBeGreaterThan(10); expect(row.kept).toMatch(/job/); }
  });
  it('each process runtime runs in its own job through runtimeJobs, which holds a normal end\'s job (owned-process.ts settleJob)', () => {
    expect(src('claude.ts')).toMatch(/ownedProcess\(child, undefined, custodyActionId, key && !sp\.shell && process\.platform === 'win32' \? \{ jobs: runtimeJobs, key, executable \}/);
    expect(src('claude.ts')).toMatch(/leftRunning: \(\) => \[\.\.\.background\.values\(\)\]/);
    for (const file of ['antigravity.ts']) expect(src(file), file).toMatch(/ownedProcess\(child, undefined, spec\.actionId, !sp\.shell \? \{ jobs: runtimeJobs, key: generation, executable: sp\.file \}/);
    expect(src('codex.ts')).toMatch(/new PinnedRpc\([^\n]*spec\.generation[^\n]*spec\.actionId[^\n]*\{ jobs: runtimeJobs, runtime: 'codex', codexStartup, stderrScrub: \(line\) => withoutSecrets\(line, suppliedSecrets\) \}\)/);
    expect(src('grok.ts')).toMatch(/new JsonRpcProcess\([^\n]*generation, spec\.actionId, \{ jobs: runtimeJobs, runtime: 'grok' \}/);
    expect(src('hermes.ts')).toMatch(/new JsonRpcProcess\([^\n]*generation, spec\.actionId, \{ jobs: runtimeJobs, runtime: 'hermes' \}/);
    expect(src('json-rpc.ts')).toMatch(/ownedProcess\(this\.child, undefined, custodyActionId, ownership && !sp\.shell \? \{\s*jobs: ownership\.jobs, key: generation, executable: sp\.file,/);
    expect(src('owned-process.ts')).toMatch(/if \(!forcedEnd && atExit\?\.live && settled === 'attached' && jobs\.holdAfterExit\) jobs\.holdAfterExit\(key, generationOf\(key\), \{ atExit \}\);/);
  });
  it('a Strata turn tells its command jobs when it ended normally', () => {
    expect(src('local.ts')).toMatch(/extras\.closeAll\(r\.state === 'finished' \? \{ generation \} : undefined\)/);
    expect(src('local-extras.ts')).toMatch(/closeAll: \(normal\) => \(turn \? turn\.closeAll\(normal\) : Promise\.resolve\(\)\)/);
    expect(src('local-mcp.ts')).toMatch(/closeAll: async \(normal\) => \{ await Promise\.allSettled\(\[base\.closeAll\(normal\), mcp\.closeAll\(\)\]\); \}/);
  });
  it('ownedProcess holds a normal end\'s job with members running, and lets a forced or empty one go (stand-in broker)', async () => {
    const run = async (opts: { forced?: boolean; live: number }) => {
      const calls: string[] = [];
      const child = spawn(process.execPath, ['-e', "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(4),20000).unref()"], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      const identity = { pid: child.pid!, createdAt: '1', executable: process.execPath };
      const jobs = {
        own: async () => identity, end: async () => 'gone' as const, isForced: () => !!opts.forced, endJob: async () => { calls.push('endJob'); return { result: 'ended' as const }; },
        members: async (): Promise<JobSnapshot> => ({ attached: true, members: Array.from({ length: opts.forced ? 0 : opts.live }, (_, i) => ({ pid: 50 + i, createdAt: String(50 + i), executable: 'C:\\x.exe', role: 'other' as const, state: 'running' as const })) }),
        detach: (key: string) => { calls.push(`detach ${key}`); }, holdAfterExit: (key: string, generation: string) => { calls.push(`hold ${key} ${generation}`); },
      };
      const owned = ownedProcess(child, 5000, undefined, { jobs, key: 'gen-z:1', executable: process.execPath });
      await owned.own(); await owned.close();
      return calls;
    };
    expect(await run({ live: 1 })).toEqual(['hold gen-z:1 gen-z']);
    expect(await run({ live: 0 })).toEqual(['detach gen-z:1']);
    expect(await run({ forced: true, live: 1 })).toEqual(['endJob', 'detach gen-z:1']);
  }, 30_000);
});

// ---- Real processes (Windows): Claude's own side, with the stand-in Claude (managed-runtime-fixture.ts, background-shell) ----
// The real Agent SDK transport drives a node script that asks the policy hook about one background PowerShell call, as
// Claude Code does, and, allowed, starts a detached child for it. Caps: two node processes (the stand-in and its child), the
// child ends by itself after 30 s, and the test ends it through its job (or by its identity) before it finishes.
describe.runIf(process.platform === 'win32')('Claude: a background shell left at a normal end (stand-in Claude)', () => {
  const claude = (keptRoom: RuntimeSpec['keptRoom']) => {
    const root = tmpDir('aos-kept-claude-'), script = runtimeFixture(root, 'claude', 'background-shell');
    const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CLAUDE_CONFIG_DIR: root }, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    const sink: RuntimeSink = { binding() {}, event() {}, resolved() {}, acknowledged() {}, request() {} };
    const generation = randomUUID();
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), generation, cwd: root, text: 'Start ping in the background', config: { model: 'fixture-model', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true }, ...(keptRoom ? { keptRoom } : {}) }, sink);
    const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { root, handle, generation, calls };
  };
  it('names it by the command it gave, and its job is held at the exit for the service to keep', async () => {
    const t = claude(() => ({ conversation: 4, all: 12 }));
    try {
      expect(await t.handle.done).toMatchObject({ state: 'finished' });
      const pid = Number(fs.readFileSync(path.join(t.root, 'bg-child.pid'), 'utf8'));
      const id = (await inspectWindowsProcess(pid)).identity; started.push({ pid, identity: id });
      expect(t.calls().find((c) => c.fixture === 'bg-probe')).toMatchObject({ denied: false });
      expect(t.handle.leftRunning?.()).toEqual(['ping -n 300 127.0.0.1']);
      await t.handle.close(); await t.handle.exited;
      expect(alive(pid)).toBe(true);
      const held = runtimeJobs.heldFor(t.generation);
      expect(held).toHaveLength(1);
      expect(held[0]!.atExit.survivors?.map((s) => s.pid)).toContain(pid);
      // ended through that job, as a kept process's Stop does
      for (const key of runtimeJobs.claimHeld(t.generation)) { expect((await runtimeJobs.endJob(key)).result).toBe('ended'); runtimeJobs.detach(key); }
      await waitFor(() => !alive(pid) || undefined, 5000);
    } finally { await t.handle.close().catch(() => undefined); runtimeJobs.releaseHeld(t.generation); }
  }, 90_000);
  it('past the limit, its policy hook refuses the background shell with the sentence the agent sees; nothing is left or held', async () => {
    const t = claude(() => ({ conversation: 0, all: 7 }));
    try {
      expect(await t.handle.done).toMatchObject({ state: 'finished' });
      expect(t.calls().find((c) => c.fixture === 'bg-probe')).toEqual({ fixture: 'bg-probe', denied: true, reason: KEPT_FULL(true) });
      expect(fs.existsSync(path.join(t.root, 'bg-child.pid'))).toBe(false);
      expect(t.handle.leftRunning?.()).toEqual([]);
      await t.handle.close(); await t.handle.exited;
      expect(runtimeJobs.heldFor(t.generation)).toEqual([]);
    } finally { await t.handle.close().catch(() => undefined); }
  }, 90_000);
});

// ---- Real processes (Windows): the service keeps what a turn left, frees the folder, and ends it when it should ----

const NODE = fs.realpathSync.native(process.execPath);
/** The stand-in runtime: on its first line `<mode> <ms>`: 'shell' starts one detached child that sleeps ms (at most 40 s) and
 * holds none of its pipes, prints its pid, and exits when its stdin ends; 'hold' does the same but does not exit when its stdin
 * ends (as Claude Code waits for a background shell), so it is ended the way the Agent SDK ends it; 'plain' starts none. */
const RUNTIME = "const rl=require('readline').createInterface({input:process.stdin});let hold=false;rl.once('line',l=>{const [m,ms]=l.split(' ');hold=m==='hold';if(m==='shell'||m==='hold'){const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},'+Math.min(Number(ms)||30000,40000)+')'],{stdio:'ignore',detached:true,windowsHide:true});c.unref();process.stdout.write('child '+c.pid+'\\n');}else process.stdout.write('none\\n');});rl.on('close',()=>{if(!hold)process.exit(0);});setInterval(()=>{},1000);setTimeout(()=>process.exit(3),60000);";

/** A Git Bash-like shell (the kept-shells proof, real turns of 2026-11-20: Git Bash starts every native program with
 * CREATE_BREAKAWAY_FROM_JOB while its job allows breakaway, so a Claude Bash background shell's ping ran in no job): a
 * PowerShell wrapper, a member of the turn's job, starts its program (node sleeping AOS_TEST_PROGRAM_MS) with that flag,
 * prints "child <pid>" (a negative number is the Windows error when breakaway was refused) and waits for it, as bash waits. */
const BREAKAWAY_PS = Buffer.from(String.raw`$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class AOSBreakawayStandIn {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string a, b, c; public int x, y, w, h, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static IntPtr started;
  public static int Start(string cmd) { var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi; if (!CreateProcess(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, null, ref si, out pi)) return -Marshal.GetLastWin32Error(); CloseHandle(pi.ht); started = pi.hp; return pi.pid; }
  public static void Wait() { WaitForSingleObject(started, 60000); }
}
'@
$p = [AOSBreakawayStandIn]::Start('"' + $env:AOS_TEST_NODE + '" -e "setTimeout(()=>{},' + $env:AOS_TEST_PROGRAM_MS + ')"')
[Console]::Out.WriteLine("child $p"); [Console]::Out.Flush()
if ($p -gt 0) { [AOSBreakawayStandIn]::Wait() }
`, 'utf16le').toString('base64');
/** The shell's own process: it starts the wrapper above and prints "child <program> wrapper <wrapper pid>"; it exits with the
 * wrapper, at most 70 s. */
const BREAKAWAY_SHELL = "const w=require('child_process').spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',process.env.AOS_TEST_BREAKAWAY_PS],{stdio:['ignore','pipe','ignore'],windowsHide:true,env:{...process.env,AOS_TEST_NODE:process.execPath}});let o='',told=false;w.stdout.setEncoding('utf8');w.stdout.on('data',d=>{o+=d;const m=/child (-?\\d+)/.exec(o);if(m&&!told){told=true;process.stdout.write('child '+m[1]+' wrapper '+w.pid+'\\n');}});w.on('exit',()=>process.exit(0));setTimeout(()=>process.exit(5),70000);";
/** The stand-in runtime for a Git Bash-like background shell: on its first line `breakaway <ms>` it starts the shell above
 * (detached, as RUNTIME's child is, so Node's own kill-on-close job does not end it with this runtime, as Claude Code's
 * shells outlive it; PowerShell itself cannot start detached), relays its line, and like 'hold' does not exit when its stdin
 * ends. */
const BREAKAWAY_RUNTIME = "const rl=require('readline').createInterface({input:process.stdin});rl.once('line',l=>{const ms=Math.min(Number(l.split(' ')[1])||30000,40000);const s=require('child_process').spawn(process.execPath,['-e',process.env.AOS_TEST_BREAKAWAY_SHELL],{stdio:['ignore','pipe','ignore'],detached:true,windowsHide:true,env:{...process.env,AOS_TEST_PROGRAM_MS:String(ms)}});s.unref();let o='',told=false;s.stdout.setEncoding('utf8');s.stdout.on('data',d=>{o+=d;if(!told&&o.includes('\\n')){told=true;process.stdout.write(o.split('\\n')[0]+'\\n');}});});setInterval(()=>{},1000);setTimeout(()=>process.exit(3),60000);";

const started: Array<{ pid: number; identity?: OwnedProcessIdentity }> = [];
const services: ManagedSessions[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(async () => {
  for (const m of services.splice(0)) { await m.kept.endAll('test cleanup').catch(() => undefined); for (const t of ['idleTimers', 'watchdogs', 'cleanupRetries'] as const) for (const timer of (m as any)[t].values()) clearTimeout(timer); clearInterval((m as any).keptLook); clearTimeout((m as any).flushTimer); }
  for (const s of started.splice(0)) if (s.identity && alive(s.pid)) await inspectWindowsProcess(s.pid, s.identity, true).catch(() => undefined);
}, 60_000);

class ShellRuntime implements RuntimeAdapter {
  id = 'kept-shell'; mode: 'shell' | 'hold' | 'plain' | 'breakaway' = 'shell'; ms = 30_000; block = false;
  turns: Array<{ spec: RuntimeSpec; child: ChildProcess; grandchild?: number; wrapper?: number; finish: (r: Awaited<RuntimeHandle['done']>) => void }> = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const child = this.mode === 'breakaway'
      ? spawn(NODE, ['-e', BREAKAWAY_RUNTIME], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AOS_TEST_BREAKAWAY_PS: BREAKAWAY_PS, AOS_TEST_BREAKAWAY_SHELL: BREAKAWAY_SHELL } })
      : spawn(NODE, ['-e', RUNTIME], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    started.push({ pid: child.pid! });
    const owned = ownedProcess(child, 8000, spec.actionId, { jobs: runtimeJobs, key: spec.generation!, executable: NODE });
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = (v) => { if (!settled) { settled = true; r(v); } }; });
    let out = ''; child.stdout!.setEncoding('utf8'); child.stdout!.on('data', (d) => { out += d; }); child.stderr!.resume();
    const turn: ShellRuntime['turns'][number] = { spec, child, finish }, mode = this.mode, ms = this.ms, block = this.block;
    this.turns.push(turn);
    void (async () => {
      await owned.own(); await owned.identify(sink.process);
      const id = await inspectWindowsProcess(child.pid!); started.find((s) => s.pid === child.pid)!.identity = id.identity;
      if (!(await submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); }))) return;
      child.stdin!.write(`${mode} ${ms}\n`);
      await waitFor(() => out.includes('\n'), 20_000);
      const m = /child (-?\d+)/.exec(out), w = /wrapper (\d+)/.exec(out);
      if (w) { turn.wrapper = Number(w[1]); const g = await inspectWindowsProcess(turn.wrapper); started.push({ pid: turn.wrapper, identity: g.identity }); }
      if (m && Number(m[1]) <= 0) throw new Error(`The stand-in shell could not start its program outside the job (Windows error ${-Number(m[1])}).`);
      if (m) { turn.grandchild = Number(m[1]); const g = await inspectWindowsProcess(turn.grandchild); started.push({ pid: turn.grandchild, identity: g.identity }); }
      if (!block) finish({ state: 'finished' });
    })().catch((e) => finish({ state: 'failed', error: (e as Error).message }));
    return {
      generation: spec.generation!, done, exited: owned.exited, cleanupCause: () => owned.cleanupCause(), tree: () => owned.tree(),
      endOwned: () => owned.end(), endMember: (member, helperOnly) => owned.endMember(member, helperOnly),
      leftRunning: () => (turn.grandchild ? [`ping -n 300 127.0.0.1 #${spec.actionId.slice(0, 4)}`] : []),
      // as the Agent SDK closes Claude Code: its input ends, and a runtime still there a moment later is killed
      close: async () => { child.stdin!.end(); const kill = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1500); try { await owned.close(); } finally { clearTimeout(kill); } },
      interrupt: async () => { finish({ state: 'interrupted' }); return 'stand-in interrupted'; },
    };
  }
}
function app() {
  const h = testApp(), runtime = new ShellRuntime(); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'fixture-project', name: 'Fixture', rootPath: cwd, archived: false } as any);
  const make = (inspectProcess?: ProcessInspector) => { const m = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, ...(inspectProcess ? { inspectProcess } : {}) } as any); services.push(m); h.ctx.agents.managed = m; return m; };
  const managed = make();
  const agent = (m = managed) => m.create({ provider: 'codex', projectId: 'fixture-project', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
  return { ...h, runtime, managed, cwd, agent, make };
}
const send = (m: ManagedSessions, id: string, text = 'fixture') => m.send(id, { idempotencyKey: randomUUID(), text });
/** A send the service refuses before any runtime starts: refused at once, or recorded and then held or failed with why. */
async function refusedWith(m: ManagedSessions, id: string): Promise<string> {
  try {
    const a = await send(m, id);
    return await waitFor(() => { const x = m.snapshot(id).actions.find((y) => y.id === a.id); return x && ['held', 'failed', 'cancelled'].includes(x.delivery) ? x.error ?? x.delivery : undefined; }, 15_000);
  } catch (error) { return (error as Error).message; }
}
const settledTurn = (m: ManagedSessions, id: string, actionId: string) => waitFor(() => { const r = m.custody.get(id); return r?.actionId === actionId && ['released', 'attested', 'cleanup-pending'].includes(r.state) && !!r.cleanupCause ? r : undefined; }, 30_000);

describe.runIf(process.platform === 'win32')('the service keeps what a turn left running (real processes)', () => {
  it('a normal end, Claude-like (its runtime waits for the shell and is closed by force): kept, named, the folder free for this agent and another', async () => {
    const f = app(), s = f.agent(); f.runtime.mode = 'hold';
    const a = await send(f.managed, s.id);
    const record = await settledTurn(f.managed, s.id, a.id);
    const grandchild = f.runtime.turns[0]!.grandchild!;
    expect(record).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', cleanupCause: 'forced' });
    expect(record.detail).toMatch(/after its finished reply was saved\. 1 program it started \(`ping -n 300 127\.0\.0\.1 #.{4}`\) was still running when the reply ended, and keeps running/);
    expect(alive(grandchild)).toBe(true);
    const [k] = f.managed.kept.forSession(s.id);
    expect(k).toMatchObject({ sessionId: s.id, actionId: a.id, provider: 'codex', agent: s.title, cwd: f.cwd, commands: [expect.stringMatching(/^ping -n 300 127\.0\.0\.1/)], live: 1, state: 'kept', processes: [{ pid: grandchild }] });
    expect(f.managed.snapshot(s.id).kept?.map((x) => x.id)).toEqual([k!.id]);
    // the folder is free: the same agent's next turn and another agent's in the same folder start at once, nothing confirmed
    f.runtime.mode = 'plain';
    const b = await send(f.managed, s.id, 'next');
    expect((await settledTurn(f.managed, s.id, b.id)).state).toBe('released');
    const other = f.agent();
    const c = await send(f.managed, other.id, 'another agent');
    expect((await settledTurn(f.managed, other.id, c.id)).state).toBe('released');
    expect(alive(grandchild)).toBe(true);
    // Stop on it ends its tree and says so
    const out = await f.managed.stopKept(k!.id);
    expect(out).toMatchObject({ ended: true, text: expect.stringMatching(/^Ended `ping -n 300 127\.0\.0\.1 #.{4}` \(you stopped it\): its whole Windows job/) });
    await waitFor(() => !alive(grandchild) || undefined, 5000);
    expect(f.managed.kept.list()).toEqual([]);
  }, 120_000);

  // The kept-shells proof (real turns of 2026-11-20, docs/research/kept-shells-proof-2026-11-20.md, check G): Claude ran its
  // background ping through Bash; Git Bash started PING.EXE with CREATE_BREAKAWAY_FROM_JOB, so the kept record named three
  // bash.exe and not ping, and archiving the conversation ended the bash.exe, said the command had ended, and left ping running.
  it('a Git Bash-like shell whose program broke away from the job: brought back into it, named, kept, and ended by Stop', async () => {
    const f = app(), s = f.agent(); f.runtime.mode = 'breakaway';
    const a = await send(f.managed, s.id);
    const record = await settledTurn(f.managed, s.id, a.id);
    const t = f.runtime.turns[0]!, program = t.grandchild!, wrapper = t.wrapper!;
    expect(program).toBeGreaterThan(0);
    expect(record).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', cleanupCause: 'forced' });
    const [k] = f.managed.kept.forSession(s.id);
    expect(k!.processes.map((p) => p.pid)).toEqual(expect.arrayContaining([wrapper, program]));
    expect(k!.live).toBe(k!.processes.length);
    expect(alive(program)).toBe(true);
    const out = await f.managed.stopKept(k!.id);
    expect(out).toMatchObject({ ended: true, text: expect.stringMatching(/^Ended `ping -n 300 127\.0\.0\.1 #.{4}` \(you stopped it\): its whole Windows job/) });
    await waitFor(() => (!alive(program) && !alive(wrapper)) || undefined, 5000);
    expect(f.managed.kept.list()).toEqual([]);
  }, 120_000);

  it('a turn\'s Stop ends what its Git Bash-like shell started outside the job, too', async () => {
    const f = app(), s = f.agent(); f.runtime.mode = 'breakaway'; f.runtime.block = true;
    const a = await send(f.managed, s.id);
    const program = await waitFor(() => f.runtime.turns[0]?.grandchild, 30_000);
    expect(program).toBeGreaterThan(0);
    await f.managed.interrupt(s.id);
    await settledTurn(f.managed, s.id, a.id);
    await waitFor(() => !alive(program) || undefined, 10_000);
    expect(f.managed.kept.list()).toEqual([]);
  }, 120_000);

  it('a normal end whose runtime exits by itself (the dev-server case): kept too; a later turn\'s Stop ends that turn only', async () => {
    const f = app(), s = f.agent();
    const a = await send(f.managed, s.id);
    expect((await settledTurn(f.managed, s.id, a.id))).toMatchObject({ state: 'released', cleanupCause: 'cooperative' });
    const kept = f.runtime.turns[0]!.grandchild!;
    expect(f.managed.kept.forSession(s.id)).toHaveLength(1);
    // a later turn that starts its own child and is stopped: its own job ends, the kept one from the earlier turn stays
    f.runtime.block = true;
    const b = await send(f.managed, s.id, 'later');
    const later = await waitFor(() => f.runtime.turns[1]?.grandchild, 15_000);
    await f.managed.interrupt(s.id);
    await settledTurn(f.managed, s.id, b.id);
    await waitFor(() => !alive(later) || undefined, 10_000);
    expect(alive(kept)).toBe(true);
    expect(f.managed.kept.forSession(s.id)).toHaveLength(1);
    // archiving the conversation ends it
    f.managed.archive(s.id);
    await waitFor(() => !alive(kept) || undefined, 15_000);
    await waitFor(() => !f.managed.kept.list().length || undefined, 5000);
  }, 120_000);

  it('Quit ends what was kept', async () => {
    const f = app(), s = f.agent();
    const a = await send(f.managed, s.id);
    await settledTurn(f.managed, s.id, a.id);
    const kept = f.runtime.turns[0]!.grandchild!;
    expect(f.managed.kept.list()).toHaveLength(1);
    await f.managed.shutdown();
    expect(alive(kept)).toBe(false);
    expect(f.managed.kept.list()).toEqual([]);
  }, 90_000);

  it('a kept shell that ends between turns: its record is dropped at the next look and the next turn runs as any other', async () => {
    const f = app(), s = f.agent(); f.runtime.ms = 8000;
    const a = await send(f.managed, s.id);
    await settledTurn(f.managed, s.id, a.id);
    const kept = f.runtime.turns[0]!.grandchild!;
    expect(f.managed.kept.list()).toHaveLength(1);
    await waitFor(() => !alive(kept) || undefined, 20_000);
    await f.managed.kept.look(true);
    await waitFor(() => !f.managed.kept.list().length || undefined, 10_000);
    expect(f.managed.kept.view().recent[0]!.text).toMatch(/ended by itself\.$/);
    f.runtime.mode = 'plain';
    const b = await send(f.managed, s.id, 'after');
    expect((await settledTurn(f.managed, s.id, b.id)).state).toBe('released');
  }, 90_000);

  it('past the limit, a turn\'s leftover is not kept and nothing older is ended (custody settles it as before)', async () => {
    const f = app(), s = f.agent();
    // the conversation's room taken by records of processes this test never started (their jobs are not held)
    for (let i = 0; i < KEPT_PER_CONVERSATION; i++) f.managed.kept.keep({ sessionId: s.id, actionId: `old-${i}`, generation: `old-${i}`, provider: 'codex', agent: s.title, cwd: f.cwd, keys: [`old-${i}`], atExit: [atExit(4_000_000 + i)], commands: ['old'] });
    const a = await send(f.managed, s.id);
    const record = await settledTurn(f.managed, s.id, a.id);
    const left = f.runtime.turns[0]!.grandchild!;
    // its runtime exited by itself (orderly): released as before, the leftover named in its tree and left running, not kept
    expect(record.state).toBe('released'); expect(record.detail).toMatch(/left running, because a normal finish stops nothing/);
    expect(f.managed.kept.forSession(s.id).map((k) => k.actionId)).toEqual(['old-0', 'old-1', 'old-2', 'old-3']);
    expect(alive(left)).toBe(true);
    // the four records of nothing this service holds are settled by exact identity at cleanup: none is that process, so
    // nothing is ended; the leftover is this test's own, ended by its identity in afterEach
  }, 90_000);

  it('after a restart: a recorded process still running is proven by its identity and ended, and reported; one gone is dropped', async () => {
    const f = app();
    const sleeper = spawn(NODE, ['-e', 'setTimeout(()=>{},40000)'], { stdio: 'ignore', detached: true, windowsHide: true }); sleeper.unref();
    const id = (await inspectWindowsProcess(sleeper.pid!)).identity!; started.push({ pid: sleeper.pid!, identity: id });
    const gone = spawn(NODE, ['-e', '0'], { stdio: 'ignore', windowsHide: true }); const goneId = (await inspectWindowsProcess(gone.pid!)).identity ?? { pid: gone.pid!, createdAt: '1', executable: NODE };
    await new Promise((r) => gone.once('close', r));
    const rec = (processes: OwnedProcessIdentity[], cwd: string): KeptProcess => ({ version: 1, id: randomUUID(), sessionId: 's-old', actionId: randomUUID(), generation: randomUUID(), provider: 'claude', agent: 'Orion', cwd, commands: ['npm run dev'], keys: [randomUUID()], processes, live: processes.length, startedAt: now(), keptAt: now(), checkedAt: now(), boot: 'an-earlier-start', state: 'kept' });
    fs.writeFileSync(path.join(f.ctx.orchestration.store.dir, 'kept-processes.json'), JSON.stringify({ version: 1, records: [rec([id], f.cwd), rec([goneId], f.cwd)] }));
    const restarted = f.make();
    // the start settles the two records with three reads through the broker in turn (look, end, look; a few milliseconds
    // each, measured under load by scripts/identity-probe.ts). This failed in full checks because the ended one, still held
    // for a moment by its console host, read as inaccessible and its record turned unproven, which stays listed whatever the
    // wait (open fault 1, 2026-11-23: runtime-job.ts Inspect now reads it as gone). If it fails again, the message says what
    // each record still listed holds
    await waitFor(() => !restarted.kept.list().length || undefined, 20_000).catch((e) => { throw new Error(`${(e as Error).message}: ${JSON.stringify(restarted.kept.list().map((k) => ({ state: k.state, note: k.note, processes: k.processes })))} recent ${JSON.stringify(restarted.kept.view().recent.map((r) => r.text))} sleeper alive ${alive(sleeper.pid!)}`); });
    expect(alive(sleeper.pid!)).toBe(false);
    expect(restarted.kept.view().recent.map((r) => r.text).sort()).toEqual([expect.stringMatching(/^Ended `npm run dev` \(Lattice Aspect started again\) by the exact identity of its process/), '`npm run dev` had already ended (Lattice Aspect started again).'].sort());
  }, 60_000);

  it('after a restart, one that cannot be proven holds its folder: another agent\'s send there waits for the owner\'s word', async () => {
    const f = app();
    const rec: KeptProcess = { version: 1, id: randomUUID(), sessionId: 's-old', actionId: 'a-old', generation: 'g-old', provider: 'claude', agent: 'Orion', cwd: f.cwd, commands: ['npm run dev'], keys: ['g-old'], processes: [{ pid: 4_000_123, createdAt: '133700000000000001', executable: 'C:\\synthetic\\node.exe' }], live: 1, startedAt: now(), keptAt: now(), checkedAt: now(), boot: 'an-earlier-start', state: 'kept' };
    fs.writeFileSync(path.join(f.ctx.orchestration.store.dir, 'kept-processes.json'), JSON.stringify({ version: 1, records: [rec] }));
    const restarted = f.make(async () => ({ state: 'inaccessible' }));
    await waitFor(() => restarted.kept.list()[0]?.state === 'unproven' || undefined, 10_000);
    const s = f.agent(restarted);
    expect(await refusedWith(restarted, s.id)).toMatch(/couldn't be confirmed stopped, so .* stays locked/);
    restarted.attestKept(rec.id, 'Checked: no node.exe of that agent left.');
    f.runtime.mode = 'plain';
    const a = await send(restarted, s.id);
    expect((await settledTurn(restarted, s.id, a.id)).state).toBe('released');
  }, 60_000);
});

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import { WorktreeService, unsafePath } from '../orchestration/worktrees.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { testApp, waitFor } from './helpers.js';

/**
 * Selective integration (2026-10-10): a task's manifest is built from the worktree itself; only changes made in the
 * task's own turns are integrated automatically; unexpected leftovers (a probe file) stay in the worktree until you
 * decide; approvals are bound to the exact content reviewed; conflicts, links and unsafe paths never write silently;
 * and the task's history records exactly what went into the project.
 */
const identity: OwnedProcessIdentity = { pid: 700401, createdAt: '133700000000000401', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'integration-scripted'; private replies = new Map<string, string[]>(); private effects = new Map<string, Array<(cwd: string) => void>>();
  constructor(readonly provider: Backend) {}
  script(sessionId: string, ...replies: string[]) { this.replies.set(sessionId, [...(this.replies.get(sessionId) ?? []), ...replies]); }
  effect(sessionId: string, fn: (cwd: string) => void) { this.effects.set(sessionId, [...(this.effects.get(sessionId) ?? []), fn]); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    // as every real adapter does, nothing is submitted (and so nothing changed) before beforeSubmit, which since 2026-11-12
    // (send speed) joins the checks begun beside the runtime's start, the "before" look among them
    sink.process?.(identity);
    void (async () => {
      try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); exit(); return; }
      sink.stage?.('submission-begun'); sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`);
      setTimeout(() => { this.effects.get(spec.osId)?.shift()?.(spec.cwd); sink.event({ kind: 'text', text: this.replies.get(spec.osId)?.shift() ?? `${this.provider} reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }, 5);
    })();
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}
const block = (...actions: unknown[]) => `\n\n\`\`\`agentic-os-actions\n${JSON.stringify(actions)}\n\`\`\``;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const CALC = "'use strict';\nfunction add(a, b) { return a + b; }\n\n// spacer one\n// spacer two\n// spacer three\n// spacer four\n// spacer five\n// spacer six\n\nfunction subtract(a, b) { return a - b; }\nmodule.exports = { add, subtract };\n";

async function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'calc.js'), CALC);
  fs.writeFileSync(path.join(cwd, 'strings.js'), "'use strict';\nmodule.exports = {};\n");
  fs.writeFileSync(path.join(cwd, 'README.md'), '# Fixture\n');
  git(cwd, 'init', '-q', '-b', 'main'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'baseline');
  fs.appendFileSync(path.join(cwd, 'README.md'), 'Uncommitted user note.\n');
  h.ctx.store.state.projects.push({ id: 'ig-project', name: 'Integration project', rootPath: cwd, archived: false } as any);
  const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
  const codex = new ScriptedRuntime('codex'), claude = new ScriptedRuntime('claude');
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, worktrees, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const teamKey = `team-${randomUUID()}`;
  const workRoot = (await worktrees.ensure({ projectRoot: cwd, teamKey, handle: 'alpha' })).cwd;
  const alpha = managed.create({ provider: 'codex', title: 'alpha', projectId: 'ig-project', idempotencyKey: randomUUID(), workRoot, config: { model: 'codex-fixture', policy: 'workspace', trustRuntime: true } });
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: teamKey, name: 'Integration team', objective: 'Grow calc.js.', participants: [{ sessionId: alpha.id, handle: 'alpha', role: 'Builder' }] });
  const teamId = snap.team.id, wt = worktrees.describe(alpha.cwd)!;
  return {
    h, rooms, codex, alpha, cwd, wt, teamId, room: snap.team.conversations[0]!, worktrees,
    snap: () => rooms.teams.snapshot(teamId),
    task: (title: string, extra: Record<string, unknown> = {}) => rooms.teams.createTask(teamId, { key: randomUUID(), title, owner: 'alpha', kind: 'implement', ...extra }),
    ig: (n = 1) => rooms.teams.snapshot(teamId).tasks.find(t => t.number === n)!.integration,
    task1: () => rooms.teams.snapshot(teamId).tasks.find(t => t.number === 1)!,
  };
}
const MULTIPLY = CALC.replace('module.exports = { add, subtract };', 'function multiply(a, b) { return a * b; }\nmodule.exports = { add, subtract, multiply };');

it('a Team Run integrates only the task\'s own change: a probe file from another turn stays in the worktree, and the history says so', async () => {
  const f = await fixture();
  // A conversation turn (no task) writes a probe file into alpha's worktree.
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'probe-alpha.txt'), 'access probe\n'));
  f.rooms.send(f.room, { idempotencyKey: randomUUID(), text: '@alpha write a probe file', recipients: ['alpha'] });
  await waitFor(() => f.snap().activity.some(a => a.kind === 'delivery' && a.text.includes('finished its turn')), 30000);
  f.task('Add multiply');
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), MULTIPLY));
  f.codex.script(f.alpha.id, `multiply added${block({ action: 'complete', task: 'T1', summary: 'multiply', files: ['calc.js'] })}`);
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), scope: {} });
  await waitFor(() => ['partial', 'integrated'].includes(f.ig()?.state ?? ''), 45000);
  const ig = f.ig()!, task = f.task1();
  expect(ig.state).toBe('partial');
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(MULTIPLY);
  expect(fs.existsSync(path.join(f.cwd, 'probe-alpha.txt'))).toBe(false);
  expect(fs.existsSync(path.join(f.wt.cwd, 'probe-alpha.txt'))).toBe(true);
  expect(fs.readFileSync(path.join(f.cwd, 'README.md'), 'utf8')).toContain('Uncommitted user note.');
  const probe = ig.manifest!.entries.find(e => e.path === 'probe-alpha.txt')!;
  expect(probe).toMatchObject({ association: 'unexpected', decision: 'review', status: 'added' });
  expect(probe.evidence.join(' ')).toMatch(/conversation turn without a task/);
  expect(task.integrationHistory).toHaveLength(1);
  expect(task.integrationHistory![0]!.integrated.map(x => [x.path, x.outcome])).toEqual([['calc.js', 'applied']]);
  expect(task.integrationHistory![0]!.left).toEqual([{ path: 'probe-alpha.txt', reason: 'waits for your decision' }]);
  // Excluding the leftover completes the integration; the file stays in the worktree.
  expect(f.ig()!.detail).toMatch(/1 other change/);
  f.rooms.teams.integrateTask(f.teamId, 'T1', { decide: { 'probe-alpha.txt': { decision: 'exclude' } } });
  expect(f.ig()!.state).toBe('integrated');
  expect(f.ig()!.detail).toBeUndefined();
  expect(fs.existsSync(path.join(f.wt.cwd, 'probe-alpha.txt'))).toBe(true);
}, 90000);

it('outside a run the manifest waits for review; you integrate exactly what you include, and approvals are bound to the content you saw', async () => {
  const f = await fixture();
  f.task('Add multiply');
  fs.writeFileSync(path.join(f.wt.cwd, 'notes-scratch.txt'), 'left by hand\n');
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), MULTIPLY));
  f.codex.script(f.alpha.id, `done${block({ action: 'complete', task: 'T1', summary: 'multiply', files: ['calc.js', 'notes-scratch.txt'] })}`);
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.ig()?.state === 'review', 45000);
  let ig = f.ig()!;
  expect(ig.manifest!.entries.map(e => [e.path, e.association, e.decision])).toEqual([['calc.js', 'task', 'include'], ['notes-scratch.txt', 'reported', 'review']]);
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(CALC);
  // A report alone is not proof: the reported file is not included until you say so.
  f.rooms.teams.integrateTask(f.teamId, 'T1', { decide: { 'notes-scratch.txt': { decision: 'exclude' } }, expect: ig.manifest!.id });
  // The worktree changes after review: nothing is written and the manifest is rebuilt for another look.
  fs.writeFileSync(path.join(f.wt.cwd, 'calc.js'), MULTIPLY.replace('a * b', 'b * a'));
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true, expect: ig.manifest!.id });
  await waitFor(() => f.ig()?.state === 'review' && /changed after/.test(f.ig()?.detail ?? ''), 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(CALC);
  ig = f.ig()!;
  expect(ig.manifest!.entries.find(e => e.path === 'notes-scratch.txt')).toMatchObject({ decision: 'exclude', decidedBy: 'user' });
  expect(() => f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true, expect: '0123456789abcdef' })).toThrow(/rescanned/);
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true, expect: ig.manifest!.id });
  await waitFor(() => f.ig()?.state === 'integrated', 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toContain('b * a');
  expect(fs.existsSync(path.join(f.cwd, 'notes-scratch.txt'))).toBe(false);
  const history = f.task1().integrationHistory!;
  expect(history.at(-1)).toMatchObject({ by: 'user', left: [{ path: 'notes-scratch.txt', reason: 'excluded' }] });
  // Later you change your mind: the excluded file goes in on its own.
  f.rooms.teams.integrateTask(f.teamId, 'T1', { decide: { 'notes-scratch.txt': { decision: 'include' } } });
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true });
  await waitFor(() => (f.task1().integrationHistory ?? []).length === 2, 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'notes-scratch.txt'), 'utf8')).toBe('left by hand\n');
}, 90000);

it('a change integrated with a later task no longer waits for a decision in an earlier task from the same worktree', async () => {
  const f = await fixture();
  f.task('Add multiply'); f.task('Document multiply');
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), MULTIPLY));
  f.codex.script(f.alpha.id, `multiply added${block({ action: 'complete', task: 'T1', summary: 'multiply', files: ['calc.js'] })}`);
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.ig(1)?.state === 'review', 45000);
  // Outside any task (as a direct message would), the same worktree gains the T2 document before T1 is integrated.
  fs.writeFileSync(path.join(f.wt.cwd, 'MULTIPLY.md'), 'multiply(a, b) returns a * b.\n');
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true });
  await waitFor(() => ['partial', 'integrated'].includes(f.ig(1)?.state ?? ''), 30000);
  expect(f.ig(1)!.state).toBe('partial');
  expect(f.ig(1)!.manifest!.entries.map(e => [e.path, e.decision])).toEqual([['MULTIPLY.md', 'review']]);
  // T2 hands the document in and you include it there: T1 no longer waits for it.
  f.codex.script(f.alpha.id, `documented${block({ action: 'complete', task: 'T2', summary: 'documented multiply', files: ['MULTIPLY.md'] })}`);
  f.rooms.teams.startTask(f.teamId, 'T2', randomUUID());
  await waitFor(() => f.ig(2)?.state === 'review', 45000);
  const ig2 = f.ig(2)!;
  expect(ig2.manifest!.entries.map(e => e.path)).toEqual(['MULTIPLY.md']);
  f.rooms.teams.integrateTask(f.teamId, 'T2', { decide: { 'MULTIPLY.md': { decision: 'include' } }, expect: ig2.manifest!.id });
  f.rooms.teams.integrateTask(f.teamId, 'T2', { integrate: true, expect: ig2.manifest!.id });
  await waitFor(() => f.ig(2)?.state === 'integrated', 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'MULTIPLY.md'), 'utf8')).toBe('multiply(a, b) returns a * b.\n');
  expect(f.ig(1)).toMatchObject({ state: 'integrated' });
  expect(f.ig(1)!.manifest!.entries).toEqual([]);
  expect(f.ig(1)!.detail).toBeUndefined();
  expect(f.snap().activity.some(a => /T1: MULTIPLY\.md no longer waits for your decision there: integrated with T2\. T1's changes are all integrated\./.test(a.text))).toBe(true);
}, 90000);

it('per-hunk selection integrates only the chosen hunk; the rest stays pending in the worktree', async () => {
  const f = await fixture();
  f.task('Two edits');
  const both = CALC.replace('function add(a, b) { return a + b; }', 'function add(a, b) { return Number(a) + Number(b); }').replace('function subtract(a, b) { return a - b; }', 'function subtract(a, b) { return Number(a) - Number(b); }');
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), both));
  f.codex.script(f.alpha.id, `done${block({ action: 'complete', task: 'T1', summary: 'two edits' })}`);
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.ig()?.state === 'review', 45000);
  const { diff } = await f.rooms.teams.integrationDiff(f.teamId, 'T1', 'calc.js');
  expect(diff.selectable).toBe(true);
  expect(diff.hunks).toHaveLength(2);
  f.rooms.teams.integrateTask(f.teamId, 'T1', { decide: { 'calc.js': { decision: 'include', hunks: [diff.hunks[0]!.id] } } });
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true });
  await waitFor(() => (f.task1().integrationHistory ?? []).length === 1, 30000);
  const project = fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8');
  expect(project).toContain('Number(a) + Number(b)');
  expect(project).not.toContain('Number(a) - Number(b)');
  expect(fs.readFileSync(path.join(f.wt.cwd, 'calc.js'), 'utf8')).toBe(both);
  expect(f.task1().integrationHistory![0]!.integrated[0]).toMatchObject({ path: 'calc.js', hunks: '1 of 2 hunks' });
  // The hunk left out stays listed as a change in the worktree, by your choice; nothing waits for a decision.
  expect(f.ig()!.state).toBe('integrated');
  expect(f.ig()!.manifest!.entries).toEqual([expect.objectContaining({ path: 'calc.js', decision: 'exclude', decidedBy: 'user' })]);
  expect(f.task1().integrationHistory![0]!.left).toEqual([{ path: 'calc.js', reason: 'the hunks you left out stay in the worktree' }]);
  // The worktree's remaining difference is exactly the hunk that was not taken.
  const left = (await f.worktrees.scan(f.worktrees.describe(f.alpha.cwd)!)).entries;
  expect(left.map(e => e.path)).toEqual(['calc.js']);
  const rest = await f.worktrees.fileDiff(f.worktrees.describe(f.alpha.cwd)!, left[0]!);
  expect(rest.hunks).toHaveLength(1);
  expect(rest.hunks[0]!.lines.map(l => l.s).join('\n')).toContain('Number(a) - Number(b)');
}, 90000);

it('a same-line edit in the project conflicts and writes nothing; keeping the project\'s version is recorded', async () => {
  const f = await fixture();
  f.task('Rename add');
  f.codex.effect(f.alpha.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('return a + b;', 'return Number(a) + Number(b);')));
  f.codex.script(f.alpha.id, `done${block({ action: 'complete', task: 'T1', summary: 'Number' })}`);
  fs.writeFileSync(path.join(f.cwd, 'calc.js'), CALC.replace('return a + b;', 'return (a ?? 0) + (b ?? 0);'));
  const userVersion = fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8');
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.ig()?.state === 'review', 45000);
  expect(f.ig()!.manifest!.entries[0]).toMatchObject({ path: 'calc.js', projectChanged: true });
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true });
  await waitFor(() => f.ig()?.state === 'conflict', 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(userVersion);
  f.rooms.teams.integrateTask(f.teamId, 'T1', { decision: 'project' });
  await waitFor(() => f.ig()?.state === 'integrated', 30000);
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(userVersion);
  expect(f.task1().integrationHistory![0]!.integrated[0]).toMatchObject({ path: 'calc.js', outcome: 'kept-project' });
}, 90000);

it('renames and deletions integrate faithfully; links, case-only renames and credentials-like files never do', async () => {
  const f = await fixture();
  f.task('Restructure');
  const outside = path.join(f.h.root, 'outside-secret'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'key.txt'), 'outside bytes\n');
  // The user creates Notes.md in the project meanwhile; the teammate creates notes.md (the same file on Windows).
  fs.writeFileSync(path.join(f.cwd, 'Notes.md'), 'the user\'s own notes\n');
  f.codex.effect(f.alpha.id, cwd => {
    fs.renameSync(path.join(cwd, 'strings.js'), path.join(cwd, 'text.js'));
    fs.unlinkSync(path.join(cwd, 'calc.js'));
    fs.writeFileSync(path.join(cwd, 'notes.md'), 'agent notes\n');
    fs.symlinkSync(outside, path.join(cwd, 'linked'), 'junction');
    fs.writeFileSync(path.join(cwd, 'deploy.env'), 'TOKEN=x\n');
  });
  f.codex.script(f.alpha.id, `done${block({ action: 'complete', task: 'T1', summary: 'restructured' })}`);
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.ig()?.state === 'review', 45000);
  const entries = f.ig()!.manifest!.entries;
  const by = (p: string) => entries.find(e => e.path === p)!;
  expect(by('text.js')).toMatchObject({ status: 'renamed', from: 'strings.js', decision: 'include' });
  expect(by('calc.js')).toMatchObject({ status: 'deleted', decision: 'include' });
  expect(by('notes.md')).toMatchObject({ decision: 'exclude' });
  expect(by('notes.md').unsafe).toMatch(/letter case/);
  expect(by('linked')).toMatchObject({ kind: 'link', decision: 'exclude' });
  expect(by('deploy.env').unsafe).toMatch(/credentials/);
  expect(entries.some(e => e.path.startsWith('linked/'))).toBe(false);
  expect(() => f.rooms.teams.integrateTask(f.teamId, 'T1', { decide: { linked: { decision: 'include' } } })).toThrow(/never be integrated/);
  const { diff } = await f.rooms.teams.integrationDiff(f.teamId, 'T1', 'deploy.env');
  expect(diff.hunks).toHaveLength(0);
  f.rooms.teams.integrateTask(f.teamId, 'T1', { integrate: true });
  await waitFor(() => ['integrated', 'partial'].includes(f.ig()?.state ?? ''), 30000);
  expect(fs.existsSync(path.join(f.cwd, 'text.js'))).toBe(true);
  expect(fs.existsSync(path.join(f.cwd, 'strings.js'))).toBe(false);
  expect(fs.existsSync(path.join(f.cwd, 'calc.js'))).toBe(false);
  expect(fs.readFileSync(path.join(f.cwd, 'Notes.md'), 'utf8')).toBe('the user\'s own notes\n');
  expect(fs.readdirSync(f.cwd)).toContain('Notes.md');
  expect(fs.existsSync(path.join(f.cwd, 'linked'))).toBe(false);
  expect(fs.existsSync(path.join(f.cwd, 'deploy.env'))).toBe(false);
  expect(fs.readFileSync(path.join(outside, 'key.txt'), 'utf8')).toBe('outside bytes\n');
}, 90000);

it('unsafe paths are named for what they are', () => {
  expect(unsafePath('src/a.js')).toBeUndefined();
  expect(unsafePath('.git/config')).toMatch(/metadata/);
  expect(unsafePath('a/../b')).toMatch(/leaves/);
  expect(unsafePath('con.txt')).toMatch(/Windows/);
  expect(unsafePath('x/.env')).toMatch(/credentials/);
  expect(unsafePath('other/a.js', 'app')).toMatch(/Outside the project/);
  expect(unsafePath('app/a.js', 'app')).toBeUndefined();
});

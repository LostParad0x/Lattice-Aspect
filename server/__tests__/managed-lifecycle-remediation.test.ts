import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApp, testApp, call, waitFor } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { repositoryRoot, treeState } from '../lib/git.js';
import { OrchestrationStore } from '../orchestration/store.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { record } from './dispatch-fixture.js';
import { identityOf } from '../orchestration/identity.js';

// These tests use no child runtime. A mistaken legacy termination call cannot reach the host.
vi.mock('../providers/common.js', async importOriginal => ({ ...await importOriginal<object>(), endOwnedChild: () => { throw new Error('Real termination is forbidden in remediation tests'); } }));
class MemoryRuntime implements RuntimeAdapter {
  id = 'remediation-memory';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; handle: RuntimeHandle; finish: (r: Awaited<RuntimeHandle['done']>) => void }> = [];
  observed: Array<Parameters<NonNullable<RuntimeAdapter['observe']>>[0]> = [];
  answers: string[] = []; interrupted = 0;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = resolve; });
    const handle = { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => { this.interrupted++; finish({ state: 'interrupted' }); return 'fixture receipt'; } };
    this.calls.push({ spec, sink, handle, finish }); return handle;
  }
  observe: NonNullable<RuntimeAdapter['observe']> = async spec => { this.observed.push(spec); return { acknowledged: true, execution: 'finished', detail: 'Fixture exact native terminal observation' }; };
  // as every real adapter does: submitted after beforeSubmit, where the checks that guard input are joined
  async identify(i = 0) { const c = this.calls[i]!; await c.sink.beforeSubmit?.(); c.sink.stage?.('submission-begun'); c.sink.identified?.(c.spec.nativeId ?? `native-${c.spec.osId}`); c.sink.acknowledged(`turn-${c.spec.actionId}`); }
  request(i = 0, id = randomUUID()) { const c = this.calls[i]!; c.sink.request({ id, nativeTurnId: `turn-${c.spec.actionId}`, itemId: id, kind: 'approval', title: 'Fixture permission', scope: c.spec.cwd, args: { file: 'safe.txt' }, detail: 'Synthetic only', questions: [], decisions: ['allow-once', 'deny', 'cancel'], respond: async answer => { this.answers.push(answer.decision); return 'sent'; } }); }
}
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });
function fixture() {
  const h = testApp({ vault: true }), adapter = new MemoryRuntime();
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map(key => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { codex: adapter, claude: adapter }, historyVersion: (provider: 'codex' | 'claude', id: string) => h.ctx.agents.managedHistoryVersion(provider, id) };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  cleanup.push(() => managed.shutdown().catch(() => undefined));
  const create = (provider: 'codex' | 'claude' = 'codex') => managed.create({ provider, idempotencyKey: randomUUID(), config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  const send = (id: string, text: string) => managed.send(id, { idempotencyKey: randomUUID(), text });
  return { ...h, adapter, deps, managed, create, send, app: createApp(h.ctx), headers: { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }, dirs };
}

describe('corrective combined managed lifecycle schedules', () => {
  // One test per schedule: each starts about 70 Git processes of real evidence, 100 to 220 ms apiece on a busy PC.
  it.each((['claude', 'codex'] as const).flatMap(provider => (['stale', 'cancel'] as const).map(mode => [provider, mode] as const)))('R-M4/R-L15 %s %s: stale/cancelled handoff affects only that action, then user FIFO continues', async (provider, mode) => {
    const h = fixture(), source = h.create(provider === 'claude' ? 'codex' : 'claude'), target = h.create(provider); await h.send(target.id, 'first'); await h.adapter.identify();
    const d = await h.ctx.orchestration.draft({ kind: 'handoff', source: { provider: source.provider, sessionId: source.id }, target: { provider, sessionId: target.id } });
    const out = await h.ctx.orchestration.prepare({ kind: 'handoff', idempotencyKey: randomUUID(), source: { provider: source.provider, sessionId: source.id }, target: { provider, sessionId: target.id }, route: 'continue', text: d.text, tree: d.refs?.tree });
    await h.ctx.orchestration.approve(out.id, out.approval.bindingHash); await waitFor(() => h.managed.snapshot(target.id).actions.find(a => a.dispatchId === out.id));
    const queued = await h.send(target.id, 'user FIFO survives');
    if (mode === 'stale') fs.writeFileSync(path.join(source.cwd, 'changed.txt'), 'after approval');
    else { expect(h.ctx.orchestration.view(out.id).canCancel).toBe(true); await h.ctx.orchestration.cancel(out.id); }
    h.adapter.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.adapter.calls.length === 2); expect(h.adapter.calls[1]!.spec.text).toBe('user FIFO survives'); expect(queued.delivery).toBe('transmitting'); expect(target.execution).toBe('starting');
    await waitFor(() => h.ctx.orchestration.view(out.id).state === (mode === 'stale' ? 'held' : 'cancelled')); expect(h.managed.snapshot(target.id).actions.find(a => a.dispatchId === out.id)?.delivery).toBe(mode === 'stale' ? 'held' : 'cancelled');
  });
  it('R-L13: cancelling a slot waiter leaves a healthy session and admits its next user item', async () => {
    const h = fixture(), s = h.create(); h.ctx.providers.runner.owned.setLimit(1); await h.send(s.id, 'first'); await h.adapter.identify(); const second = await h.send(s.id, 'cancel while waiting'), third = await h.send(s.id, 'next user');
    const holding = h.ctx.providers.runner.owned.acquire('other'); h.adapter.calls[0]!.finish({ state: 'finished' }); const holder = await holding; await waitFor(() => (h.managed as any).admission.has(second.id)); h.managed.cancel(second.id); expect(second.delivery).toBe('cancelled'); holder(); await waitFor(() => h.adapter.calls.length === 2); expect(h.adapter.calls[1]!.spec.text).toBe('next user'); expect(third.delivery).toBe('transmitting');
  });
  it('R-L14: unknown request history does not consume active quota or resurrect permission', async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'first'); await h.adapter.identify(); h.adapter.request(0, 'one-real-request'); const exemplar = h.managed.snapshot(s.id).requests[0]!;
    h.deps.operations.mutate(state => { for (let i = 0; i < 450; i++) state.managed.requests.push({ ...exemplar, id: `historical-${i}`, nativeId: `historical-${i}`, state: 'unknown', actionId: 'old-action' }); });
    h.adapter.request(0, 'second-real-request'); const snapshot = h.managed.snapshot(s.id); expect(snapshot.requests.filter(r => r.state === 'pending')).toHaveLength(2); expect(fs.readFileSync(path.join(h.deps.operations.managedHistory.dir, 'requests.jsonl'), 'utf8')).toContain('historical-0'); await expect(h.managed.answer('historical-0', exemplar.binding, { decision: 'allow-once' })).rejects.toThrow();
  });
  // the app's own work folder since 2026-12-23 (scratch.ts); before, this was the system's temp folder
  it('R-L4: a work folder that is a junction canonicalizes, failed creation retains its recoverable leaf, and missing active scratch never retargets', async () => {
    const h = fixture(), real = path.join(h.root, 'work-real'), alias = path.join(h.root, 'work-alias'); fs.mkdirSync(real); fs.symlinkSync(real, alias, 'junction'); Object.assign(h.config.paths!, { work: alias });
    const s = h.create(); expect(s.cwd.startsWith(real)).toBe(true); const parent = path.dirname(s.cwd), retained = fs.readdirSync(parent);
    vi.spyOn(h.deps.operations, 'save').mockImplementationOnce(() => { throw Error('synthetic creation persistence failure'); }); expect(() => h.create()).toThrow(); const after = fs.readdirSync(parent); expect(after).toEqual(expect.arrayContaining(retained)); const extra = after.filter(name => !retained.includes(name)); expect(extra).toHaveLength(1); expect(fs.existsSync(path.join(parent, extra[0]!, '.agentic-os-creation.json'))).toBe(true); vi.restoreAllMocks();
    const other = fixture(), active = other.create(); const original = active.cwd; fs.renameSync(original, original + '-user-moved'); const refused = await other.send(active.id, 'cannot retarget'); expect(refused.delivery).toBe('failed'); expect(refused.error).toMatch(/missing|Restore this exact/); expect(other.adapter.calls).toHaveLength(0); expect(active.cwd).toBe(original); expect(fs.existsSync(original)).toBe(false);
  });
  it('R-L17c: restored handoff draft preserves provenance through edits/reload and cannot use the human send path', async () => {
    const h = fixture(), s = h.create(); const a = await h.managed.send(s.id, { idempotencyKey: 'dispatch:synthetic-dispatch', dispatchId: 'synthetic-dispatch', text: 'retained handoff' }); expect(a.delivery).toBe('held');
    const base = `/api/managed/sessions/${s.id}`, initial = (await call(h.app, 'GET', base + '/draft')).json;
    const saved = await call(h.app, 'PUT', base + '/draft', { text: 'retained handoff', version: initial.version, handoffDispatchId: 'synthetic-dispatch' }, h.headers); expect(saved.status).toBe(200); expect(saved.json.handoffDispatchId).toBe('synthetic-dispatch');
    const ambiguous = await call(h.app, 'PUT', base + '/draft', { text: 'edited retained handoff', version: saved.json.version }, h.headers); expect(ambiguous.status).toBe(409);
    const edited = await call(h.app, 'PUT', base + '/draft', { text: 'edited retained handoff', version: saved.json.version, handoffDispatchId: 'synthetic-dispatch' }, h.headers); expect(edited.status).toBe(200); expect(edited.json.handoffDispatchId).toBe('synthetic-dispatch');
    const refused = await call(h.app, 'POST', base + '/send', { idempotencyKey: 'fresh-human-attempt', text: edited.json.text, draftVersion: edited.json.version }, h.headers); expect(refused.status).toBe(409); expect(h.adapter.calls).toHaveLength(0);
  });
  it('M6/L1: exact unchanged native recovery permits continuation; new open history fences it and archive hides aliases', async () => {
    const h = fixture(), s = h.create(), native = randomUUID(), a = await h.send(s.id, 'unconfirmed');
    h.adapter.calls[0]!.sink.identified?.(native);
    const dir = path.join(h.dirs.codexSessions!, '2026', '10', '09'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-09T00-00-00-${native}.jsonl`);
    fs.writeFileSync(file, [{ type: 'session_meta', payload: { id: native, cwd: s.cwd } }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'old' } }].map(v => JSON.stringify(v)).join('\n') + '\n');
    h.adapter.calls[0]!.finish({ state: 'unknown' }); await waitFor(() => s.exitConfirmedFor === a.id);
    await expect(h.ctx.agents.checkManagedWriter(s.cwd, native, 'codex', false)).rejects.toMatchObject({ code: 'CONFLICT' });
    await h.managed.reconcile(s.id); await expect(h.ctx.agents.checkManagedWriter(s.cwd, native, 'codex', false)).resolves.toBeUndefined();
    fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'new' } }) + '\n');
    await expect(h.ctx.agents.checkManagedWriter(s.cwd, native, 'codex', false)).rejects.toMatchObject({ code: 'CONFLICT' });
    h.managed.archive(s.id); const listed = await h.ctx.agents.list(); expect(listed.agents.some(agent => agent.sessionId === native || agent.sessionId === s.id)).toBe(false);
  });
  it('M8/M5: eventual exit releases custody even if recording cleanup failure also fails', async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'uncertain'); let exited!: () => void, armed = false;
    h.adapter.calls[0]!.handle.exited = new Promise<void>(r => { exited = r; });
    h.adapter.calls[0]!.handle.close = async () => { if (!armed) { armed = true; vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { throw Error('cleanup persistence failed'); }); } throw Error('exit unconfirmed'); };
    expect(s.binding.writer).toBe('os'); h.adapter.calls[0]!.finish({ state: 'unknown' }); await waitFor(() => armed);
    expect(h.ctx.providers.runner.owned.snapshot().held).toBe(1); expect(s.binding.writer).toBe('os'); exited(); await waitFor(() => h.ctx.providers.runner.owned.snapshot().held === 0);
  });
  it('M17/L3: the real outbox holds a queued handoff after selected context changes', async () => {
    const h = fixture(), source = h.create('claude'), target = h.create(); await h.send(target.id, 'running');
    const draft = await h.ctx.orchestration.draft({ kind: 'review', source: { provider: source.provider, sessionId: source.id }, target: { provider: target.provider, sessionId: target.id } });
    const d = await h.ctx.orchestration.prepare({ kind: 'handoff', idempotencyKey: randomUUID(), source: { provider: source.provider, sessionId: source.id }, target: { provider: target.provider, sessionId: target.id }, route: 'continue', text: draft.text, tree: draft.refs?.tree });
    await h.ctx.orchestration.approve(d.id, d.approval.bindingHash); await waitFor(() => h.managed.snapshot(target.id).actions.some(a => a.dispatchId === d.id));
    // Simulate a concurrently replaced configuration/context while the launch is queued. Public context writes already refuse this state.
    h.deps.operations.mutate(() => { target.context = { id: 'changed', submittedHash: 'changed' } as any; });
    h.adapter.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.ctx.orchestration.view(d.id).state === 'held');
    expect(h.ctx.orchestration.view(d.id).stateReason).toMatch(/context|changed|evidence/i); expect(h.adapter.calls).toHaveLength(1);
  });
  for (const provider of ['claude', 'codex'] as const) for (const location of ['root', 'subfolder', 'worktree', 'associated', 'scratch']) it(`H9 ${provider} source ${location}: draft and prepare retain the identical evidence root`, async () => {
    const h = fixture(); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
    const root = path.join(h.root, 'project'); fs.mkdirSync(root);
    const git = (args: string[], cwd = root) => { const r = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }); expect(r.status, r.stderr).toBe(0); return r.stdout.trim(); };
    git(['init', '--quiet', '--template=']);
    h.ctx.store.state.projects.push({ id: 'evidence-project', name: 'fixture', rootPath: root, archived: false } as any);
    const source = h.create(provider), target = h.create(provider === 'claude' ? 'codex' : 'claude'); let expected = root;
    if (location !== 'scratch') source.projectId = 'evidence-project'; else target.projectId = 'evidence-project';
    if (location === 'scratch') expected = source.cwd; // Scratch owns its repository, regardless of recipient project.
    if (location === 'root') source.cwd = root;
    if (location === 'subfolder') { source.cwd = path.join(root, 'sub'); fs.mkdirSync(source.cwd); }
    if (location === 'associated') { source.cwd = path.join(h.root, 'associated'); fs.mkdirSync(source.cwd); git(['init', '--quiet', '--template='], source.cwd); expected = root; } // Unrelated repo association is not evidence authorization.
    if (location === 'worktree') {
      // Only a new disposable fixture repository receives a synthetic empty commit/worktree.
      git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic evidence boundary']);
      source.cwd = path.join(h.root, 'worktree'); git(['worktree', 'add', '--detach', source.cwd]); expected = source.cwd;
    }
    const pair = { source: { provider: source.provider, sessionId: source.id }, target: { provider: target.provider, sessionId: target.id } };
    const draft = await h.ctx.orchestration.draft({ ...pair, kind: 'review' }); expect(draft.refs?.root.toLowerCase()).toBe(expected.toLowerCase());
    const prepared = await h.ctx.orchestration.prepare({ ...pair, kind: 'handoff', idempotencyKey: randomUUID(), route: 'continue', text: draft.text, tree: draft.refs?.tree });
    expect(prepared.refs?.root).toBe(draft.refs?.root); expect(prepared.refs?.tree).toBe(draft.refs?.tree);
  });
  it('M16: sensitive, oversized and nested entries qualify evidence while ordinary bytes remain bound', () => {
    const h = fixture(), s = h.create(); fs.writeFileSync(path.join(s.cwd, '.env.example'), 'SYNTHETIC_PRIVATE_VALUE=never-read'); fs.writeFileSync(path.join(s.cwd, 'ordinary.txt'), 'one');
    const fd = fs.openSync(path.join(s.cwd, 'large.bin'), 'w'); fs.ftruncateSync(fd, 16_000_001); fs.closeSync(fd);
    const nested = path.join(s.cwd, 'nested'); fs.mkdirSync(nested); expect(spawnSync('git', ['init', '--quiet', '--template='], { cwd: nested, windowsHide: true }).status).toBe(0);
    const original = fs.openSync.bind(fs), read = vi.spyOn(fs, 'openSync').mockImplementation(((file: any, ...args: any[]) => { if (typeof file === 'string' && /(?:\.env\.example|large\.bin)$/.test(file)) throw Error('Sensitive/oversized content must never be opened'); return (original as any)(file, ...args); }) as typeof fs.openSync);
    const before = treeState(s.cwd)!; expect(before.strength).toBe('qualified'); expect(before.files?.filter(f => f.strength === 'metadata')).toHaveLength(3); expect(before.files?.find(f => f.path === 'ordinary.txt')?.strength).toBe('content');
    read.mockRestore(); fs.writeFileSync(path.join(s.cwd, 'ordinary.txt'), 'two'); expect(treeState(s.cwd)?.tree).not.toBe(before.tree);
  });
  it('L8: refused sends have no attachment reads; exact retries retain the captured file after source deletion', async () => {
    const h = fixture(), s = h.create(); s.projectId = 'images'; h.ctx.store.state.projects.push({ id: 'images', name: 'images', rootPath: s.cwd, archived: false } as any);
    const file = path.join(s.cwd, 'test.png'); fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSxkAAAAASUVORK5CYII=', 'base64'));
    const media = vi.spyOn(h.deps.files, 'media'), input = { idempotencyKey: randomUUID(), text: 'image turn', images: [{ root: 'project:images', path: 'test.png' }] };
    h.config.providers.allowManagedSessions = false; await expect(h.managed.send(s.id, input)).rejects.toMatchObject({ code: 'UNAVAILABLE' }); expect(media).not.toHaveBeenCalled(); h.config.providers.allowManagedSessions = true;
    const a = await h.managed.send(s.id, input); expect(a.images).toHaveLength(1); const captured = fs.readFileSync(a.images![0]!.copy); fs.rmSync(file); media.mockClear();
    expect(await h.managed.send(s.id, input)).toBe(a); expect(media).not.toHaveBeenCalled(); expect(fs.readFileSync(a.images![0]!.copy)).toEqual(captured); expect(fs.readdirSync(path.dirname(a.images![0]!.copy))).toHaveLength(1);
  });
  it('L8: invalid and oversized image contents create no copied attachments or commands', async () => {
    const h = fixture(), s = h.create(); s.projectId = 'images'; h.ctx.store.state.projects.push({ id: 'images', name: 'images', rootPath: s.cwd, archived: false } as any);
    const file = path.join(s.cwd, 'bad.png'); fs.writeFileSync(file, 'not png');
    const send = () => h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'image', images: [{ root: 'project:images', path: 'bad.png' }] });
    await expect(send()).rejects.toThrow(/contents/); const fd = fs.openSync(file, 'w'); fs.ftruncateSync(fd, 5_000_001); fs.closeSync(fd); await expect(send()).rejects.toThrow(/MB/);
    expect(h.managed.snapshot(s.id).actions).toHaveLength(0); expect(fs.existsSync(path.join(h.config.dataDir, 'managed-images'))).toBe(false);
  });
  it('M1: a failed launch settles queued handoff waiters and retains FIFO cancellation reasons', async () => {
    const h = fixture(), s = h.create(); let reject!: (e: Error) => void;
    h.deps.checkWriter = () => new Promise<void>((_, no) => { reject = no; });
    const first = h.send(s.id, 'first'); await waitFor(() => reject);
    const queued = h.managed.delivery(s.id, 'retained handoff text', 'fixture-queued', {});
    const outcome = queued.catch((e: Error) => e); // attach rejection observer before the fault
    const newer = await h.send(s.id, 'newer');
    reject(new Error('Fixture ownership preflight unavailable'));
    // send speed (2026-11-12): the writer check runs beside the runtime's start, so its refusal comes after send() answered
    const failed = await first; await waitFor(() => failed.delivery === 'failed'); expect(await outcome).toBeInstanceOf(Error);
    await waitFor(() => newer.delivery === 'cancelled');
    const cancelled = h.managed.snapshot(s.id).actions.filter(a => a.delivery === 'cancelled');
    expect(cancelled.map(a => a.text)).toEqual(['retained handoff text', 'newer']); expect(cancelled.every(a => !!a.error)).toBe(true);
    await waitFor(() => h.managed.custody.get(s.id)?.state === 'released');
    // the refused turn's runtime had started beside its check and got nothing; the next deliberate send starts its own
    h.deps.checkWriter = async () => undefined; await h.send(s.id, 'deliberate new work'); expect(h.adapter.calls.map(c => c.spec.text)).toEqual(['first', 'deliberate new work']);
  });
  it('M1/M7: unknown completion cancels unsent queue, and reconciliation observes the unresolved action', async () => {
    const h = fixture(), s = h.create(), a = await h.send(s.id, 'uncertain'); h.adapter.calls[0]!.sink.identified?.('native-uncertain');
    const queued = await h.send(s.id, 'unsent newest'); h.adapter.calls[0]!.finish({ state: 'unknown' });
    await waitFor(() => queued.delivery === 'cancelled'); await h.managed.reconcile(s.id);
    expect(h.adapter.observed[0]?.actionId).toBe(a.id); expect(queued.text).toBe('unsent newest'); expect(h.adapter.calls).toHaveLength(1);
  });
  it('M2: queued continuation waits behind a competing fair-admission holder instead of failing', async () => {
    const h = fixture(), s = h.create(); h.ctx.providers.runner.owned.setLimit(1);
    await h.send(s.id, 'first'); const queued = await h.send(s.id, 'second');
    const competitor = h.ctx.providers.runner.owned.acquire('other-project');
    h.adapter.calls[0]!.finish({ state: 'finished' }); const release = await competitor;
    await waitFor(() => h.ctx.providers.runner.owned.snapshot().waiting === 1); expect(queued.delivery).toBe('pending'); expect(h.adapter.calls).toHaveLength(1);
    release(); await waitFor(() => h.adapter.calls.length === 2); expect(queued.delivery).toBe('transmitting');
  });
  it('M3: an old pending request survives resolved-history trimming and snapshot windows', async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'permission'); h.adapter.request();
    const pending = h.managed.snapshot(s.id).requests[0]!;
    h.deps.operations.mutate(st => { for (let i = 0; i < 410; i++) st.managed.requests.push({ ...pending, id: `resolved-${i}`, state: 'resolved' }); });
    h.adapter.request(0, 'next-pending');
    const snapshot = h.managed.snapshot(s.id); expect(snapshot.requests.some(r => r.id === pending.id && r.state === 'pending')).toBe(true); expect(snapshot.requests.filter(r => r.state === 'pending')).toHaveLength(2); expect(snapshot.requests.length).toBe(62);
  });
  it('M4: full unresolved action ledger still permits denial and interruption', async () => {
    const h = fixture(), s = h.create(), first = await h.send(s.id, 'active'); h.adapter.request();
    const request = h.managed.snapshot(s.id).requests[0]!;
    h.deps.operations.mutate(st => { st.managed.actions.push(...Array.from({ length: 1999 }, (_, i) => ({ ...first, id: `unknown-${i}`, key: `unknown-${i}`, delivery: 'unknown' as const }))); });
    await h.managed.answer(request.id, request.binding, { decision: 'deny' }); await h.managed.interrupt(s.id);
    expect(h.adapter.answers).toEqual(['deny']); expect(h.adapter.interrupted).toBe(1);
  });
  for (const writer of ['usage', 'attentionMarks', 'dispatches', 'associations', 'links'] as const) it(`M5: failed ${writer} save cannot orphan a later native binding`, async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'first'); const action = h.managed.snapshot(s.id).actions[0]!;
    const fail = vi.spyOn(h.deps.operations, 'save').mockImplementationOnce(() => { throw Error('injected unrelated save failure'); });
    expect(() => h.deps.operations.mutate(st => { (st[writer] as any) = writer === 'usage' || writer === 'attentionMarks' ? {} : []; st.managed.sessions = []; st.managed.actions = []; })).toThrow('injected'); fail.mockRestore();
    await h.adapter.identify(); expect(h.managed.get(s.id)).toBe(s); expect(h.managed.snapshot(s.id).actions[0]).toBe(action);
    h.adapter.calls[0]!.finish({ state: 'finished' }); await waitFor(() => s.exitConfirmedFor === action.id);
    await h.send(s.id, 'continue'); expect(h.adapter.calls[1]!.spec.nativeId).toBe(`native-${s.id}`);
    const restarted = new OrchestrationStore(h.config.dataDir); expect(restarted.state.managed.sessions[0]?.binding.nativeId).toBe(`native-${s.id}`);
  });
  it('M8: failed cleanup retains custody until an actual exit, and a user verdict never claims provider delivery', async () => {
    const h = fixture(), s = h.create(), action = await h.send(s.id, 'unknown result');
    let exited!: () => void; h.adapter.calls[0]!.handle.exited = new Promise<void>(r => { exited = r; }); h.adapter.calls[0]!.handle.close = async () => { throw Error('exit not observed'); };
    h.adapter.calls[0]!.finish({ state: 'unknown' }); await waitFor(() => s.error?.includes('couldn’t confirm that the AI tool closed'));
    expect(h.ctx.providers.runner.owned.snapshot().held).toBe(1); expect(() => h.managed.verdict(s.id, action.id, 'not-delivered', 'fixture assessment')).toThrow();
    exited(); await waitFor(() => h.ctx.providers.runner.owned.snapshot().held === 0);
    h.managed.verdict(s.id, action.id, 'not-delivered', 'fixture assessment'); expect(action.delivery).toBe('unknown'); expect(s.recovery?.source).toBe('user'); expect(h.adapter.calls).toHaveLength(1);
  });
  // Send speed (2026-11-12): the POST answers once the message is recorded, so a refusal found by a check beside the
  // runtime's start comes after the answer: recorded on the message with its reason and its text kept to restore, the draft
  // cleared as for any recorded message (before, the answer carried it and rotated the draft's attempt instead)
  it('M9: a proven refusal is recorded on the message after the answer, and the same request again never replays it', async () => {
    const h = fixture(), s = h.create(); h.deps.checkWriter = async () => { throw Error('known preflight refusal'); };
    const initial = await call(h.app, 'GET', `/api/managed/sessions/${s.id}/draft`);
    const draft = (await call(h.app, 'PUT', `/api/managed/sessions/${s.id}/draft`, { text: 'retry deliberately', version: initial.json.version }, h.headers)).json;
    const body = { text: draft.text, draftVersion: draft.version, idempotencyKey: randomUUID() };
    const first = (await call(h.app, 'POST', `/api/managed/sessions/${s.id}/send`, body, h.headers)).json;
    expect(first.delivery).toBe('pending'); expect(first.draft.text).toBe('');
    const refused = await waitFor(() => h.managed.snapshot(s.id).actions.find(a => a.id === first.id && a.delivery === 'failed'));
    expect(refused.error).toBe('known preflight refusal'); expect(refused.text).toBe('retry deliberately');
    const retry = (await call(h.app, 'POST', `/api/managed/sessions/${s.id}/send`, body, h.headers)).json; expect(retry.id).toBe(first.id); expect(retry.delivery).toBe('failed');
    await waitFor(() => h.managed.custody.get(s.id)?.state === 'released');
    h.deps.checkWriter = async () => undefined;
    const next = (await call(h.app, 'POST', `/api/managed/sessions/${s.id}/send`, { text: refused.text, idempotencyKey: randomUUID() }, h.headers)).json;
    expect(next.id).not.toBe(first.id);
    await waitFor(() => h.adapter.calls.length === 2);
    expect(h.adapter.calls.map(c => c.spec.text)).toEqual(['retry deliberately', 'retry deliberately']);
  });
  it('M17/L3: changed queued evidence produces STALE without starting a second runtime', async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'first'); const evidence = treeState(s.cwd)!;
    const dispatch = record('queued-handoff', 'dispatching', { target: { provider: s.provider, sessionId: s.id, key: s.key, label: s.title }, targetFingerprint: identityOf(h.managed.summary(s), undefined).fingerprint, refs: { ...evidence, scope: { version: 1, sourceCwd: s.cwd, managedScratch: true }, observedAt: new Date().toISOString() } });
    h.deps.operations.mutate(st => st.dispatches.push(dispatch));
    const delivery = h.managed.delivery(s.id, 'approved review', dispatch.id, {}).catch((e: Error & { code?: string }) => e);
    await waitFor(() => h.managed.snapshot(s.id).actions.length === 2); fs.writeFileSync(path.join(s.cwd, 'changed.txt'), 'changed since approval'); h.adapter.calls[0]!.finish({ state: 'finished' });
    expect(await delivery).toMatchObject({ code: 'STALE' }); expect(h.adapter.calls).toHaveLength(1);
  });
  it('H10: scratch repositories are independent of operational state and each other', () => {
    const h = fixture(), a = h.create(), b = h.create('claude');
    expect(repositoryRoot(a.cwd)?.toLowerCase()).toBe(a.cwd.toLowerCase()); expect(repositoryRoot(b.cwd)?.toLowerCase()).toBe(b.cwd.toLowerCase()); expect(a.cwd).not.toBe(b.cwd); expect(a.cwd.startsWith(h.config.dataDir)).toBe(false);
  });
  it('H3: operational ancestors are refused while a separate source copy remains usable', () => {
    const h = fixture(), prototype = h.create();
    const add = (id: string, rootPath: string) => h.ctx.store.state.projects.push({ id, name: id, rootPath, archived: false } as any);
    add('unsafe', h.root); expect(() => h.managed.create({ idempotencyKey: randomUUID(), provider: 'codex', projectId: 'unsafe', config: prototype.config })).toThrow(/protected|operational|application/i);
    const copy = path.join(h.root, 'independent-source'); fs.mkdirSync(copy); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot); add('copy', copy);
    expect(h.managed.create({ idempotencyKey: randomUUID(), provider: 'codex', projectId: 'copy', config: prototype.config }).cwd).toBe(copy);
  });
  it('M4: storage failure still attempts restrictive response and reports no durable success', async () => {
    const h = fixture(), s = h.create(); await h.send(s.id, 'approval'); h.adapter.request(); const r = h.managed.snapshot(s.id).requests[0]!;
    vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { throw Error('disk full'); });
    await expect(h.managed.answer(r.id, r.binding, { decision: 'deny' })).rejects.toThrow(/no durable acknowledgement/); expect(h.adapter.answers).toEqual(['deny']);
  });
});

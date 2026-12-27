import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
// The repository look is answered at once here (as in send-speed.test.ts): what this file checks is when a runtime starts,
// what custody records, and what reaches it, with the writer check standing for every check that guards input.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions, warmSpecKey } from '../agents/managed/service.js';
import { custodyPairing } from '../agents/managed/custody.js';
import { DesktopBridge } from '../agents/managed/desktop-bridge.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import type { HostTools, RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { permissionOptions, type AccessMode } from '../../shared/access.js';
import { timingLine } from '../../shared/timing.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { coded } from '../lib/http.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { AGY_HELP } from './fixtures/cli-help.js';
import { call, createApp, testApp, tmpDir, waitFor } from './helpers.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { STARTER, starterOn, type StarterRuntime } from '../agents/managed/runtime-starter.js';
import { SPAWN_FALLBACK_LINE } from '../agents/managed/runtime-starter.js';

/**
 * Package C, the warm runtime (2026-11-13): a conversation's runtime started ahead of a send, while the owner types, so the
 * send goes into a runtime that is already up. What must hold: an owned process always has a durable custody record before
 * it exists; nothing reaches a runtime before every check of the send has passed; one that is never used leaves nothing
 * behind; a restart ends and reconciles it; a real turn always wins; caps and ends hold; and with the setting off nothing
 * changes. Stand-ins only (a scripted adapter, the fixture runtimes, the stand-in Strata server); no real CLI is started.
 */
const FIXTURES = path.join(__dirname, 'fixtures');
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
let standin: StandIn;
beforeAll(async () => { standin = await startStandIn(); });
afterAll(async () => { await standin?.close(); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const policy = { requested: 'review' as const, version: 'warm-test/1', runtime: {}, enforcement: ['stand-in'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' as const };

/** A scripted runtime that keeps the sink's contract as every real adapter does: its process, its initialization, its
 * policy and ready, then beforeSubmit, and only then the submission and the input. session: it waits at beforeSession
 * before it "opens its session" (as Codex and Local Strata do); sneak: it reports a submission without beforeSubmit. */
class Scripted implements RuntimeAdapter {
  id = 'warm-scripted';
  inputs: string[] = [];
  starts = 0;
  sessions = 0;
  closes = 0;
  session = false;
  sneak = false;
  /** A sessions folder it registers its live session in, as Claude Code registers every live session (desktop-bridge.ts). */
  register?: string;
  /** Registers its live session before its process identity is reported, and waits on this before reporting it (the
   * window in which Claude Code has registered a runtime the service has not yet recorded in custody). */
  registerFirst?: Promise<void>;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const n = ++this.starts, nativeId = spec.nativeId ?? randomUUID(), entry = this.register ? path.join(this.register, `${40_000 + n}.json`) : undefined;
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, ended = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = (x) => { if (!ended) { ended = true; r(x); } }; });
    void (async () => {
      try {
        sink.stage?.('preflight');
        const registerFirst = this.registerFirst;
        if (entry && registerFirst) { fs.writeFileSync(entry, JSON.stringify({ pid: 40_000 + n, sessionId: nativeId, kind: 'interactive' })); await registerFirst; }
        sink.process?.({ pid: 40_000 + n, createdAt: String(1_000_000 + n), executable: 'C:\\stand-in\\runtime.exe' });
        if (entry && !registerFirst) fs.writeFileSync(entry, JSON.stringify({ pid: 40_000 + n, sessionId: nativeId, kind: 'interactive' }));
        sink.stamp?.('initialized');
        if (this.session && sink.beforeSession) await sink.beforeSession();
        this.sessions++;
        sink.binding(nativeId, policy);
        sink.stage?.('ready');
        if (this.sneak) sink.stage?.('submission-begun');
        await sink.beforeSubmit?.();
        sink.stage?.('submission-begun'); this.inputs.push(spec.text);
        sink.acknowledged(`turn-${spec.actionId}`);
        sink.event({ kind: 'text', text: 'A reply.', itemId: 'm1' });
        setTimeout(() => finish({ state: 'finished' }), 5);
      } catch (error) { finish({ state: 'failed', error: (error as Error).message }); }
    })();
    void done.then(() => { if (entry) fs.rmSync(entry, { force: true }); });
    return { generation: spec.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', interrupt: async () => { finish({ state: 'interrupted' }); return 'stand-in'; }, close: async () => { this.closes++; finish({ state: 'unknown' }); } };
  }
}

function app(adapter: RuntimeAdapter, checkWriter: () => Promise<void> = async () => undefined, extra: Record<string, unknown> = {}) {
  const h = testApp(); void h.ctx.rooms.stop();
  const writerCalls = { n: 0 };
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: adapter, codex: adapter, grok: adapter, antigravity: adapter, local: adapter }, checkWriter: () => { writerCalls.n++; return checkWriter(); }, warmStart: () => true, ...extra };
  const managed = new ManagedSessions(deps as never); h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  const create = (provider: Backend = 'claude', config: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider, title: 'Warm', config: { model: 'fixture-model', policy: 'review', trustRuntime: true, ...config } as ManagedConfig });
  return { ...h, managed, deps, create, writerCalls, server: createApp(h.ctx), headers: { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken } };
}
type App = ReturnType<typeof app>;
/** Waits for a send's turn to end and its custody to be released, answering what the stand-in asks on the way (the
 * fixture runtimes ask for a command, a permission scope and a question in their normal turn). */
async function settle(h: App, sessionId: string, actionId: string, ms = 60_000) {
  return waitFor(() => {
    const snap = h.managed.snapshot(sessionId);
    for (const r of snap.requests.filter((x) => x.state === 'pending')) {
      const answers = r.questions.length ? Object.fromEntries(r.questions.map((q) => [q.id, q.options.slice(0, 1)])) : undefined;
      const decision = answers && r.decisions.includes('answer') ? 'answer' : (['allow-turn', 'allow-once', 'deny'] as const).find((d) => r.decisions.includes(d)) ?? 'cancel';
      void h.managed.answer(r.id, r.binding, { decision, ...(decision === 'answer' ? { answers } : {}) } as never).catch(() => undefined);
    }
    const a = snap.actions.find((x) => x.id === actionId);
    return a?.delivery === 'acknowledged' && a.terminalResult && h.managed.custody.get(sessionId)?.state === 'released' && !ACTIVE_STATES.includes(h.managed.get(sessionId).execution) ? a : undefined;
  }, ms);
}
const ACTIVE_STATES = ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'];
/** A conversation with an established native session: one turn sent and finished, its custody released. */
async function established(h: App, provider: Backend = 'claude', config: Partial<ManagedConfig> = {}) {
  const s = h.create(provider, config);
  const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Hello.' }, { answer: 'recorded' });
  try { await settle(h, s.id, sent.id); }
  catch (error) { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === sent.id); throw new Error(`the first turn did not finish: ${JSON.stringify({ delivery: a?.delivery, error: a?.error, execution: h.managed.get(s.id).execution, sessionError: h.managed.get(s.id).error, custody: h.managed.custody.get(s.id)?.state, events: h.managed.snapshot(s.id).events.filter((e) => e.kind === 'diagnostic').map((e) => e.text).slice(-5) })}`, { cause: error }); }
  return h.managed.get(s.id);
}
const ready = (h: App, id: string) => waitFor(() => (h.managed.warmState(id) === 'ready' ? true : undefined));
const gone = (h: App, id: string) => waitFor(() => (h.managed.warmState(id) === undefined && !h.managed.custody.get(id)?.warm ? true : undefined), 10_000);
const send = (h: App, id: string, text: string) => call(h.server, 'POST', `/api/managed/sessions/${id}/send`, { idempotencyKey: randomUUID(), text }, h.headers);

describe('with the setting off (or absent) nothing starts before a send: today exactly', () => {
  it('the warm request answers off and starts nothing; a send starts its own runtime as before, its custody never warm', async () => {
    for (const warmStart of [undefined, () => false]) {
      const runtime = new Scripted(), h = app(runtime, undefined, { warmStart });
      const s = await established(h);
      expect(runtime.starts).toBe(1);
      expect(await h.managed.warmUp(s.id)).toEqual({ state: 'off' });
      const routed = await call(h.server, 'POST', `/api/managed/sessions/${s.id}/warm`, {}, h.headers);
      expect(routed).toMatchObject({ status: 200, json: { state: 'off' } });
      await new Promise((r) => setTimeout(r, 60));
      expect(runtime.starts).toBe(1);
      expect(h.managed.warmState(s.id)).toBeUndefined();
      const answer = await send(h, s.id, 'Second message.');
      await waitFor(() => (runtime.inputs.length === 2 && h.managed.custody.get(s.id)?.state === 'released' ? true : undefined));
      expect(runtime.starts).toBe(2);
      expect(runtime.inputs).toEqual(['Hello.', 'Second message.']);
      expect(h.managed.custody.get(s.id)?.actionId).toBe(answer.json.id);
      expect(h.managed.custody.get(s.id)?.warm).toBeUndefined();
      expect(h.managed.snapshot(s.id).warm).toBeUndefined();
    }
  });

  it('the warm routes are guarded like every change: no page proof, no start', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    for (const url of [`/api/managed/sessions/${s.id}/warm`, `/api/managed/sessions/${s.id}/warm/release`]) {
      const refused = await call(h.server, 'POST', url, {}, { origin: 'http://127.0.0.1:4871' });
      expect(refused.status).toBe(403);
    }
    await new Promise((r) => setTimeout(r, 60));
    expect(runtime.starts).toBe(1);
  });
});

describe('typing starts the runtime; Send adopts it after every check, with no start of its own', () => {
  it('ready before the send: custody reserved under the send-to-be on disk before its process, read-only, and the conversation untouched; the send runs its checks and submits into it', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const before = structuredClone(h.managed.get(s.id)), prior = structuredClone(h.managed.custody.get(s.id)!);
    const custodyFile = path.join(h.ctx.orchestration.store.dir, 'custody.json');
    expect(await h.managed.warmUp(s.id)).toEqual({ state: 'starting' });
    await ready(h, s.id);
    expect(runtime.starts).toBe(2);
    expect(runtime.inputs).toEqual(['Hello.']);
    // its record is on disk: reserved before the start, its process identity recorded, never submitted, holding no folder
    const onDisk = JSON.parse(fs.readFileSync(custodyFile, 'utf8')).records.find((r: { sessionId: string }) => r.sessionId === s.id);
    expect(onDisk).toMatchObject({ state: 'owned', submitted: false, access: 'read', descendants: 'not-submitted', warm: { prior: { actionId: prior.actionId, state: 'released' } } });
    expect(onDisk.processes).toHaveLength(1);
    const warmId = onDisk.actionId, warmGeneration = onDisk.generation;
    expect(h.managed.snapshot(s.id).actions.some((a) => a.id === warmId)).toBe(false);
    // the conversation shows what was true before; the page sees "ready" and the session's own settled record
    expect(h.managed.get(s.id)).toEqual(before);
    expect(h.managed.snapshot(s.id)).toMatchObject({ warm: 'ready', custody: prior });
    // nothing of the send's own checks ran ahead of it
    expect(h.writerCalls.n).toBe(1);
    // asked again while typing, the same runtime is kept
    expect(await h.managed.warmUp(s.id)).toEqual({ state: 'ready' });
    expect(runtime.starts).toBe(2);
    const answer = await send(h, s.id, 'Now the real question.');
    expect(answer.json.id).toBe(warmId);
    const action = await waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === warmId); return a?.delivery === 'acknowledged' && a.terminalResult && h.managed.custody.get(s.id)?.state === 'released' ? a : undefined; });
    expect(runtime.starts).toBe(2);
    expect(runtime.inputs).toEqual(['Hello.', 'Now the real question.']);
    // the send ran its checks before its input, and its custody is that of a submitted turn of this send
    expect(h.writerCalls.n).toBe(2);
    expect(action.generation).toBe(warmGeneration);
    expect(h.managed.custody.get(s.id)).toMatchObject({ actionId: warmId, generation: warmGeneration, submitted: true, state: 'released', descendants: 'runtime-cleanup' });
    expect(h.managed.custody.get(s.id)?.warm).toBeUndefined();
    // its stage times say it was started ahead of the send
    const warm = action.timing?.warm as [number, number];
    expect(warm[0]).toBeLessThan(0);
    expect(action.timing?.warmReady).toBeLessThanOrEqual(0);
    expect(action.timing?.submitted).toBeGreaterThanOrEqual(0);
    expect(action.timing?.spawned).toBeUndefined();
    expect(timingLine(action.timing)).toMatch(/^Start timing: submitted [\d.]+ s after it was recorded; runtime started ahead of the send, [\d.]+ s before it, ready [\d.]+ s before it;/);
    expect(h.managed.warmState(s.id)).toBeUndefined();
  });

  it('a check that refuses at the send ends the runtime started ahead of it, nothing sent, its custody released as this send\'s never-submitted runtime', async () => {
    let refuse = false;
    const runtime = new Scripted(), h = app(runtime, async () => { if (refuse) throw coded('Claude writer ownership cannot be checked. No continuation was sent.', 'UNAVAILABLE'); });
    const s = await established(h);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const warmId = h.managed.custody.get(s.id)!.actionId;
    refuse = true;
    const answer = await send(h, s.id, 'Should not arrive.');
    expect(answer.json.id).toBe(warmId);
    const action = await waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === warmId); return a?.delivery === 'failed' && h.managed.custody.get(s.id)?.state === 'released' ? a : undefined; });
    expect(action.error).toBe('Claude writer ownership cannot be checked. No continuation was sent.');
    expect(runtime.inputs).toEqual(['Hello.']);
    expect(h.managed.custody.get(s.id)).toMatchObject({ actionId: warmId, generation: action.generation, submitted: false, state: 'released' });
    expect(h.managed.custody.get(s.id)?.warm).toBeUndefined();
  });

  it('a runtime started ahead of a send that reports a submission before it has any message is refused and ended: nothing recorded, its custody put back', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!), actions = h.managed.snapshot(s.id).actions.length;
    runtime.sneak = true;
    await h.managed.warmUp(s.id);
    await gone(h, s.id);
    expect(h.managed.custody.get(s.id)).toEqual(prior);
    expect(h.managed.snapshot(s.id).actions).toHaveLength(actions);
    expect(runtime.inputs).toEqual(['Hello.']);
  });

  it('Codex and Local Strata wait before opening their session (beforeSession): nothing past it happens until the send', async () => {
    const runtime = new Scripted(), h = app(runtime);
    runtime.session = true;
    const s = await established(h, 'codex');
    expect(runtime.sessions).toBe(1);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    expect(runtime.starts).toBe(2);
    expect(runtime.sessions).toBe(1);
    await send(h, s.id, 'Go.');
    await waitFor(() => (runtime.inputs.length === 2 ? true : undefined));
    expect(runtime.sessions).toBe(2);
    expect(runtime.starts).toBe(2);
  });
});

describe('the desktop bridge’s check that no other front end holds the session', () => {
  it('its own runtime, which Claude Code registers as it registers every live session, is no other front end; another process is', async () => {
    const root = tmpDir('aos-warm-bridge-'), dirs = { claudeProjects: path.join(root, 'projects'), claudeSessions: path.join(root, 'sessions'), claudeApp: path.join(root, 'claude-app'), codexSessions: path.join(root, 'codex') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const runtime = new Scripted(); runtime.register = dirs.claudeSessions;
    const h = app(runtime, undefined, { bridge: new DesktopBridge({ dirs, dataDir: path.join(root, 'data'), alive: () => true }) });
    const s = await established(h);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    expect(fs.readdirSync(dirs.claudeSessions)).toHaveLength(1);
    // what the page is told agrees with the write gates: the conversation is not read-only because of its own runtime
    expect(h.managed.withHeld(h.managed.get(s.id)).heldBy).toBeUndefined();
    expect(h.managed.summary(h.managed.get(s.id)).sendBlockedReason).toBeUndefined();
    // a sweep has looked at it (every two seconds): its own registry entry did not end it
    await new Promise((r) => setTimeout(r, 2600));
    expect(h.managed.warmState(s.id)).toBe('ready');
    const answer = await send(h, s.id, 'Past the bridge check.');
    await settle(h, s.id, answer.json.id);
    expect(runtime.inputs).toEqual(['Hello.', 'Past the bridge check.']);
    expect(runtime.starts).toBe(2);
    // another Claude Code process holding the session: nothing is started ahead, as a send is refused
    fs.writeFileSync(path.join(dirs.claudeSessions, '999.json'), JSON.stringify({ pid: 999, sessionId: h.managed.get(s.id).binding.nativeId, kind: 'interactive' }));
    expect(h.managed.withHeld(h.managed.get(s.id)).heldBy).toMatchObject({ holder: 'claude-code', state: 'holding', blocksSend: true, pid: 999 });
    const refused = await h.managed.warmUp(s.id);
    expect(refused.state).toBe('cold');
    expect(refused.reason).toMatch(/^Open in another Claude Code process/);
    expect(runtime.starts).toBe(2);
  }, 30_000);

  it('while its own runtime is starting, registered by Claude Code before its process identity is in custody, the page is not told another process holds it', async () => {
    const root = tmpDir('aos-warm-bridge-'), dirs = { claudeProjects: path.join(root, 'projects'), claudeSessions: path.join(root, 'sessions'), claudeApp: path.join(root, 'claude-app'), codexSessions: path.join(root, 'codex') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const runtime = new Scripted(); runtime.register = dirs.claudeSessions;
    const h = app(runtime, undefined, { bridge: new DesktopBridge({ dirs, dataDir: path.join(root, 'data'), alive: () => true }) });
    const s = await established(h);
    let identify!: () => void;
    runtime.registerFirst = new Promise<void>((resolve) => { identify = resolve; });
    await h.managed.warmUp(s.id);
    await waitFor(() => (fs.readdirSync(dirs.claudeSessions).length === 1 ? true : undefined), 5_000);
    expect(h.managed.warmState(s.id)).toBe('starting');
    expect(h.managed.custody.get(s.id)?.processes).toHaveLength(0);
    expect(h.managed.withHeld(h.managed.get(s.id)).heldBy).toBeUndefined();
    identify();
    await ready(h, s.id);
    expect(h.managed.custody.get(s.id)?.processes).toHaveLength(1);
    expect(h.managed.withHeld(h.managed.get(s.id)).heldBy).toBeUndefined();
    // another process beside its own, once its own is identified: shown, and the send refused
    fs.writeFileSync(path.join(dirs.claudeSessions, '999.json'), JSON.stringify({ pid: 999, sessionId: h.managed.get(s.id).binding.nativeId, kind: 'interactive' }));
    expect(h.managed.withHeld(h.managed.get(s.id)).heldBy).toMatchObject({ holder: 'claude-code', state: 'holding', blocksSend: true, pid: 999 });
    const refused = await send(h, s.id, 'Should not arrive.');
    expect(refused.status).toBe(409);
    expect(runtime.inputs).toEqual(['Hello.']);
  }, 30_000);

  it('a turn started at its send (the setting off) is not refused at its check before input by its own runtime\'s registry entry (package B\'s join)', async () => {
    const root = tmpDir('aos-warm-bridge-'), dirs = { claudeProjects: path.join(root, 'projects'), claudeSessions: path.join(root, 'sessions'), claudeApp: path.join(root, 'claude-app'), codexSessions: path.join(root, 'codex') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const runtime = new Scripted(); runtime.register = dirs.claudeSessions;
    const h = app(runtime, undefined, { warmStart: undefined, bridge: new DesktopBridge({ dirs, dataDir: path.join(root, 'data'), alive: () => true }) });
    const s = await established(h);
    const answer = await send(h, s.id, 'A second turn, started at its send.');
    const action = await settle(h, s.id, answer.json.id);
    expect(action.delivery).toBe('acknowledged');
    expect(runtime.inputs).toEqual(['Hello.', 'A second turn, started at its send.']);
  }, 30_000);
});

describe('unused, it leaves nothing behind', () => {
  it('released when the composer is left empty: its process closed, the session\'s own custody record back exactly as it was, nothing in the conversation', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!), session = structuredClone(h.managed.get(s.id)), snap = h.managed.snapshot(s.id), closes = runtime.closes;
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const released = await call(h.server, 'POST', `/api/managed/sessions/${s.id}/warm/release`, {}, h.headers);
    expect(released).toMatchObject({ status: 200, json: { state: 'cold' } });
    await gone(h, s.id);
    expect(runtime.closes).toBe(closes + 1);
    expect(h.managed.custody.get(s.id)).toEqual(prior);
    expect(JSON.parse(fs.readFileSync(path.join(h.ctx.orchestration.store.dir, 'custody.json'), 'utf8')).records.find((r: { sessionId: string }) => r.sessionId === s.id)).toEqual(prior);
    expect(h.managed.get(s.id)).toEqual(session);
    const after = h.managed.snapshot(s.id);
    expect(after.actions).toEqual(snap.actions);
    expect(after.events.map((e) => e.seq)).toEqual(snap.events.map((e) => e.seq));
    expect(runtime.inputs).toEqual(['Hello.']);
  });

  it('a first conversation (no native session yet) is never started ahead: its first send creates the session', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = h.create();
    expect(await h.managed.warmUp(s.id)).toEqual({ state: 'cold', reason: 'A new conversation starts its runtime with its first message.' });
    expect(runtime.starts).toBe(0);
    expect(h.managed.custody.get(s.id)).toBeUndefined();
  });
});

describe('bounded, and it never gets in the way', () => {
  it('at most two at once across the app, one per conversation: the one touched longest ago gives way and is ended before the next starts', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const a = await established(h), b = await established(h), c = await established(h);
    const priorB = structuredClone(h.managed.custody.get(b.id)!);
    await h.managed.warmUp(a.id); await ready(h, a.id);
    await h.managed.warmUp(b.id); await ready(h, b.id);
    expect(runtime.starts).toBe(5);
    await new Promise((r) => setTimeout(r, 5));
    expect(await h.managed.warmUp(a.id)).toEqual({ state: 'ready' });
    expect(await h.managed.warmUp(c.id)).toEqual({ state: 'starting' });
    // b, touched longest ago, was ended (and put back) before c started
    expect(h.managed.warmState(b.id)).toBeUndefined();
    expect(h.managed.custody.get(b.id)).toEqual(priorB);
    expect(runtime.starts).toBe(6);
    expect([a, b, c].filter((x) => h.managed.warmState(x.id) || h.managed.custody.get(x.id)?.warm).length).toBeLessThanOrEqual(2);
  });

  it('it holds no runtime slot and no writer\'s fence: another agent\'s real turn in its folder is admitted as before', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h, 'claude', { policy: 'workspace', role: 'edit' });
    const held = h.ctx.providers.runner.owned.snapshot().held;
    await h.managed.warmUp(s.id); await ready(h, s.id);
    expect(h.ctx.providers.runner.owned.snapshot().held).toBe(held);
    expect(h.managed.custody.get(s.id)).toMatchObject({ access: 'read' });
    // a writer reserving this folder is not fenced by it
    expect(() => h.managed.custody.assertWriter(s.cwd, undefined, [], 'write')).not.toThrow();
    // and once adopted, the send's own writer fence is in place, as for a turn started at its send
    await send(h, s.id, 'Edit something.');
    await waitFor(() => (h.managed.custody.get(s.id)?.access === 'write' ? true : undefined));
  });

  it('ends by itself after its idle time, and when the pause holds; refused while paused or while a turn runs', async () => {
    const pause = { held: undefined as string | undefined };
    const runtime = new Scripted(), h = app(runtime, undefined, { warmIdleMs: 150, pause: { holding: () => pause.held } });
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    await gone(h, s.id);
    expect(h.managed.custody.get(s.id)).toEqual(prior);
    pause.held = 'Paused by you.';
    expect(await h.managed.warmUp(s.id)).toEqual({ state: 'cold', reason: 'Paused by you.' });
    pause.held = undefined;
    const h2 = app(new Scripted(), undefined, { pause: { holding: () => pause.held } });
    const t = await established(h2);
    await h2.managed.warmUp(t.id); await ready(h2, t.id);
    pause.held = 'Paused by you.';
    await gone(h2, t.id);
  }, 30_000);

  it('Quit ends it and puts its custody back', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!), closes = runtime.closes;
    await h.managed.warmUp(s.id); await ready(h, s.id);
    await h.managed.shutdown();
    expect(runtime.closes).toBe(closes + 1);
    expect(h.managed.custody.get(s.id)).toEqual(prior);
  });
});

describe('used only when it is the runtime the send would start', () => {
  it('a send that cannot use it (a room delivery) ends it first, then starts its own as before', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const closes = runtime.closes;
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const warmId = h.managed.custody.get(s.id)!.actionId;
    const sent = await h.managed.send(s.id, { idempotencyKey: `room:${randomUUID()}`, text: 'From the room.' }, { messageOrigin: 'room' });
    expect(sent.id).not.toBe(warmId);
    await waitFor(() => (runtime.inputs.length === 2 && h.managed.custody.get(s.id)?.state === 'released' ? true : undefined));
    expect(runtime.starts).toBe(3);
    // the runtime started ahead was closed before the room's own started (then the room's turn closed its own, as any turn)
    expect(runtime.closes).toBe(closes + 2);
    expect(runtime.inputs).toEqual(['Hello.', 'From the room.']);
    expect(h.managed.custody.get(s.id)).toMatchObject({ actionId: sent.id, submitted: true });
  });

  it('a conversation whose configuration changed while it waited is not used: the send starts its own', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const warmId = h.managed.custody.get(s.id)!.actionId;
    h.managed.configure(s.id, s.configVersion, { ...s.config, effort: 'high' });
    const answer = await send(h, s.id, 'With the new effort.');
    expect(answer.json.id).not.toBe(warmId);
    await waitFor(() => (runtime.inputs.length === 2 ? true : undefined));
    expect(runtime.starts).toBe(3);
  });

  it('anything fixed at a start that differs at the send (here the app\'s tools) ends it with nothing sent, and the send starts again on its own (WARM_CHANGED)', async () => {
    const tool = (name: string): HostTools => ({ specs: [{ name, description: `The ${name} tool.`, input: z.object({}) }], call: async () => ({ text: 'ok', success: true }) });
    let tools = tool('first_tool');
    const runtime = new Scripted(), h = app(runtime, undefined, { hostTools: () => tools });
    const s = await established(h);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const warmId = h.managed.custody.get(s.id)!.actionId;
    tools = tool('second_tool');
    const answer = await send(h, s.id, 'Only once.');
    expect(answer.json.id).toBe(warmId);
    const action = await waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === warmId); return a?.delivery === 'acknowledged' && h.managed.custody.get(s.id)?.state === 'released' ? a : undefined; });
    // the runtime started ahead got nothing; the send started its own and was delivered once
    expect(runtime.starts).toBe(3);
    expect(runtime.inputs).toEqual(['Hello.', 'Only once.']);
    expect(h.managed.snapshot(s.id).events.some((e) => e.kind === 'diagnostic' && /no longer matched what the send needs/.test(e.text))).toBe(true);
    expect(action.generation).not.toBe(undefined);
  });

  it('the comparison covers what a runtime is started with and not the message', () => {
    const spec = (over: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: 'a'.repeat(32), actionId: 'b', generation: 'g', cwd: 'C:\\work', config: { model: 'm', policy: 'review' }, text: '', ...over });
    expect(warmSpecKey(spec({ text: 'hello' }))).toBe(warmSpecKey(spec()));
    expect(warmSpecKey(spec({ config: { model: 'other', policy: 'review' } }))).not.toBe(warmSpecKey(spec()));
    expect(warmSpecKey(spec({ attachmentRoots: ['C:\\files'] }))).not.toBe(warmSpecKey(spec()));
    expect(warmSpecKey(spec({ vaultRead: { path: 'C:\\vault' } }))).not.toBe(warmSpecKey(spec()));
    expect(warmSpecKey(spec({ mcpServers: { a: { type: 'stdio', command: 'x', args: [] } as never } }))).not.toBe(warmSpecKey(spec()));
  });
});

describe('a restart with it alive ends it and puts its custody back', () => {
  it('its recorded process is looked at by its exact identity and ended, its record released as never submitted, and the session\'s own record put back', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    const warmRecord = structuredClone(h.managed.custody.get(s.id)!);
    // the service stops without its Quit (a crash): its custody authority goes with it, the record stays on disk
    h.managed.detachForQuit(false);
    const looked: Array<{ pid: number; end?: boolean }> = [];
    const next = new ManagedSessions({ ...h.deps, inspectProcess: async (pid: number, _expected: unknown, end?: boolean) => { looked.push({ pid, end }); return { state: 'gone' as const }; } } as never);
    cleanup.push(async () => { await next.shutdown(); next.detachForQuit(false); });
    await waitFor(() => (next.custody.get(s.id)?.actionId === prior.actionId ? true : undefined));
    expect(next.custody.get(s.id)).toEqual(prior);
    expect(looked).toEqual([{ pid: warmRecord.processes[0]!.pid, end: true }]);
    // and the conversation takes a send as before
    const after = await next.send(s.id, { idempotencyKey: randomUUID(), text: 'After the restart.' }, { answer: 'recorded' });
    await waitFor(() => (next.custody.get(s.id)?.actionId === after.id && next.custody.get(s.id)?.state === 'released' ? true : undefined));
  });

  it('one already released when the service stops is put back as it starts; pairing reads a warm record whose send carries its generation as that send\'s', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h);
    const prior = structuredClone(h.managed.custody.get(s.id)!);
    await h.managed.warmUp(s.id); await ready(h, s.id);
    h.managed.detachForQuit(false);
    const file = path.join(h.ctx.orchestration.store.dir, 'custody.json'), ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    const record = ledger.records.find((r: { sessionId: string }) => r.sessionId === s.id);
    // pairing: unadopted it is warm; once a send carries its generation (a crash between the send's write and custody's)
    // it is that send's, matched as any other
    const session = h.ctx.orchestration.store.state.managed.sessions.find((x) => x.id === s.id)!;
    expect(custodyPairing(session, h.ctx.orchestration.store.state.managed.actions, record)).toBe('warm');
    const adopted = [...h.ctx.orchestration.store.state.managed.actions, { ...h.ctx.orchestration.store.state.managed.actions.at(-1)!, id: record.actionId, generation: record.generation, delivery: 'transmitting' as const }];
    expect(custodyPairing({ ...session, binding: { ...session.binding, generation: record.generation }, activeAction: record.actionId }, adopted, record)).toBe('matched');
    record.state = 'released'; for (const p of record.processes) p.observed = 'gone';
    fs.writeFileSync(file, JSON.stringify(ledger));
    const next = new ManagedSessions({ ...h.deps } as never);
    cleanup.push(async () => { await next.shutdown(); next.detachForQuit(false); });
    expect(next.custody.get(s.id)).toEqual(prior);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).records.find((r: { sessionId: string }) => r.sessionId === s.id)).toEqual(prior);
  });
});

/** Every runtime, with its real adapter and its stand-in: started ahead, adopted with no start of its own; started ahead
 * and released, leaving nothing; Grok stays cold, with why. */
type Case = { name: string; provider: Backend; access: AccessMode; spawns: boolean; local?: 'strata' | 'hermes'; role?: 'review' | 'edit'; make(root: string, dataDir: string): { adapter: RuntimeAdapter; model: string; inputs(): number; opened?(): number } };
const fixtureBin = (script: string) => ({ path: process.execPath, prefixArgs: [script], needsShell: false });
const AGY = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, args = process.argv.slice(2);
const log = (x) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\\n');
if (args[0] === '--version') { process.stdout.write('1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
log({ args });
const id = 'c0ffee00-1111-4222-8333-444455556666', out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } });
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; log({ input }); out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'done' } }); out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done' } }); });
`;
const CASES: Case[] = [
  { name: 'Claude', provider: 'claude', access: 'restricted', spawns: true, role: 'edit', make: (root) => {
    const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    return { adapter: new ClaudeManagedAdapter(fixtureBin(runtimeFixture(root, 'claude')), env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }), model: 'fixture-model', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.type === 'user' && c.message?.role === 'user' && !Array.isArray(c.message?.content)).length };
  } },
  { name: 'Codex', provider: 'codex', access: 'standard', spawns: true, make: (root) => {
    const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const calls = () => lines(path.join(root, 'calls.jsonl'));
    return { adapter: new CodexManagedAdapter(fixtureBin(runtimeFixture(root, 'codex')), env, { account: 'chatgpt', modelProvider: 'openai' }), model: 'fixture-model', inputs: () => calls().filter((c) => c.method === 'turn/start').length, opened: () => calls().filter((c) => c.method === 'thread/start' || c.method === 'thread/resume').length };
  } },
  { name: 'Gemini (agy)', provider: 'antigravity', access: 'standard', spawns: true, make: (root) => {
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify({ permissions: { deny: ['write_file(.git/)', ...NEBULA_DENY] } }));
    const script = path.join(root, 'agy-stand-in.cjs'); fs.writeFileSync(script, AGY);
    return { adapter: new AntigravityManagedAdapter(fixtureBin(script), paths, { ...process.env, AOS_FIXTURE_ROOT: root }), model: 'gemini-fixture-high', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.input).length };
  } },
  { name: 'Local · Strata', provider: 'local', local: 'strata', access: 'restricted', spawns: false, make: (_root, dataDir) => {
    const before = standin.requests.length, chats = () => standin.requests.slice(before).filter((r) => r.path.includes('chat'));
    return { adapter: new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir }), model: `strata:${STANDIN_MODEL}`, inputs: () => chats().length };
  } },
  { name: 'Local · Hermes', provider: 'local', local: 'hermes', access: 'standard', spawns: true, make: (root, dataDir) => ({ adapter: new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir, hermes: { bin: fixtureBin(path.join(FIXTURES, 'fake-hermes.cjs')), modelUrl: 'http://192.168.1.50:8080/v1', env: { ...process.env, AOS_FIXTURE_ROOT: root, AOS_HERMES_MODE: 'ok' } } }), model: 'hermes:default', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.prompt !== undefined).length }) },
];

describe('every runtime that may be started ahead: adopted with no start of its own, or released leaving nothing (stand-ins)', () => {
  // the owner's setting pinned for each case, whatever the default for a first install is: on for every runtime, and off once
  // (Codex), so a change of SPAWN_STARTER_DEFAULT changes nothing these cover
  for (const c of CASES) for (const starter of c.provider === 'codex' ? [true, false] : [true]) it(`${c.name}${starter ? '' : ', the starter off'}`, async () => {
    const root = tmpDir('aos-warm-'), stand = { current: undefined as ReturnType<Case['make']> | undefined };
    const starts = { n: 0 };
    const h = app({ id: 'warm-runtime', start: (spec, sink) => { starts.n++; return stand.current!.adapter.start(spec, sink); }, preflight: (spec) => stand.current!.adapter.preflight?.(spec) ?? Promise.resolve() });
    h.ctx.store.mutate((s) => { s.preferences.spawnStarter = starter; });
    stand.current = c.make(root, h.config.dataDir);
    const net = permissionOptions(c.provider, c.access).network.find((x) => x.available && x.value === 'on');
    const config: Partial<ManagedConfig> = { model: stand.current.model, role: c.role ?? 'review', policy: c.role === 'edit' ? 'workspace' : 'review', access: c.access, ...(net && c.provider !== 'codex' && c.provider !== 'claude' ? { network: 'on' } : {}), ...(c.local === 'hermes' ? { localRuntime: 'hermes' } : {}) };
    const s = await established(h, c.provider, config);
    expect(stand.current.inputs()).toBe(1);
    const opened = stand.current.opened?.() ?? 0;
    // the runtime started ahead is started by the job broker, off the service's thread, when the starter serves it
    const brokerStarts = vi.spyOn(runtimeJobs, 'startRuntime');
    // started ahead: ready, nothing given to it, its process recorded before any input; Codex has not started its thread
    expect(await h.managed.warmUp(s.id)).toEqual({ state: 'starting' });
    await waitFor(() => (h.managed.warmState(s.id) === 'ready' ? true : undefined), 60_000);
    const warmRecord = structuredClone(h.managed.custody.get(s.id)!);
    expect(warmRecord).toMatchObject({ submitted: false, access: 'read' });
    if (c.spawns) expect(warmRecord.processes.length).toBeGreaterThan(0);
    // the switch and the owner's setting, pinned above, decide it
    expect(brokerStarts.mock.calls.length > 0).toBe(c.spawns && process.platform === 'win32' && starterOn() && starter && STARTER.has(c.provider as StarterRuntime));
    brokerStarts.mockRestore();
    expect(stand.current.inputs()).toBe(1);
    expect(stand.current.opened?.() ?? 0).toBe(opened);
    expect(starts.n).toBe(2);
    const answer = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Warm question.' }, { answer: 'recorded' });
    expect(answer.id).toBe(warmRecord.actionId);
    const action = await settle(h, s.id, answer.id);
    expect(action.terminalResult?.state).toBe('finished');
    // no start of its own: the same process received the message
    expect(starts.n).toBe(2);
    expect(stand.current.inputs()).toBe(2);
    if (c.spawns) expect(h.managed.custody.get(s.id)!.processes.map((p) => p.pid)).toEqual(warmRecord.processes.map((p) => p.pid));
    // started ahead and released: its process ended and its exit observed, the session's own record back, nothing given
    const prior = structuredClone(h.managed.custody.get(s.id)!);
    await h.managed.warmUp(s.id);
    await waitFor(() => (h.managed.warmState(s.id) === 'ready' ? true : undefined), 60_000);
    const unused = structuredClone(h.managed.custody.get(s.id)!);
    await h.managed.coolDown(s.id);
    await waitFor(() => (h.managed.warmState(s.id) === undefined && !h.managed.custody.get(s.id)?.warm ? true : undefined), 30_000);
    expect(h.managed.custody.get(s.id)).toEqual(prior);
    expect(stand.current.inputs()).toBe(2);
    if (c.spawns) for (const p of unused.processes) await waitFor(() => !alive(p.pid) || undefined, 10_000);
  }, 180_000);

  it('Grok stays cold and says why', async () => {
    const runtime = new Scripted(), h = app(runtime);
    const s = await established(h, 'grok');
    const answer = await h.managed.warmUp(s.id);
    expect(answer.state).toBe('cold');
    expect(answer.reason).toMatch(/^Grok is started when you send/);
    expect(runtime.starts).toBe(1);
  });
});

describe('a runtime started ahead says which way its process started (spawn package follow-up, 2026-11-13)', () => {
  it.runIf(process.platform === 'win32' && starterOn())('Codex: the send that adopts it has the word on its Start timing line; a starter that could not be started is said once, on that send', async () => {
    const codex = CASES.find((c) => c.provider === 'codex')!;
    for (const fallback of [false, true]) {
      const root = tmpDir('aos-warm-via-'), stand = { current: undefined as ReturnType<Case['make']> | undefined };
      const h = app({ id: 'warm-via', start: (spec, sink) => stand.current!.adapter.start(spec, sink), preflight: (spec) => stand.current!.adapter.preflight?.(spec) ?? Promise.resolve() });
      // about the starter: the owner's setting is on here, whatever the default for a first install is
      h.ctx.store.mutate((s) => { s.preferences.spawnStarter = true; });
      stand.current = codex.make(root, h.config.dataDir);
      const s = await established(h, 'codex', { model: stand.current.model, role: 'review', policy: 'review', access: codex.access });
      // the starter could not be started for the runtime started ahead: Node's spawn starts it (runtime-starter.ts fallBack)
      const unavailable = fallback ? vi.spyOn(runtimeJobs, 'startRuntime').mockResolvedValue({ result: 'failed', stage: 'unavailable', code: -1, retry: true }) : undefined;
      try {
        expect(await h.managed.warmUp(s.id)).toEqual({ state: 'starting' });
        await waitFor(() => (h.managed.warmState(s.id) === 'ready' ? true : undefined), 60_000);
      } finally { unavailable?.mockRestore(); }
      const answer = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Warm question.' }, { answer: 'recorded' });
      const action = await settle(h, s.id, answer.id);
      const via = fallback ? 'spawn' : 'starter', other = fallback ? 'starter' : 'spawn';
      expect(action.timing?.[via], via).toEqual(expect.any(Number));
      expect(action.timing).not.toHaveProperty(other);
      expect(timingLine(action.timing)).toMatch(new RegExp(`; runtime started ahead of the send, [^;]+; runtime process: ${via};`));
      expect(h.managed.snapshot(s.id).events.filter((e) => e.text === SPAWN_FALLBACK_LINE).map((e) => e.actionId)).toEqual(fallback ? [answer.id] : []);
    }
  }, 240_000);
});

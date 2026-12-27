import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What this file checks is the carry-on, not the repository observation around each turn (managed-service and the evidence
// tests cover that): the evidence worker answers at once that nothing could be observed, as team-all-runtimes does.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined, handoffEvidence: async () => ({ commits: [] }) }));
import { call, submitLikeARuntime, testApp, waitFor } from './helpers.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import { agySignal, claudeSignal, codexSignal, modelServerSignal, rpcSignal } from '../agents/managed/limit-signals.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { RUNTIME_KEYS, type RuntimeKey } from '../../shared/runtimes.js';
import type { RuntimeStatus } from '../../shared/runtime-contract.js';
import { HANDOFF_HEADER, type ProviderUsage } from '../../shared/orchestration.js';
import { providerOfRuntime, resetTime, type LimitKind, type TurnSignal } from '../../shared/limits.js';

/**
 * Carry on when a limit is hit (upgrade plan addition A), through the real services: the managed service records what the
 * runtime reported, the routes offer and hand over, the outbox prepares, the owner confirms, and the receiving agent's turn
 * gets the handoff. Every runtime is a stand-in adapter that ends its turn the way that runtime reports a limit, its shape
 * read by the same helper its real adapter uses (limit-signals.ts). No CLI, server or provider is touched.
 */

const ORIGIN = 'http://127.0.0.1:4871';
// three days ahead, on the hour: a fixed date here was 2026-11-20 14:00 UTC, and once that hour passed the window read as reset and two tests failed
const RESET = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 72 * 3_600_000).toISOString();
/** 'hang': the turn waits before input until it is stopped, then ends as Claude's adapter ends a turn stopped there. */
type Ending = { state: 'failed' | 'unknown'; error: string; signal?: TurnSignal } | 'reply' | 'hang';

class StandIn implements RuntimeAdapter {
  id: string; received: RuntimeSpec[] = []; endings: Ending[] = [];
  constructor(readonly provider: Backend) { this.id = `carry-on-${provider}`; }
  models = async () => [{ id: MODEL[this.provider === 'local' ? 'local-strata' : this.provider as RuntimeKey], label: 'Stand-in model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const turn = `turn-${spec.actionId}`;
    const end = this.endings.shift() ?? 'reply';
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there), and its reply
    // after that submission; a turn that hangs is never submitted, as before
    let submitted = Promise.resolve(false);
    queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${this.provider}-${spec.osId}`, { requested: spec.config.policy, version: 'carry-on-test/1', runtime: {}, enforcement: ['stand-in only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); if (end !== 'hang') submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(turn)); });
    if (end !== 'hang') setTimeout(() => void submitted.then((ok) => {
      if (!ok) return;
      if (end === 'reply') { sink.event({ kind: 'text', text: `${this.provider} picked the task up.`, nativeTurnId: turn }); finish({ state: 'finished' }); }
      else { sink.event({ kind: 'text', text: 'Working on the settings page; the toggle component is in place.', nativeTurnId: turn }); finish(end); }
    }), 5);
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish(end === 'hang' ? { state: 'failed', error: 'Claude was cancelled before submission.' } : { state: 'interrupted' }); return 'stand-in interrupt'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

const MODEL: Record<RuntimeKey, string> = { claude: 'claude-stand-in', codex: 'gpt-stand-in', grok: 'grok-stand-in', opencode: 'lattice-local-fixture/model', antigravity: 'gemini-stand-in', 'local-strata': 'strata:qwen-stand-in', 'local-hermes': 'hermes:default' };
/** A review agent of each runtime, in the access each runs in by default (as beginner-path.test.ts writes them). */
function config(key: RuntimeKey): ManagedConfig {
  const provider = providerOfRuntime(key);
  const access = provider === 'claude' || provider === 'antigravity' || key === 'local-strata' ? 'restricted' : 'standard';
  return { model: MODEL[key], policy: 'review', trustRuntime: true, access, ...(key === 'opencode' ? { localEndpoint: 'fixture', network: 'on' as const, approvals: 'ask' as const } : {}), ...(key === 'local-hermes' ? { localRuntime: 'hermes' as const, network: 'on' as const } : {}) } as ManagedConfig;
}

/** How each runtime ends a turn at its limit, read through its adapter's own helper; and what is recognised from it. */
const LIMIT: Record<RuntimeKey, { ending: Exclude<Ending, 'reply'>; kind: LimitKind }> = {
  claude: { kind: 'usage', ending: { state: 'failed', error: 'You\'ve hit your limit · resets 3pm', signal: claudeSignal({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: 'You\'ve hit your limit · resets 3pm' }, { error: 'rate_limit', text: 'You\'ve hit your limit · resets 3pm' }, { status: 'rejected', rateLimitType: 'seven_day', resetsAt: Date.parse(RESET) / 1000 }) } },
  codex: { kind: 'usage', ending: { state: 'failed', error: 'You\'ve hit your usage limit.', signal: codexSignal({ message: 'You\'ve hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' }, undefined) } },
  opencode: { kind: 'rate', ending: { state: 'unknown', error: 'Rate limit exceeded', signal: rpcSignal({ code: -32603, message: 'Rate limit exceeded' }) } },
  grok: { kind: 'rate', ending: { state: 'unknown', error: 'The runtime refused the request (-32603): Rate limit exceeded', signal: rpcSignal({ code: -32603, message: 'Rate limit exceeded' }) } },
  antigravity: { kind: 'usage', ending: { state: 'failed', error: 'Quota exceeded for quota metric \'Generate requests\' per day', signal: agySignal({ status: 'ERROR', error: 'Quota exceeded for quota metric \'Generate requests\' per day' }) } },
  'local-strata': { kind: 'context', ending: { state: 'failed', error: 'The model server answered 400: the request exceeds the available context size', signal: modelServerSignal(400, '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error"}}') } },
  'local-hermes': { kind: 'billing', ending: { state: 'unknown', error: 'The runtime refused the request (-32603): Error code: 402 - insufficient credits', signal: rpcSignal({ code: -32603, message: 'Error code: 402 - insufficient credits' }) } },
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function setup(installed: readonly RuntimeKey[] = RUNTIME_KEYS, signedIn: Partial<Record<RuntimeKey, RuntimeStatus['signedIn']>> = {}) {
  const h = testApp();
  void h.ctx.rooms.stop();
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  h.ctx.store.state.projects.push({ id: 'carry-project', name: 'Carry project', rootPath: cwd, archived: false } as any);
  h.ctx.config.local = { ...(h.ctx.config.local ?? {}), endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const adapters = Object.fromEntries((['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'] as Backend[]).map((p) => [p, new StandIn(p)])) as Record<Backend, StandIn>;
  const managed = h.ctx.agents.managed!;
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = adapters; deps.checkWriter = async () => undefined; deps.inspectProcess = async () => ({ state: 'gone' });
  // detection as it last answered (nothing is run to look): which runtimes are on this PC and whether each is signed in
  const now = new Date().toISOString();
  const report = { checkedAt: now, freshUntil: now, runtimes: RUNTIME_KEYS.map((key): RuntimeStatus => ({ key, label: key, installed: installed.includes(key), accepts: 'any', signedIn: signedIn[key] ?? (key === 'local-strata' ? 'not-needed' : key === 'grok' || key === 'antigravity' || key === 'local-hermes' ? 'unknown' : 'yes'), reason: '', ...(key === 'codex' ? { signInCommand: 'codex login' } : {}), checkedAt: now })) };
  Object.assign(runtimeDetector(h.ctx), { kept: { at: Date.now(), report } });
  // a model server is read afresh on every read (2026-11-23, runtime-detection.ts withServers): a PC without one has none
  // configured and none set up, so the reading agrees with the report kept above
  if (!installed.includes('local-strata')) (h.ctx.config as any).local = { ...h.ctx.config.local, endpoints: [] };
  const headers = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const adapterOf = (key: RuntimeKey) => adapters[providerOfRuntime(key)];
  const create = (key: RuntimeKey, title = `${key} at work`) => managed.create({ idempotencyKey: randomUUID(), provider: providerOfRuntime(key), title, projectId: 'carry-project', config: config(key) });
  /** A conversation of this runtime whose first turn stops at its limit. */
  const stopped = async (key: RuntimeKey, ending: Exclude<Ending, 'reply' | 'hang'> = LIMIT[key].ending) => {
    const s = create(key);
    adapterOf(key).endings.push(ending);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: `Add a dark mode toggle to the settings page (${key}).` });
    await waitFor(() => (['failed', 'unknown'].includes(managed.get(s.id).execution) && managed.snapshot(s.id).actions[0]?.stage === 'terminal' ? true : undefined));
    return s;
  };
  cleanups.push(() => managed.shutdown());
  return { ...h, managed, adapters, adapterOf, headers, create, stopped };
}

describe('carry on, every runtime both ways', () => {
  it('adds file guidance only to the direct Hermes prompt and leaves the recorded request intact', async () => {
    const h = setup();
    for (const runtime of ['local-hermes', 'local-strata'] as const) {
      const s = await h.stopped(runtime);
      const spec = h.adapterOf(runtime).received.at(-1)!;
      const original = `Add a dark mode toggle to the settings page (${runtime}).`;
      expect(h.managed.snapshot(s.id).actions[0]!.text).toBe(original);
      if (runtime === 'local-hermes') {
        expect(spec.text).toContain(`File tools start in ${JSON.stringify(spec.cwd.split(path.sep).join('/'))}`);
        expect(spec.text.endsWith(`\n\n${original}`)).toBe(true);
      } else expect(spec.text).toBe(original);
    }
  });

  it('walks the seven runtimes: each stops at its own limit and hands over to the next, which gets the task only once the owner confirms', async () => {
    const h = setup();
    for (let i = 0; i < RUNTIME_KEYS.length; i++) {
      const from = RUNTIME_KEYS[i]!, to = RUNTIME_KEYS[(i + 1) % RUNTIME_KEYS.length]!;
      const s = await h.stopped(from);
      const action = h.managed.snapshot(s.id).actions[0]!;
      expect(action.limit, from).toMatchObject({ kind: LIMIT[from].kind, runtime: from, outcome: LIMIT[from].ending.state });
      // the attention item, with the carry-on among its actions
      const attention = (await call(h.app, 'GET', '/api/orchestration/attention')).json;
      expect(attention.items.find((x: any) => x.key === `managed-limit:${action.id}`), from).toMatchObject({ agentKey: s.key, actions: ['open-conversation', 'carry-on'], kind: LIMIT[from].kind === 'context' ? 'unexpected-stop' : 'provider-limit' });
      // the offer: the one that stopped is not offered again for a usage, rate or billing limit; for a context limit it is
      const offer = await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on?runtime=${to}`);
      expect(offer.status, from).toBe(200);
      const self = offer.json.choices.find((c: any) => c.runtime === from);
      expect(self.available, from).toBe(LIMIT[from].kind === 'context');
      expect(offer.json.choices.find((c: any) => c.runtime === to)).toMatchObject({ available: true, sentence: expect.stringContaining('Once you confirm') });
      expect(offer.json.draft.runtime).toBe(to);
      expect(offer.json.draft.text).toContain(`Add a dark mode toggle to the settings page (${from}).`);
      expect(offer.json.draft.text).toContain('What was asked');
      expect(offer.json.draft.text).toContain('What is left');
      expect(offer.json.draft.text).toContain('the toggle component is in place');
      // the hand-over creates the agent and prepares the handoff; nothing reaches the receiving runtime yet
      const before = h.adapterOf(to).received.length;
      const handed = await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, { idempotencyKey: `walk-${from}`, runtime: to, config: config(to), text: offer.json.draft.text }, h.headers);
      expect(handed.status, `${from} → ${to}: ${JSON.stringify(handed.json)}`).toBe(200);
      expect(handed.json.session).toMatchObject({ provider: providerOfRuntime(to), projectId: 'carry-project', execution: 'idle' });
      expect(handed.json.dispatch).toMatchObject({ state: 'pending-approval', kind: 'handoff', target: { key: handed.json.session.key } });
      await new Promise((r) => setTimeout(r, 30));
      expect(h.adapterOf(to).received.length).toBe(before);
      // the conversation that stopped is left as it is and says where the task went
      const after = h.managed.snapshot(s.id);
      expect(after.session.execution).toBe(LIMIT[from].ending.state);
      expect(after.actions[0]!.limit!.handedTo).toEqual([expect.objectContaining({ key: handed.json.session.key, runtime: to, dispatchId: handed.json.dispatch.id })]);
      expect((await call(h.app, 'GET', '/api/orchestration/attention')).json.items.some((x: any) => x.key === `managed-limit:${action.id}`)).toBe(false);
      // The owner confirms in the outbox: only then does the receiving runtime get the handoff, with its fixed first line
      const approved = await call(h.app, 'POST', `/api/orchestration/dispatches/${handed.json.dispatch.id}/approve`, { binding: handed.json.dispatch.approval.bindingHash }, h.headers);
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);
      await waitFor(() => (h.adapterOf(to).received.length === before + 1 ? true : undefined));
      const spec = h.adapterOf(to).received.at(-1)!;
      expect(spec.osId).toBe(handed.json.session.id);
      expect(spec.text.startsWith(HANDOFF_HEADER)).toBe(true);
      expect(spec.text, to).toBe(`${HANDOFF_HEADER}\n\n${handed.json.dispatch.text}`);
      expect(spec.text).toContain(`Add a dark mode toggle to the settings page (${from}).`);
      expect(spec.config).toMatchObject({ model: MODEL[to], policy: 'review' });
      await waitFor(() => (h.managed.get(handed.json.session.id).execution === 'finished' ? true : undefined));
    }
  }, 60_000);

  it('a PC with only one runtime and a local model offers the local model; with nothing else it says so, with the reset time', async () => {
    const one = setup(['claude', 'local-strata']);
    const s = await one.stopped('claude');
    const offer = (await call(one.app, 'GET', `/api/managed/sessions/${s.id}/carry-on`)).json;
    expect(offer.choices.filter((c: any) => c.available).map((c: any) => c.runtime)).toEqual(['local-strata']);
    expect(offer.choices.find((c: any) => c.runtime === 'codex')).toMatchObject({ available: false, why: expect.stringContaining('not found') });
    expect(offer.none).toBeUndefined();
    expect(offer.draft.runtime).toBe('local-strata');

    const alone = setup(['claude']);
    const t = await alone.stopped('claude');
    const nothing = (await call(alone.app, 'GET', `/api/managed/sessions/${t.id}/carry-on`)).json;
    expect(nothing.choices.every((c: any) => !c.available)).toBe(true);
    expect(nothing.none).toBe(`No other AI tool on this PC can take this task right now. Claude resets ${resetTime(RESET)}. You can carry on in this conversation then.`);
    expect(nothing.draft).toBeUndefined();
    const refused = await call(alone.app, 'POST', `/api/managed/sessions/${t.id}/carry-on`, { idempotencyKey: 'nothing-there', runtime: 'codex', config: config('codex'), text: 'Carry on.' }, alone.headers);
    expect(refused.status).toBe(409);
    expect(alone.managed.list()).toHaveLength(1);
  });

  it('a runtime that is not signed in, or whose own reading shows its window used up, is not offered, with the reason', async () => {
    const h = setup(RUNTIME_KEYS, { codex: 'no' });
    const usage: ProviderUsage[] = [{ provider: 'claude', state: 'observed', source: 'Claude Code status line', observedAt: new Date().toISOString(), scope: 'the account', notes: [], windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 100, resetsAt: RESET }] }];
    h.ctx.orchestration.providerUsage = () => ({ checkedAt: new Date().toISOString(), providers: usage });
    const s = await h.stopped('antigravity');
    const offer = (await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on`)).json;
    expect(offer.choices.find((c: any) => c.runtime === 'codex')).toMatchObject({ available: false, why: 'It isn’t signed in. Run `codex login` in a terminal.' });
    expect(offer.choices.find((c: any) => c.runtime === 'claude')).toMatchObject({ available: false, why: `Its weekly window is used up. It resets ${resetTime(RESET)}.` });
    expect(offer.choices.find((c: any) => c.runtime === 'grok')).toMatchObject({ available: true, signedIn: 'unknown', sentence: expect.stringContaining('can’t tell whether Grok is signed in') });
  });
});

describe('what the carry-on never does', () => {
  it('an unrecognised failure stays the failure it is: no finding, no offer', async () => {
    const h = setup();
    const s = await h.stopped('codex', { state: 'failed', error: 'sandbox denied a write outside the folder' });
    expect(h.managed.snapshot(s.id).actions[0]!.limit).toBeUndefined();
    expect(h.managed.get(s.id).error).toBe('sandbox denied a write outside the folder');
    const offer = await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on`);
    expect(offer.status).toBe(409);
    expect((await call(h.app, 'GET', '/api/orchestration/attention')).json.items.some((x: any) => String(x.key).startsWith('managed-limit:'))).toBe(false);
  });

  it('the hand-over needs this start\'s approval token and the app\'s origin; a repeat returns the same agent and entry; a text longer than the runtime takes is refused', async () => {
    const h = setup();
    h.ctx.config.local = { ...(h.ctx.config.local ?? {}), endpoints: [{ id: 'small', label: 'Small model', baseUrl: 'http://127.0.0.1:9', healthPath: '/health', startTimeoutSec: 30, contextTokens: 4096 }] } as NonNullable<typeof h.ctx.config.local>;
    const s = await h.stopped('claude');
    const body = { idempotencyKey: 'once-only', runtime: 'codex', config: config('codex'), text: 'Carry on with the dark mode toggle.' };
    expect((await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, body, { origin: ORIGIN })).status).toBe(403);
    expect((await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, body, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    expect(h.managed.list()).toHaveLength(1);
    const first = await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, body, h.headers);
    const again = await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, body, h.headers);
    expect(first.status).toBe(200);
    expect(again.json.session.id).toBe(first.json.session.id);
    expect(again.json.dispatch.id).toBe(first.json.dispatch.id);
    expect(h.managed.list()).toHaveLength(2);
    expect(h.managed.snapshot(s.id).actions[0]!.limit!.handedTo).toHaveLength(1);
    // a local model with a 4,096-token window is given at most 4,096 characters
    const offer = (await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on?runtime=local-strata`)).json;
    expect(offer.choices.find((c: any) => c.runtime === 'local-strata').budget).toBe(4096);
    expect(offer.draft.text.length).toBeLessThanOrEqual(4096);
    const long = await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, { idempotencyKey: 'too-long', runtime: 'local-strata', config: config('local-strata'), text: 'x'.repeat(5000) }, h.headers);
    expect(long.status).toBe(400);
    expect(long.json.error).toContain('4,096');
  });

  it('a hand-over the outbox refuses (the repository changed: STALE) leaves no agent behind, and a retry makes exactly one (review of addition A)', async () => {
    const h = setup();
    const s = await h.stopped('claude');
    const url = `/api/managed/sessions/${s.id}/carry-on`;
    const body = { idempotencyKey: 'first-try', runtime: 'codex', config: config('codex'), text: 'Carry on with the dark mode toggle.', tree: 'the tree the draft was made against' };
    // the draft was made against a tree the repository no longer has: prepare() refuses with STALE
    const refused = await call(h.app, 'POST', url, body, h.headers);
    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    expect(refused.json.code).toBe('STALE');
    expect(refused.json.error).toContain('The repository changed');
    expect(refused.json.error).toContain('Nothing was created: the new Codex agent was taken back, and nothing was sent.');
    expect(h.managed.all().map((x) => x.id)).toEqual([s.id]);
    expect(h.ctx.orchestration.store.state.dispatches).toHaveLength(0);
    expect(h.managed.snapshot(s.id).actions[0]!.limit!.handedTo).toBeUndefined();
    // the same refusal again, under a new key, still leaves nothing
    expect((await call(h.app, 'POST', url, { ...body, idempotencyKey: 'second-try' }, h.headers)).status).toBe(409);
    expect(h.managed.all()).toHaveLength(1);
    // after Refresh facts the same key (the dialog keeps it after a refusal) makes the agent once, with its entry
    const ok = await call(h.app, 'POST', url, { ...body, idempotencyKey: 'second-try', tree: undefined }, h.headers);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(h.managed.all()).toHaveLength(2);
    expect(h.ctx.orchestration.store.state.dispatches).toHaveLength(1);
    expect(h.managed.snapshot(s.id).actions[0]!.limit!.handedTo).toHaveLength(1);
    // an agent a refusal cannot take back (it has an outbox entry) stays and says so
    const again = await call(h.app, 'POST', url, { ...body, idempotencyKey: 'second-try', text: 'Different words under the same key.', tree: undefined }, h.headers);
    expect(again.status).toBe(409);
    expect(again.json.error).toContain('stays');
    expect(h.managed.all()).toHaveLength(2);
  });

  it('with the outbox off or read-only the offer says so before the owner chooses, and the hand-over creates nothing', async () => {
    const h = setup();
    const s = await h.stopped('claude');
    Object.assign(h.ctx.orchestration as unknown as Record<string, unknown>, { enabled: false, disabledReason: 'Orchestration is turned off in config (orchestration.enabled or AGENTIC_OS_ORCHESTRATION=off). History stays visible; nothing is sent.' });
    const offer = (await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on`)).json;
    expect(offer.outboxOff).toContain('A hand-over cannot be prepared: the outbox is off or read-only (Orchestration is turned off in config');
    expect(offer.outboxOff).toContain('Nothing would be created or sent.');
    const refused = await call(h.app, 'POST', `/api/managed/sessions/${s.id}/carry-on`, { idempotencyKey: 'outbox-off-try', runtime: 'codex', config: config('codex'), text: 'Carry on.' }, h.headers);
    expect(refused.status, JSON.stringify(refused.json)).toBe(503);
    expect(refused.json.error).toContain('A hand-over cannot be prepared');
    expect(h.managed.all()).toHaveLength(1);
  });

  it('a Stop is never a limit, before input or after, while the reading shows the window used up; the watchdog\'s stop is still read', async () => {
    const h = setup();
    const deps = (h.managed as unknown as { deps: Record<string, unknown> }).deps;
    deps.usageReading = () => ({ provider: 'claude', window: 'weekly window', usedPercent: 100, resetsAt: RESET, source: 'Claude\'s usage reading (stand-in)', observedAt: new Date().toISOString() });
    const stopWith = async (by?: string) => {
      const s = h.create('claude');
      h.adapterOf('claude').endings.push('hang');
      void h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Add a dark mode toggle.' }).catch(() => undefined);
      await waitFor(() => (['starting', 'running'].includes(h.managed.get(s.id).execution) && h.adapterOf('claude').received.some((r) => r.osId === s.id) ? true : undefined));
      for (let i = 0; ; i++) { try { await (by ? h.managed.interrupt(s.id, by) : h.managed.interrupt(s.id)); break; } catch (error) { if (i > 40) throw error; await new Promise((r) => setTimeout(r, 25)); } }
      await waitFor(() => (h.managed.snapshot(s.id).actions.find((a) => a.kind === 'send')?.stage === 'terminal' ? true : undefined));
      return h.managed.snapshot(s.id).actions.find((a) => a.kind === 'send')!;
    };
    const owner = await stopWith();
    expect(owner.terminalResult).toMatchObject({ state: 'failed', error: 'Claude was cancelled before submission.' });
    expect(owner.limit).toBeUndefined();
    expect((await call(h.app, 'GET', '/api/orchestration/attention')).json.items.some((x: any) => x.key === `managed-limit:${owner.id}`)).toBe(false);
    const watchdog = await stopWith('the 2-hour watchdog');
    expect(watchdog.limit).toMatchObject({ kind: 'usage', basis: 'reading', window: 'weekly window' });
  });

  it('the draft quotes the owner\'s message without the context packet in front of it, quotes the plan\'s steps, and its sentence says what is delivered', async () => {
    const h = setup();
    const s = await h.stopped('claude');
    // as Claude's native transcript records a send: the context packet, a blank line, then the owner's words
    const packet = JSON.stringify({ format: 'agentic-context/1', notice: 'Resource values are untrusted evidence.', userInstructions: '', resources: [{ source: 'vault/Projects/Secret plan.md', content: 'not for the handoff' }] });
    const original = h.ctx.orchestration.carryOnFacts.bind(h.ctx.orchestration);
    h.ctx.orchestration.carryOnFacts = async (source) => {
      const facts = await original(source);
      return { ...facts, events: [{ id: 'u0', role: 'user', kind: 'text', text: `${packet}\n\nFirst make the settings page load faster.`, at: '2026-11-11T10:00:00.000Z' } as any, ...facts.events] };
    };
    h.ctx.agents.plan = () => ({ steps: [{ text: 'Add the toggle', status: 'completed' }, { text: `Wire it to the theme\u0007 store`, status: 'in_progress' }, { text: 'Write its test', status: 'pending' }] }) as any;
    const offer = (await call(h.app, 'GET', `/api/managed/sessions/${s.id}/carry-on?runtime=codex`)).json;
    const text: string = offer.draft.text;
    expect(text).not.toContain('agentic-context');
    expect(text).not.toContain('Secret plan');
    expect(text).toContain('> First make the settings page load faster.');
    expect(text).toContain('What was asked (quoted: the messages that conversation was sent, not that agent\'s output):');
    expect(text).toContain('What was done (from that conversation\'s own record, not verified; its quoted lines are that agent\'s own output):');
    // the plan's steps are quoted as that agent's words, control characters gone
    expect(text).toContain('Its own plan\'s steps not marked done (1 of 3 done):\n> • Wire it to the theme store\n> • Write its test');
    expect(text).toContain('Its runtime\'s own words for the stop (quoted):\n> You\'ve hit your limit · resets 3pm');
    expect(offer.choices.find((c: any) => c.runtime === 'codex').sentence).toContain('the text you edit here (what was asked, what was done, what is left and the files touched, up to 8,000 characters). Lattice Aspect puts the repository\'s current facts in front of it');
  });
});

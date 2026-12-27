import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, testApp, waitFor } from './helpers.js';
import { Turns, type TurnCall } from './components-fixture.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { TURN_TOOLS_HEADER } from '../agents/managed/turn-tools.js';
import { TURN_TOOLS_TOKEN_ENV } from '../agents/managed/tools-bridge.js';
import type { ComponentView } from '../../shared/components.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { isTestProviderV3Enabled } from '../native-hosts/flags.js';

// show_question and its plan flag on the runtimes no real turn has exercised (2026-11-26; docs/COMPONENTS.md "Every
// runtime"): Grok, OpenCode and Local · Hermes take the app's tools through the tool bridge, Local · Strata as its
// own function list. Here each one, on a stand-in, is handed the definition, calls it through its own channel (the bridge's
// routes; the Strata server's tool call), a record is made under that runtime, and the person's reply reaches the next turn.
// No real runtime, model or network is used.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
const PLAN = { question: 'Ship the storage change', options: [{ label: 'Add the migration' }, { label: 'Backfill old rows' }], plan: true };
const QUESTION = { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] };
const TRUSTED: ManagedConfig = { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'off', trustRuntime: true };

/** The app as composed, its managed service on the stand-in runtime for each bridge runtime (Image and video off). */
function bridgeApp() {
  const h = testApp({ modulesOff: ['local-media'] }); void h.ctx.rooms.stop();
  const managed = h.ctx.agents.managed!, turns = new Turns();
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = { grok: turns, opencode: turns, local: turns }; deps.checkWriter = async () => undefined; deps.inspectProcess = async () => ({ state: 'gone' });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const start = async (id: string, text = 'Plan the storage.') => {
    const n = turns.calls.length;
    await managed.send(id, { idempotencyKey: randomUUID(), text });
    await waitFor(() => (turns.calls.length === n + 1 ? true : undefined), 10_000);
    const c = turns.calls[n]!; await c.submitted; return c;
  };
  const finish = async (id: string, c: TurnCall) => { await c.submitted; c.finish({ state: 'finished' }); await waitFor(() => (managed.get(id).execution === 'finished' ? true : undefined), 10_000); };
  return { h, managed, turns, start, finish };
}

describe('the tool bridge runtimes: Grok, OpenCode, Local · Hermes', () => {
  // OpenCode and Hermes cannot be confined offline here, so their agents are made with the network On, as the app requires
  const runtimes: Array<[string, Backend, Partial<ManagedConfig>]> = [['Grok', 'grok', {}], ['OpenCode', 'opencode', { network: 'on' }], ['Local · Hermes', 'local', { localRuntime: 'hermes', model: 'hermes:default', network: 'on' }]];
  for (const [label, provider, extra] of runtimes) {
    it(`${label}: the definition with plan through the bridge, a question and a plan review called through it, made under ${provider}, the review delivered back`, async () => {
      const f = bridgeApp(), s = f.managed.create({ provider, idempotencyKey: randomUUID(), config: { ...TRUSTED, ...extra } as ManagedConfig });
      const turn = await f.start(s.id), token = turn.spec.toolBridge?.env[TURN_TOOLS_TOKEN_ENV];
      expect(token, `${label} starts the tool bridge`).toBeTruthy();
      const auth = { ...NO_PAGE_KEY, [TURN_TOOLS_HEADER]: token! };
      const listed = await call(f.h.app, 'GET', '/api/turn-tools', undefined, auth);
      const entry = (listed.json.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>).find((t) => t.name === 'show_question')!;
      expect(entry.inputSchema.properties.plan).toEqual({ type: 'boolean' });
      const asked = await call(f.h.app, 'POST', '/api/turn-tools/call', { name: 'show_question', input: QUESTION, callId: 'c1' }, auth);
      expect(asked.json).toMatchObject({ success: true, text: expect.stringMatching(/^Shown to the person as question [0-9a-f]{8}\./) });
      const planned = await call(f.h.app, 'POST', '/api/turn-tools/call', { name: 'show_question', input: PLAN, callId: 'c2' }, auth);
      expect(planned.json).toMatchObject({ success: true, text: expect.stringMatching(/^Shown to the person as plan review [0-9a-f]{8}\./) });
      await f.finish(s.id, turn);
      const views = f.managed.components(s.id).components;
      expect(views.map((c) => [c.type, c.origin?.kind === 'agent' && c.origin.provider]).sort()).toEqual([['plan-review', provider], ['question', provider]]);
      const plan = views.find((c) => c.type === 'plan-review')! as ComponentView, n = f.turns.calls.length;
      await f.managed.replyComponent(s.id, plan.id, { rev: plan.rev, interactionId: `press-${provider}`, reply: 'review', value: { steps: [{ decision: 'approve' }, { decision: 'hold' }] } });
      await waitFor(() => (f.turns.calls.length === n + 1 ? true : undefined), 10_000);
      expect(f.turns.calls[n]!.spec.text).toContain(`Review of your plan ${plan.id.replace(/-/g, '').slice(0, 8)}: approved 1; held 2.`);
      await f.finish(s.id, f.turns.calls[n]!);
    }, 60_000);
  }
});

describe('Local · Strata: its own function list', () => {
  let standin: StandIn;
  beforeAll(async () => { standin = await startStandIn(); });
  afterAll(async () => { await standin?.close(); });

  it('the model\'s show_question call with plan makes a plan review under local; the review comes back as the person\'s next message', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    h.ctx.config.local = { strataUrl: standin.url, keyEnv: 'AOS_TEST_NO_KEY', configured: true };
    const managed = h.ctx.agents.managed!;
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const s = managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Strata', config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true } });
    standin.queue.push({ tool: 'show_question', args: PLAN, id: 'sq1' }, { text: 'Asked for a review.' });
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Plan it, then ask me.' });
    await waitFor(() => (managed.get(s.id).execution === 'finished' ? true : undefined), 20_000);
    const body = standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body;
    const fn = body.tools.find((t: { function: { name: string } }) => t.function.name === 'show_question').function;
    expect(fn.parameters.properties.plan).toEqual({ type: 'boolean' });
    // the tool's answer went back to the model as the call's result
    expect(JSON.stringify(body.messages.at(-1))).toMatch(/Shown to the person as plan review [0-9a-f]{8}\./);
    const plan = managed.components(s.id).components.find((c) => c.type === 'plan-review')!;
    expect(plan).toMatchObject({ origin: { kind: 'agent', provider: 'local', tool: 'show_question' }, state: 'open' });
    standin.queue.push({ text: 'Thanks.' });
    await managed.replyComponent(s.id, plan.id, { rev: plan.rev, interactionId: 'press-strata', reply: 'review', value: { steps: [{ decision: 'approve' }, { decision: 'approve' }] } });
    await waitFor(() => (managed.snapshot(s.id).actions.filter((a) => a.kind === 'send' && a.delivery === 'acknowledged').length === 2 && managed.get(s.id).execution === 'finished' ? true : undefined), 20_000);
    const last = standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body;
    expect(last.messages.at(-1).content).toContain(`Review of your plan ${plan.id.replace(/-/g, '').slice(0, 8)}: approved 1, 2.`);
    if (isTestProviderV3Enabled()) {
      expect(managed.providerV3?.getRoutingStats().turnsStarted).toBeGreaterThanOrEqual(2);
      expect(managed.providerV3?.getRoutingStats().byProvider.local?.turnsCompleted).toBeGreaterThanOrEqual(2);
      const sendActions = managed.snapshot(s.id).actions.filter((a) => a.kind === 'send');
      expect(sendActions.length).toBeGreaterThanOrEqual(2);
      for (const act of sendActions) expect((act as { handledBy?: string }).handledBy).toBe('provider-v3');
    }
  }, 60_000);
});

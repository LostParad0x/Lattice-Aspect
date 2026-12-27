import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// what this file checks is the count after each turn, not the repository observation around it (as direct-writes-runtimes)
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { dayOf } from '../../shared/usage-tokens.js';
import { TokenUsage } from '../platform/usage-tokens.js';
import { call, fakeShim, testApp, tmpDir, waitFor } from './helpers.js';
import { isTestProviderV3Enabled } from '../native-hosts/flags.js';

/**
 * Token activity through the managed service (2026-11-19): each runtime's usage events, shaped as its adapter emits them,
 * reach the roll-up while its turn runs, and the turn is counted once when it ends, by that runtime's normaliser (Codex's
 * several reports, Hermes' session counters, Antigravity's step and result never both). Stand-in runtimes only.
 * Since 2026-11-20 Claude and Codex are counted from their own session files (usage-sessions.ts), so their managed turns
 * add nothing here, and a managed Claude turn is counted once, from its transcript.
 */
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const USAGE: Record<string, Array<{ text: string; detail: Record<string, unknown> }>> = {
  claude: [{ text: 'Claude runtime usage report', detail: { status: 'allowed' } }, { text: 'Claude turn usage', detail: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20, output_tokens: 70 }, reportedCostUsd: 0.03 } }],
  codex: [
    { text: 'Provider usage report', detail: { tokenUsage: { total: { inputTokens: 600, cachedInputTokens: 400, outputTokens: 30, totalTokens: 630 }, last: { inputTokens: 600, cachedInputTokens: 400, outputTokens: 30, totalTokens: 630 } } } },
    { text: 'Provider usage report', detail: { rateLimits: { primary: { usedPercent: 3 } } } },
    { text: 'Provider usage report', detail: { tokenUsage: { total: { inputTokens: 1500, cachedInputTokens: 1000, outputTokens: 90, totalTokens: 1590 }, last: { inputTokens: 900, cachedInputTokens: 600, outputTokens: 60, totalTokens: 960 } } } },
  ],
  antigravity: [{ text: 'Provider usage report (step)', detail: { input_tokens: 40, output_tokens: 3 } }, { text: 'Provider usage report (turn result)', detail: { input_tokens: 90, output_tokens: 8 } }],
  grok: [{ text: 'Provider usage report', detail: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } }],
  // Local · Hermes (its session counters; a new session's first turn counts them as they are). Strata's several model
  // calls a turn are added up in the normaliser's own tests (shared/usage-tokens.test.ts): a Strata agent needs a server
  local: [{ text: 'Hermes usage report', detail: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234, cachedReadTokens: 1100 } }],
};

describe('token activity through the managed service', () => {
  it('counts each runtime\'s turn once, by its own normaliser', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const tokens = new TokenUsage(tmpDir());
    const ended: string[] = [];
    const adapter = (runtime: string): RuntimeAdapter => ({ id: `tokens-${runtime}`, start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      void (async () => {
        sink.process?.({ pid: 700641, createdAt: '133700000000000641', executable: 'C:\\synthetic\\runtime.exe' });
        try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
        sink.stage?.('submission-begun'); sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`);
        for (const u of USAGE[runtime]!) sink.event({ kind: 'usage', text: u.text, detail: u.detail });
        sink.event({ kind: 'text', text: 'done' });
        setTimeout(() => { ended.push(runtime); finish({ state: 'finished' }); }, 5);
      })();
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: Object.fromEntries(Object.keys(USAGE).map((r) => [r, adapter(r)])), tokens, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const make = (provider: ManagedSession['provider'], config: Partial<ManagedConfig> = {}) => managed.create({ provider, title: `${provider} tokens`, idempotencyKey: randomUUID(), config: { policy: 'workspace', trustRuntime: true, model: `${provider}-fixture`, ...config } as ManagedConfig });
    for (const p of ['claude', 'codex', 'antigravity', 'grok', 'local'] as const) {
      const s = make(p, p === 'local' ? { model: 'hermes:default', localRuntime: 'hermes', access: 'standard', approvals: 'trusted', network: 'on' } : {});
      await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Count this.' });
      await waitFor(() => (managed.get(s.id).execution === 'finished' && ended.includes(p)) || undefined, 30_000);
    }
    // the count is written as the turn ends; give the last one its moment
    await waitFor(() => tokens.report(7).rows[0]?.runtimes.local || undefined, 10_000);
    const day = tokens.report(7).rows.find((r) => r.day === dayOf(Date.now()))!.runtimes;
    // Claude and Codex: their session files hold these turns, so the managed events count nothing (never twice)
    expect(day.claude).toBeUndefined();
    expect(day.codex).toBeUndefined();
    expect(day.antigravity).toEqual({ turns: 1, counted: 1, input: 90, output: 8, total: 98 });
    expect(day.grok).toEqual({ turns: 1, counted: 1, input: 12, output: 7, total: 19 });
    // a turn that reported no usage is a turn with no figure, never zeros
    expect(day.cursor).toBeUndefined();
    expect(day.local).toEqual({ turns: 1, counted: 1, input: 100, cacheRead: 1100, output: 34, total: 1234, local: { hermes: 1 } });
    expect(tokens.report(7).names.local.parts?.hermes).toMatchObject({ established: false, keys: ['inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens'] });
    expect(tokens.report(7).names.grok).toMatchObject({ established: false, keys: ['inputTokens', 'outputTokens', 'totalTokens'] });
    expect(tokens.report(7).names.cursor.seenAt).toBeUndefined();
  }, 120_000);
});

const CLAUDE_SESSION = '5e5e5e5e-1111-4222-8333-444455556666';

describe('one turn, one count', () => {
  it('a managed Claude turn and the same turn\'s transcript count once, from the transcript', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const projects = h.ctx.agents.agentDirs.claudeProjects;
    // as Claude Code does: the turn's prompt and its response, a line per content block with the same id, in its session file
    const transcript = path.join(projects, 'C--work-managed', `${CLAUDE_SESSION}.jsonl`);
    const at = new Date().toISOString();
    const reply = (output: number) => JSON.stringify({ type: 'assistant', sessionId: CLAUDE_SESSION, timestamp: at, message: { model: 'claude-opus-5-5', id: 'msg_managed', role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20, output_tokens: output } } });
    const adapter: RuntimeAdapter = { id: 'tokens-claude-transcript', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      void (async () => {
        sink.process?.({ pid: 700642, createdAt: '133700000000000642', executable: 'C:\\synthetic\\claude.exe' });
        try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
        sink.stage?.('submission-begun'); sink.identified?.(CLAUDE_SESSION); sink.acknowledged(`turn-${s.actionId}`);
        fs.mkdirSync(path.dirname(transcript), { recursive: true });
        fs.writeFileSync(transcript, [JSON.stringify({ type: 'user', sessionId: CLAUDE_SESSION, timestamp: at, message: { role: 'user', content: s.text } }), reply(1), reply(70)].join('\n') + '\n');
        // and the same turn's usage as the adapter reports it to the service
        sink.event({ kind: 'usage', text: 'Claude turn usage', detail: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20, output_tokens: 70 }, reportedCostUsd: 0.03 } });
        sink.event({ kind: 'text', text: 'done' });
        setTimeout(() => finish({ state: 'finished' }), 5);
      })();
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    // the app's own roll-up (its TokenUsage with the session files attached), handed to the service as app.ts hands it
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: adapter }, tokens: h.ctx.tokenUsage, checkWriter: async () => undefined });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const s = managed.create({ provider: 'claude', title: 'claude once', idempotencyKey: randomUUID(), config: { policy: 'workspace', trustRuntime: true, model: 'claude-fixture' } as ManagedConfig });
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Count this once.' });
    await waitFor(() => managed.get(s.id).execution === 'finished' || undefined, 30_000);
    await h.ctx.tokenSessions!.pass();
    const today = h.ctx.tokenUsage!.report(7).rows.find((r) => r.day === dayOf(Date.now()))!.runtimes;
    expect(today.claude).toEqual({ turns: 1, counted: 1, input: 5, cacheRead: 1000, cacheWrite: 20, output: 70, total: 1095 });
    // a second pass and the route read the same single count
    await h.ctx.tokenSessions!.pass();
    const { json } = await call(h.app, 'GET', '/api/platform/usage/tokens?days=7');
    expect(json.rows.find((r: { day: string }) => r.day === dayOf(Date.now())).runtimes.claude).toEqual(today.claude);
    expect(json.names.claude.seenAt).toBeDefined();
  }, 120_000);

  it('the managed path as the installed app wires it: a turn through its own service ends with a count in the store and the route', async () => {
    // app.ts builds TokenUsage and hands it to ManagedSessions; this goes through that construction with Grok's stand-in CLI
    const { ctx, app, root, config } = testApp(); void ctx.rooms.stop();
    config.providers.grokBinary = fakeShim(path.join(root, 'bin'), 'grok', fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-grok.cjs'), 'utf8'));
    const managed = ctx.agents.managed!;
    const g = managed.create({ idempotencyKey: randomUUID(), provider: 'grok', title: 'Grok counted', config: { model: 'grok-4.6', policy: 'workspace', approvals: 'trusted', trustRuntime: true } });
    await managed.send(g.id, { idempotencyKey: randomUUID(), text: 'Count this turn.' });
    await waitFor(() => managed.get(g.id).execution === 'finished' || undefined, 60_000);
    if (isTestProviderV3Enabled()) {
      expect(managed.providerV3?.getRoutingStats().turnsStarted).toBeGreaterThanOrEqual(1);
      expect(managed.providerV3?.getRoutingStats().byProvider.grok?.turnsCompleted).toBeGreaterThanOrEqual(1);
      const sendAction = managed.snapshot(g.id).actions.find((a) => a.kind === 'send');
      expect((sendAction as { handledBy?: string } | undefined)?.handledBy).toBe('provider-v3');
    }
    const today = dayOf(Date.now());
    // the stand-in's prompt result carries usage { inputTokens: 12, outputTokens: 7, totalTokens: 19 }
    await waitFor(() => ctx.tokenUsage!.report(7).rows.find((r) => r.day === today)?.runtimes.grok || undefined, 10_000);
    expect(ctx.tokenUsage!.report(7).rows.find((r) => r.day === today)!.runtimes.grok).toEqual({ turns: 1, counted: 1, input: 12, output: 7, total: 19 });
    const { status, json } = await call(app, 'GET', '/api/platform/usage/tokens?days=7');
    expect(status).toBe(200);
    expect(json.rows.find((r: { day: string }) => r.day === today).runtimes.grok).toEqual({ turns: 1, counted: 1, input: 12, output: 7, total: 19 });
    expect(json.sources.grok).toEqual({ kind: 'managed', since: today });
    expect(json.names.grok).toMatchObject({ established: false, keys: ['inputTokens', 'outputTokens', 'totalTokens'] });
  }, 120_000);
});

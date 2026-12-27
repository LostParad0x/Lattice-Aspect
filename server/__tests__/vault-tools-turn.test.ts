import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { VAULT_TOOLS } from '../vault/agent-tools.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';
import type { ModuleId } from '../../shared/modules.js';

// The vault tools as a turn carries them (upgrade plan 2.3, app.ts turnTools): the app as it is composed, with a stand-in
// runtime that records what each turn was started with. No real runtime, no real vault.
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });

class Capture implements RuntimeAdapter {
  id = 'capture'; specs: RuntimeSpec[] = [];
  async access() { return [{ provider: 'claude' as const, mode: 'restricted' as const, available: true }, { provider: 'claude' as const, mode: 'standard' as const, available: true }]; }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.specs.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.({ pid: 700501, createdAt: '133700000000000501', executable: 'C:\\synthetic\\runtime.exe' });
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
    // follows waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: 'ok', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
  }
}

function fixture(vault = true) {
  // the Image and video and Local models modules off (2026-11-23): their tools for agents are their own tests' (local-agent-tools.test.ts)
  const modulesOff = ['local-media', 'local-models'] as ModuleId[];
  const h = testApp(vault ? { vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n\nThe deploy runs on Fridays.\n', '05 - Timeline/2026-11.md': '# November\n\nNot for every agent.\n' }, modulesOff } : { modulesOff });
  void h.ctx.rooms.stop();
  const managed = h.ctx.agents.managed!, capture = new Capture();
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = { claude: capture, codex: capture };
  deps.checkWriter = async () => undefined;
  deps.inspectProcess = async () => ({ state: 'gone' });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const turn = async (id: string) => {
    const before = capture.specs.length;
    await managed.send(id, { idempotencyKey: randomUUID(), text: 'What day does the deploy run?' });
    await waitFor(() => capture.specs.length === before + 1 && managed.get(id).execution === 'finished', 8000);
    return capture.specs[before]!;
  };
  const agent = () => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', trustRuntime: true } });
  return { ...h, managed, capture, turn, agent };
}

describe('a managed turn carries the vault tools', () => {
  it('every turn of an agent the app runs has them while there is a vault, and a call is answered and recorded for that agent', async () => {
    const f = fixture(), s = f.agent();
    const spec = await f.turn(s.id);
    // lean deliveries (2026-11-13): only the tools it can use; with no grant to propose, no vault_propose. show_question
    // (2026-11-25, docs/COMPONENTS.md) comes last for every ordinary agent
    expect(spec.hostTools?.specs.map((t) => t.name)).toEqual([...VAULT_TOOLS, 'lattice_app', 'show_question']);
    const found = await spec.hostTools!.call('vault_search', { query: 'deploy' }, { callId: `${spec.actionId}:c1` });
    expect(found.success).toBe(true);
    expect(JSON.parse(found.text).results).toMatchObject([{ path: '00 - Start Here/Home.md', title: 'Home', snippet: 'The deploy runs on Fridays.' }]);
    const refused = await spec.hostTools!.call('vault_read', { path: '05 - Timeline/2026-11.md' }, { callId: `${spec.actionId}:c2` });
    expect(refused).toMatchObject({ success: false, text: expect.stringMatching(/needs a grant from the owner/) });
    const records = f.ctx.trust.audit.read({ for: `agent:${s.id}` }).records.filter((r) => r.via.kind === 'tool');
    expect(records).toMatchObject([
      { action: 'read', via: { tool: 'vault_read', ref: `${spec.actionId}:c2` }, outcome: 'denied', for: { kind: 'agent', id: s.id } },
      { action: 'search', via: { tool: 'vault_search', ref: `${spec.actionId}:c1` }, outcome: 'allowed', for: { kind: 'agent', id: s.id }, matched: { count: 1, query: 'deploy' } },
    ]);
  }, 30_000);

  it('switched off in the configuration, or with no vault, a turn has none of them (only the workspace catalog and show_question)', async () => {
    const off = fixture();
    off.config.vault = { ...off.config.vault!, tools: false };
    expect((await off.turn(off.agent().id)).hostTools?.specs.map((t) => t.name)).toEqual(['lattice_app', 'show_question']);
    const bare = fixture(false);
    expect((await bare.turn(bare.agent().id)).hostTools?.specs.map((t) => t.name)).toEqual(['lattice_app', 'show_question']);
  }, 30_000);
});

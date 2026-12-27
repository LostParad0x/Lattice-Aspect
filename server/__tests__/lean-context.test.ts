import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// what is checked here is each turn's text, not the repository observation around it (vault-reading.test.ts)
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { shortensHistory, vaultLineWithdrawn, vaultReadLine } from '../agents/managed/service.js';
import { isPack, packReference } from '../agents/managed/context-pack.js';
import { FULL_EVERY } from '../orchestration/lean.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Backend, ManagedConfig, ManagedEvent } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { appFor, submitLikeARuntime, testConfig, waitFor } from './helpers.js';

/**
 * Lean deliveries (2026-11-13), items C, E, G and H: the context pack nobody chose reaches a new agent's first message as a
 * list it reads from with its tools (whole where it has no way to read); the vault line is said once per conversation and
 * again when it changes or may no longer be held; a new Claude session is given its title. Stand-in runtimes only.
 */
const USER = { kind: 'user' as const };
const prose = (topic: string) => `${`The ${topic} works this way, and here is why it matters for the work. `.repeat(28)}`;
const NOTES: Record<string, string> = {
  '00 - Start Here/Home.md': `---\ndescription: Where everything starts.\n---\n# Home\n\n${prose('vault')}`,
  '00 - Start Here/Current Context.md': `# Current Context\n\nWhat is happening now: the deploy runs on Fridays.\n\n${prose('week')}`,
  '00 - Start Here/Map.md': `# Map\n\nWhere each kind of note lives.\n\n${prose('map')}`,
  '00 - Start Here/Glossary.md': `# Glossary\n\nThe words this vault uses.\n\n${prose('glossary')}`,
  '01 - Personal/Working Style.md': `# Working Style\n\nDirect, collaborative, minimal ceremony.\n\n${prose('style')}`,
  '01 - Personal/Hardware.md': `# Hardware\n\nThe desktop and its GPUs.\n\n${prose('hardware')}`,
  '01 - Personal/Preferences.md': `# Preferences\n\nWhat the owner likes.\n\n${prose('preference')}`,
  '02 - AI and Agents/Shared Memory Writeback Protocol.md': `# Shared Memory Writeback Protocol\n\nWhen and where agents write back.\n\n${prose('protocol')}`,
  '02 - AI and Agents/Agents.md': `# Agents\n\nWhich agent does what.\n\n${prose('agent')}`,
  '02 - AI and Agents/Tools.md': `# Tools\n\nThe tools agents use.\n\n${prose('tool')}`,
  '04 - Decisions/Global Decisions.md': `# Global Decisions\n\nDecisions that hold everywhere.\n\n${prose('decision')}`,
  '03 - Projects/Project A.md': `# Project A\n\nThe project this agent works on.\n\n${prose('project')}`,
  '05 - Timeline/2026-11.md': '# November\n\nNot in any agent\'s pack: TIMELINE-ONLY.\n',
};
const PACKED = Object.keys(NOTES).filter((p) => !p.startsWith('05 - '));

class Capture implements RuntimeAdapter {
  id = 'lean-capture'; specs: RuntimeSpec[] = []; events = new Map<string, Array<Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>>>();
  async access() { return (['claude', 'codex', 'antigravity', 'grok', 'local'] as Backend[]).flatMap((provider) => (['restricted', 'standard'] as const).map((mode) => ({ provider, mode, available: true }))); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.specs.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.({ pid: 700901, createdAt: '133700000000000901', executable: 'C:\\synthetic\\runtime.exe' });
    // submits as a real runtime does: the checks joined, the submission begun, then its identity and acknowledgement
    void submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); }).then((submitted) => {
      if (submitted) setTimeout(() => { for (const e of this.events.get(spec.osId)?.splice(0) ?? []) sink.event(e); sink.event({ kind: 'text', text: 'ok', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }, 5);
    });
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
  }
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });

function fixture() {
  // a vault whose layout names eleven essential notes (the owner's own names more than the three of a fresh install), so a
  // new agent of Project A is given the pack's twelve notes: the eleven and its project's note
  const { config, root } = testConfig({ vault: true, vaultFiles: NOTES });
  config.vault = { ...config.vault!, layout: { projects: '03 - Projects', decisions: '04 - Decisions', timeline: '05 - Timeline', essentials: PACKED.filter((p) => !p.startsWith('03 - ')) } };
  const h = { ...appFor(config), root, config }; void h.ctx.rooms.stop();
  const work = path.join(h.root, 'work'); fs.mkdirSync(work);
  h.ctx.store.state.projects.push({ id: 'proj_a', name: 'Project A', rootPath: work, vaultNotePath: '03 - Projects/Project A.md', archived: false } as never);
  const managed = h.ctx.agents.managed!, capture = new Capture();
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = { claude: capture, codex: capture, antigravity: capture, grok: capture, local: capture };
  deps.checkWriter = async () => undefined;
  deps.inspectProcess = async () => ({ state: 'gone' });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const make = (provider: Backend, config: Partial<ManagedConfig>) => managed.create({ provider, title: `${provider} agent`, projectId: 'proj_a', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true, ...config } as ManagedConfig });
  const turn = async (id: string, text = 'What should I know?') => {
    const before = capture.specs.length;
    await managed.send(id, { idempotencyKey: randomUUID(), text });
    await waitFor(() => capture.specs.length === before + 1 && managed.get(id).execution === 'finished', 15_000);
    return capture.specs[before]!;
  };
  /** What the runtime receives, as every adapter joins it (claude.ts, codex.ts and the rest: the context, then the text). */
  const received = (spec: RuntimeSpec) => [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
  return { ...h, managed, capture, make, turn, received, vault: h.config.vaultPath! };
}

describe('lean deliveries: the context pack goes by reference', () => {
  it('each runtime\'s first message: a list of the 12 notes where it can read them (read_context, vault_read, its own file tools), the packet whole where it cannot', async () => {
    const f = fixture();
    const cases: Array<[string, Backend, Partial<ManagedConfig>, 'context' | 'vault_read' | 'whole']> = [
      ['Claude', 'claude', {}, 'context'],
      ['Codex', 'codex', {}, 'context'],
      ['Gemini, Standard Local', 'antigravity', { access: 'standard', network: 'on' }, 'vault_read'],
      ['Grok', 'grok', { network: 'on' }, 'vault_read'],
      ['Local · Strata', 'local', { model: 'strata:fixture', access: 'restricted' }, 'vault_read'],
      ['Local · Hermes', 'local', { model: 'hermes:default', access: 'standard', network: 'on', localRuntime: 'hermes' }, 'vault_read'],
      ['Gemini, Project Restricted', 'antigravity', {}, 'vault_read'],
    ];
    for (const [name, provider, config, how] of cases) {
      const s = f.make(provider, config);
      expect(f.managed.get(s.id).context?.pack, name).toBe(true);
      expect(f.managed.get(s.id).context!.entries.map((e) => e.path).sort(), name).toEqual([...PACKED].sort());
      const spec = await f.turn(s.id), text = f.received(spec);      if (how === 'whole') {
        // no way to read the notes itself: the packet as before, every note in it
        expect(text, name).toContain('"format":"agentic-context/1"');
        expect(text, name).toContain('the deploy runs on Fridays');
        continue;
      }
      expect(text.startsWith('[Lattice Aspect] Notes from the owner\'s vault for your work here'), name).toBe(true);
      expect(text, name).toContain(how === 'context' ? 'Read any of them with read_context' : 'Read any of them with vault_read and the path given');
      // each note: its title, where it is, why it is in the pack, one line of what it holds
      expect(text, name).toContain('- Home · 00 - Start Here/Home.md · an essential note · Where everything starts.');
      expect(text, name).toContain('- Current Context · 00 - Start Here/Current Context.md · an essential note · What is happening now: the deploy runs on Fridays.');
      expect(text, name).toContain('- Project A · 03 - Projects/Project A.md · this project\'s note · The project this agent works on.');
      expect(text.split('\n').filter((l) => l.startsWith('- ')), name).toHaveLength(12);
      // nothing of a note's body beyond its line, and no note it may not read
      expect(text, name).not.toContain('here is why it matters');
      expect(text, name).not.toContain('November');
      expect(text, name).not.toContain('TIMELINE-ONLY');
      // and the way to read them is in its turn
      if (how === 'context') expect(spec.contextServer, name).toBeDefined();
      else expect(spec.hostTools?.specs.map((t) => t.name), name).toContain('vault_read');
      // the packet itself still holds every note whole, for read_context
      expect(f.managed.get(s.id).context!.text, name).toContain('here is why it matters');
      // said once: the next turn carries no list
      expect(f.received(await f.turn(s.id, 'And now?')), name).toBe('And now?');
    }
  }, 120_000);

  it('the notes are decided and recorded as before (when the packet is made, once each), the list is a fraction of the packet, and Grok can use its own file tools with a whole-vault grant', async () => {
    const f = fixture();
    const s = f.make('claude', {});
    const reads = () => f.ctx.trust.audit.read({ for: `agent:${s.id}` }).records.filter((r) => r.action === 'read');
    expect(reads().filter((r) => r.via.kind === 'context-packet').map((r) => r.matched.paths[0]).sort()).toEqual([...PACKED].sort());
    const spec = await f.turn(s.id);
    // no read was added by sending the list
    expect(reads()).toHaveLength(PACKED.length);
    const packet = f.managed.get(s.id).context!.text;
    expect(spec.context!.text.length).toBeLessThan(packet.length / 5);
    // Keep vault access enabled, but model a turn where no app host tools could be handed over.
    f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    (f.managed as unknown as { deps: { hostTools?: unknown } }).deps.hostTools = () => undefined;
    const grok = f.make('grok', { network: 'on' });
    const text = f.received(await f.turn(grok.id));
    expect(text).toContain('Read any of them with your own file tools at the path given');
    expect(text).toContain(`- Home · ${path.join(f.vault, '00 - Start Here', 'Home.md')} · an essential note`);
  }, 60_000);

  it('what the owner chose himself goes whole, as before: his own selection with his instructions', async () => {
    const f = fixture();
    const s = f.make('claude', {});
    f.managed.context(s.id, [{ kind: 'file', root: 'vault', path: '01 - Personal/Working Style.md', reason: 'How I like to work.' }], 'Follow my working style.');
    expect(isPack(f.managed.get(s.id).context!)).toBe(false);
    const text = f.received(await f.turn(s.id));
    expect(text).toContain('"format":"agentic-context/1"');
    expect(text).toContain('Follow my working style.');
    expect(text).toContain('Direct, collaborative, minimal ceremony.');
  }, 30_000);

  it('a pack made before this build (no mark, only the pack\'s own references) is still known as one; anything else is not', () => {
    const base = { entries: [{ kind: 'file' as const, root: 'vault', path: 'a.md', reason: 'Context pack: a note every new agent is given.', version: 'v', characters: 1, submittedCharacters: 1, truncated: false }], instructionsHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };
    expect(isPack(base)).toBe(true);
    expect(isPack({ ...base, entries: [{ ...base.entries[0]!, reason: 'The owner\'s reason.' }] })).toBe(false);
    expect(isPack({ ...base, instructionsHash: 'f'.repeat(64) })).toBe(false);
    expect(packReference({ text: 'not json', entries: [] }, { kind: 'vault_read' })).toMatch(/^\[Lattice Aspect\] Notes from the owner's vault/);
  });
});

describe('lean deliveries: the vault line once per conversation', () => {
  it('Grok: the read line on the first turn only; withdrawn, it is told once that it may no longer read the folder; given again, the line again', async () => {
    const f = fixture();
    f.ctx.config.vault = { ...f.ctx.config.vault!, contextPack: false };
    const grant = f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const s = f.make('grok', { network: 'on' });
    const line = vaultReadLine(f.vault);
    expect((await f.turn(s.id, 'One.')).text).toBe(`${line}\n\nOne.`);
    expect((await f.turn(s.id, 'Two.')).text).toBe('Two.');
    expect((await f.turn(s.id, 'Three.')).text).toBe('Three.');
    f.ctx.trust.withdraw(USER, grant.id);
    expect((await f.turn(s.id, 'Four.')).text).toBe(`${vaultLineWithdrawn('read')}\n\nFour.`);
    expect((await f.turn(s.id, 'Five.')).text).toBe('Five.');
    f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    expect((await f.turn(s.id, 'Six.')).text).toBe(`${line}\n\nSix.`);
  }, 60_000);

  it('again after a compaction its runtime reported, and on the refresh for a runtime whose history the app cannot see', async () => {
    const f = fixture();
    f.ctx.config.vault = { ...f.ctx.config.vault!, contextPack: false };
    f.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const line = vaultReadLine(f.vault);
    // Grok: its history is not seen, so the line comes again after FULL_EVERY.unseen - 1 turns without it
    const grok = f.make('grok', { network: 'on' });
    const texts: string[] = [];
    for (let i = 0; i <= FULL_EVERY.unseen; i++) texts.push((await f.turn(grok.id, `Turn ${i}.`)).text);
    expect(texts.map((t) => t.startsWith(line))).toEqual([true, ...Array(FULL_EVERY.unseen - 1).fill(false), true]);
    // A new Grok agent reads files itself too: its line is said again after a reported shortening of its history (here the mark is
    // set as Claude's compaction would set it, through the service's own event path)
    const next = f.make('grok', { network: 'on' });
    expect((await f.turn(next.id, 'A.')).text.startsWith(line)).toBe(true);
    expect((await f.turn(next.id, 'B.')).text).toBe('B.');
    f.capture.events.set(next.id, [{ kind: 'diagnostic', text: 'Claude compacted this conversation.', detail: { compacted: true } }]);
    expect(shortensHistory({ provider: 'grok', config: { model: 'm', policy: 'review', trustRuntime: true } }, { kind: 'diagnostic', detail: { compacted: true } })).toBe(false);
    (f.managed.get(next.id) as { compactedAt?: string }).compactedAt = new Date(Date.now() + 1000).toISOString();
    expect((await f.turn(next.id, 'C.')).text.startsWith(line)).toBe(true);
  }, 90_000);

  it('the signals the app reads as a shortened history, per runtime', () => {
    const cfg = { model: 'm', policy: 'review' as const, trustRuntime: true };
    expect(shortensHistory({ provider: 'claude', config: cfg }, { kind: 'diagnostic', text: 'Claude compacted this conversation.', detail: { compacted: true } })).toBe(true);
    expect(shortensHistory({ provider: 'claude', config: cfg }, { kind: 'diagnostic', text: 'Unmapped Claude event: system/compact_boundary' })).toBe(true);
    expect(shortensHistory({ provider: 'codex', config: cfg }, { kind: 'tool', text: 'contextCompaction', detail: { type: 'contextCompaction', phase: 'completed' } })).toBe(true);
    expect(shortensHistory({ provider: 'codex', config: cfg }, { kind: 'diagnostic', text: 'Unmapped Codex notification: thread/compacted' })).toBe(true);
    expect(shortensHistory({ provider: 'local', config: cfg }, { kind: 'diagnostic', text: 'To fit the model\'s window (8,000 tokens), the first 2 turns are left out, listed in its instructions.' })).toBe(true);
    expect(shortensHistory({ provider: 'local', config: cfg }, { kind: 'diagnostic', text: 'To fit the model\'s window (8,000 tokens), 1 earlier tool result is shown as a note.' })).toBe(false);
    for (const provider of ['antigravity', 'grok', 'opencode'] as const) expect(shortensHistory({ provider, config: cfg }, { kind: 'diagnostic', text: 'compacted', detail: { compacted: true } }), provider).toBe(false);
    expect(shortensHistory({ provider: 'local', config: { ...cfg, localRuntime: 'hermes' } }, { kind: 'diagnostic', text: 'the first 2 turns are left out' })).toBe(false);
  });
});

describe('lean deliveries: a new Claude session is given its title', () => {
  it('the service gives a new native session the conversation\'s title, and the Claude adapter passes it in its initialize request; a resumed one gets none', async () => {
    const f = fixture();
    f.ctx.config.vault = { ...f.ctx.config.vault!, contextPack: false };
    const s = f.make('claude', {});
    expect((await f.turn(s.id, 'Hello.')).title).toBe('claude agent');
    expect((await f.turn(s.id, 'Again.')).title).toBeUndefined();

    // the real adapter against its stand-in Claude Code: the initialize request carries the title for a new session only
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-lean-title-'));
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'claude')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    const adapter = new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    let nativeId: string | undefined;
    for (let i = 0; i < 2; i++) {
      const spec: RuntimeSpec = { osId: randomUUID(), nativeId, actionId: randomUUID(), cwd: root, text: 'Fixture only', title: 'Release notes for multiply', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } };
      const sink: RuntimeSink = { binding: (id) => { nativeId = id; }, identified: (id) => { nativeId = id; }, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined } as unknown as RuntimeSink;
      const handle = adapter.start(spec, sink);
      try { await handle.done; } finally { await handle.close(); }
    }
    const inits = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.type === 'control_request' && m.request?.subtype === 'initialize').map((m) => m.request.title);
    expect(inits).toEqual(['Release notes for multiply', undefined]);
  }, 60_000);
});

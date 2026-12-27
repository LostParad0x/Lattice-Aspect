import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// What this file checks is what each runtime gets in the four areas of package 3.3, not the repository observation around
// each turn (team-all-runtimes.test.ts says why that is answered at once here); the managed evidence tests cover it.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { OpenCodeManagedAdapter } from '../agents/managed/opencode.js';
import { AcpUpdates, ACP_IMAGE_BUDGET, acpPrompt } from '../agents/managed/acp-turn.js';
import { agyToolEvent } from '../agents/managed/antigravity.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { TOOL_BRIDGE_NAME, TurnToolRegistry } from '../agents/managed/turn-tools.js';
import { TURN_TOOLS_TOKEN_ENV } from '../agents/managed/tools-bridge.js';
import { runtimeDeclarations } from '../agents/managed/runtime-contract.js';
import { gatewayMemberProblem } from '../platform/mcp-access.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { RoomService } from '../orchestration/rooms.js';
import { WorktreeService, markFailClosedWorktreeError } from '../orchestration/worktrees.js';
import { coded } from '../lib/http.js';
import { gitExecutable } from '../lib/git-safety.js';
import { moduleOffText } from '../../shared/modules.js';
import type { HostTools, RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES, localRuntimeOf, type LocalRuntime } from '../../shared/local-runtimes.js';
import { permissionOptions, ROLE_POLICY, type AccessMode } from '../../shared/access.js';
import { activityReach, type ActivityEvent, type CardActivity } from '../../shared/activity.js';
import { appToolsChannel } from '../../shared/runtime-contract.js';
import { leadProblem, leadWrites, ORCHESTRATOR_RUNTIMES, TEAM_RUNTIMES } from '../../shared/teams.js';
import { attachmentImageNote } from '../../shared/attachments.js';
import { RUNTIME_KEYS, runtimeKey } from '../../shared/runtimes.js';
import type { Backend, ManagedConfig, OwnedProcessIdentity } from '../../shared/unified.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { call, submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Package 3.3, parity (upgrade plan, 2026-11-11): Live Activity, the Orchestrator role, the gateway's create_team and
 * attachments, for every runtime the app runs, through the real services with stand-in adapters. Grok, Cursor and Local ·
 * Strata run on their real adapters against stand-ins where an area reads what they report (fixtures/fake-grok.cjs,
 * fixtures/fake-cursor.cjs, the stand-in Strata server); the others are scripted in the shapes their adapters send. No real
 * CLI, server or provider is touched.
 *
 * The runtimes are read from the records keyed by every runtime (RUNTIME_NAME is a Record<Backend, string>) and every Local
 * sub-runtime (LOCAL_RUNTIMES): a runtime added later is walked here without anyone listing it, and fails each area by name
 * until it has a row in that area's table, decided from its adapter.
 */
type Runtime = { name: string; provider: Backend; localRuntime?: LocalRuntime };
const RUNTIMES: Runtime[] = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const, localRuntime: r })),
];
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const MODEL: Record<string, string> = { claude: 'claude-fixture', codex: 'codex-fixture', antigravity: 'gemini-fixture-high', grok: 'grok-4.6', cursor: 'gpt-5', opencode: OPENCODE_MODEL, 'local:strata': `strata:${STANDIN_MODEL}`, 'local:hermes': 'hermes:default' };

/** Live Activity: where a runtime's activity comes from, and what its own report of a read and an edit becomes. read: the file
 * the read names (null: the runtime's report names none). edit: the file and whether the change is applied on its own word. */
const ACTIVITY: Record<string, { read: string | null; edit: { file: string | null; applied: 'confirmed' | 'unknown' } }> = {
  claude: { read: 'README.md', edit: { file: 'notes.md', applied: 'confirmed' } },
  codex: { read: 'README.md', edit: { file: 'notes.md', applied: 'confirmed' } },
  // agy's steps name which tool ran, never a file or an outcome (antigravity.ts agyToolEvent)
  antigravity: { read: null, edit: { file: null, applied: 'unknown' } },
  // the stand-in's read names no file (fake-grok.cjs: no locations), its approved edit names README.md and completes
  grok: { read: null, edit: { file: 'README.md', applied: 'confirmed' } },
  // the stand-in's edit call completes with no result in it (fake-cursor.cjs), so its outcome is not recorded
  // OpenCode reports ACP tool input directly. The disposable stand-in reads private.txt and writes notes.md.
  opencode: { read: 'private.txt', edit: { file: 'notes.md', applied: 'confirmed' } },
  'local:strata': { read: 'README.md', edit: { file: 'notes.md', applied: 'confirmed' } },
  'local:hermes': { read: 'README.md', edit: { file: 'notes.md', applied: 'confirmed' } },
};
/** The Orchestrator role, by filesystem mode: how a Review conversation reaches Agentic OS's tools, or why it cannot lead. */
const LEAD: Record<string, Array<{ access: AccessMode; leads: 'native' | 'bridge' | RegExp }>> = {
  claude: [{ access: 'restricted', leads: 'native' }],
  codex: [{ access: 'standard', leads: 'native' }],
  // Project Restricted too since 2026-11-20 (that turn's rules allow exactly the bridge)
  antigravity: [{ access: 'restricted', leads: 'bridge' }, { access: 'standard', leads: 'bridge' }],
  grok: [{ access: 'standard', leads: 'bridge' }],
  // since 2026-11-20: the bridge as a plugin folder (--plugin-dir); below Trusted its calls need the owner's Cursor permission
  // OpenCode is Private Standard Local with Network On. Its ACP session receives the turn-scoped MCP bridge.
  opencode: [{ access: 'standard', leads: 'bridge' }],
  'local:strata': [{ access: 'restricted', leads: 'native' }],
  'local:hermes': [{ access: 'standard', leads: 'bridge' }],
};
/** What keeps an Orchestrator of each runtime that may lead from writing project files (leadWrites), as the form says it. */
const HELD = /^It writes no project files: /;
const WRITES: Record<string, RegExp> = {
  claude: HELD, codex: HELD, grok: HELD, 'local:strata': HELD,
  'local:hermes': /^Local · Hermes runs in its own Default mode: .*its commands ask only when your Hermes approvals setting asks, so a command it runs without asking acts as you and can write project files\.$/,
  antigravity: /^(In Standard Local, Gemini follows your own Gemini rules here: whatever they allow runs without asking|It writes no project files\. In Project Restricted, Gemini's edits ask first, so they're refused)/,
};
/** The gateway's create_team: made (Project Restricted, network off, nothing sent), or refused with the runtime's own limit. */
const GATEWAY: Record<string, true | RegExp> = {
  claude: true, codex: true, antigravity: true, 'local:strata': true,
  grok: /cannot be confined to its folder on Windows, and the gateway makes only Project Restricted agents with the network off\. Nothing was created/,
  opencode: /OpenCode cannot be confined\b.*gateway makes only Project Restricted agents with the network off\..*Nothing was created/i,
  'local:hermes': /Local · Hermes runs as you in Standard Local with its own network, and the gateway makes only Project Restricted agents with the network off\. Nothing was created/,
};
/** Attachments, by filesystem mode: the files delivered (or refused, saying why), and what an attached image becomes. */
// server (2026-11-23, local-pictures.ts): as pictures when the model server says the model takes them, else the path
const ATTACH: Record<string, Array<{ access: AccessMode; files: 'delivered' | RegExp; images: 'native' | 'acp' | 'server' | 'path'; note?: RegExp }>> = {
  claude: [{ access: 'restricted', files: 'delivered', images: 'native' }],
  codex: [{ access: 'standard', files: 'delivered', images: 'native' }],
  antigravity: [{ access: 'restricted', files: /works in its folder only in Project Restricted and cannot read attachments\. Nothing was sent/, images: 'path' }, { access: 'standard', files: 'delivered', images: 'path' }],
  grok: [{ access: 'standard', files: 'delivered', images: 'acp' }],
  // The fixture's initialize response does not declare image input, so this ACP turn receives the image as its attachment
  // path. The composer remains conditional because a real OpenCode ACP endpoint can explicitly declare image input.
  opencode: [{ access: 'standard', files: 'delivered', images: 'acp', note: /OpenCode.*attached image.*declar(?:e|es).*image input.*(?:otherwise|else).*path/i }],
  'local:strata': [{ access: 'restricted', files: 'delivered', images: 'server' }],
  'local:hermes': [{ access: 'standard', files: 'delivered', images: 'acp' }],
};

const identity: OwnedProcessIdentity = { pid: 700633, createdAt: '133700000000000633', executable: 'C:\\synthetic\\runtime.exe' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
const FIXTURES = path.join(__dirname, 'fixtures');
/** A 1x1 PNG: sniffed as an image by the attachment store (by its bytes, never its name). */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** A scripted runtime: it reports what its script says, in its adapter's own shape, and records the spec it was handed. */
type Script = (spec: RuntimeSpec, sink: RuntimeSink) => Promise<void> | void;
class Scripted implements RuntimeAdapter {
  id: string; received: RuntimeSpec[] = []; script?: Script;
  constructor(readonly provider: Backend) { this.id = `parity-${provider}`; }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? randomUUID()); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void (async () => {
      if (!await submitted) return;
      try { await this.script?.(spec, sink); } catch (e) { sink.event({ kind: 'diagnostic', text: `script error: ${(e as Error).message}` }); }
      sink.event({ kind: 'text', text: `${this.provider} scripted reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit();
    })(), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

/** What each scripted runtime reports for "read README.md, then change notes.md", in the shape its adapter sends it. */
const ACTIVITY_SCRIPT: Record<string, Script> = {
  // Claude: its stream-json records (claude.ts passes them on raw, as the transcript has them)
  claude: (s, sink) => {
    const read = path.join(s.cwd, 'README.md'), note = path.join(s.cwd, 'notes.md');
    sink.raw?.({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_read01', name: 'Read', input: { file_path: read } }, { type: 'tool_use', id: 'toolu_edit01', name: 'Write', input: { file_path: note, content: 'x\n' } }] } });
    sink.raw?.({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read01', content: '# Readme' }] }, toolUseResult: { type: 'text', file: { filePath: read, numLines: 1 } } });
    sink.raw?.({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_edit01', content: 'written' }] }, toolUseResult: { type: 'create', filePath: note, content: 'x\n', structuredPatch: [] } });
  },
  // Codex: its app-server notifications (codex.ts passes them on raw): a command it parses as a read, and a file change
  codex: (s, sink) => {
    sink.raw?.({ turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-read-1', command: 'cat README.md', cwd: s.cwd, status: 'completed', exitCode: 0, commandActions: [{ type: 'read', path: path.join(s.cwd, 'README.md') }] } }, 'item/completed');
    sink.raw?.({ turnId: 'turn-1', item: { type: 'fileChange', id: 'patch-1', status: 'completed', changes: [{ path: path.join(s.cwd, 'notes.md'), kind: { type: 'add' }, diff: '+x' }] } }, 'item/completed');
  },
  // Gemini: agy's steps through the adapter's own mapping
  antigravity: (s, sink) => {
    for (const step of [{ step_index: 1, state: 'DONE', step_type: 'VIEW_FILE', tool_name: 'view_file' }, { step_index: 2, state: 'DONE', step_type: 'CODE_ACTION', tool_name: 'write_to_file' }]) sink.event(agyToolEvent(step, `conv:${s.actionId}`)!);
  },
  // Local · Hermes: ACP updates through the adapter's own mapping (acp-turn.ts AcpUpdates), as grok.ts and hermes.ts do
  'local:hermes': (s, sink) => {
    const u = new AcpUpdates(sink, () => `session:${s.actionId}`, 'Hermes');
    const read = path.join(s.cwd, 'README.md'), note = path.join(s.cwd, 'notes.md');
    u.update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read README.md', kind: 'read', status: 'pending', locations: [{ path: read }] });
    u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' });
    u.update({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Write notes.md', kind: 'edit', status: 'pending', locations: [{ path: note }], rawInput: { path: 'notes.md', content: 'x' } });
    u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed' });
  },
};

let standin: StandIn;
beforeAll(async () => { standin = await startStandIn(); });
afterAll(async () => { await standin?.close(); });
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** The managed service and the team service of one app, with an adapter for every runtime: real ones against stand-ins where
 * `real`, scripted ones otherwise. */
function fixture(opts: { real?: boolean; ownSource?: boolean } = {}) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = opts.ownSource ? h.root : path.join(h.root, 'application');
  fs.mkdirSync(h.config.appRoot, { recursive: true });
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const cwd = opts.ownSource ? h.root : path.join(h.root, 'work');
  fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(path.join(cwd, 'README.md'), '# Readme\n');
  if (opts.ownSource) {
    git(cwd, 'init', '-q', '-b', 'main');
    for (const marker of ['package.json', 'server/start.ts', 'client/src/main.tsx']) {
      const file = path.join(cwd, marker);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, marker === 'package.json' ? '{}' : 'export {};\n');
    }
    fs.writeFileSync(path.join(cwd, 'private.txt'), 'Project test fixture.\n');
  }
  h.ctx.store.state.projects.push({ id: 'parity-project', name: 'Parity project', rootPath: cwd, archived: false } as never);
  const fakeRoot = path.join(h.root, 'stand-ins'); fs.mkdirSync(fakeRoot);
  const env = { ...process.env, AOS_FIXTURE_ROOT: fakeRoot };
  const scripted: Record<string, Scripted> = Object.fromEntries(RUNTIMES.map((r) => [r.name, new Scripted(r.provider)]));
  const strata = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir });
  const pick = (name: string, real: RuntimeAdapter) => (opts.real ? real : scripted[name]!);
  const grok = pick('grok', new GrokManagedAdapter({ path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-grok.cjs')], needsShell: false }, env, path.join(fakeRoot, 'home')));
  const opencodeProfile = path.join(opts.ownSource ? h.config.dataDir : h.root, 'opencode-profile'); fs.mkdirSync(opencodeProfile);
  const opencode = pick('opencode', new OpenCodeManagedAdapter({
    bin: { path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-opencode.mjs')], needsShell: false, identityFiles: [path.join(FIXTURES, 'fake-opencode.mjs')] },
    env: { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC },
    privateProfile: { path: opencodeProfile, root: h.root, owned: true }, privateRoom: true, testOnlyLauncher: true, conformanceFixture: true,
    ...(opts.ownSource ? { sourceCheckout: () => cwd } : {}),
    localRoute: { providerId: 'lattice-local-fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
  }));
  const strataOr = pick('local:strata', strata);
  // Local is one provider with two sub-runtimes: Strata's own adapter, or Hermes'
  const local: RuntimeAdapter = { id: 'parity-local', start: (spec, sink) => (localRuntimeOf(spec.config) === 'hermes' ? scripted['local:hermes']! : strataOr).start(spec, sink) };
  const adapters: Record<string, RuntimeAdapter> = { claude: scripted.claude!, codex: scripted.codex!, antigravity: scripted.antigravity!, grok, opencode, local };
  const registry = new TurnToolRegistry();
  const held: { rooms?: RoomService } = {};
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters, hostTools: (s, a) => { const t = held.rooms?.teams.orchestratorTools(s, a) ?? []; return t.length ? hostTools(t) : undefined; }, turnTools: { registry }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const rooms = held.rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const config = (r: Runtime, access: AccessMode, role: 'review' | 'edit', more: Partial<ManagedConfig> = {}): ManagedConfig => {
    const net = permissionOptions(r.provider, access).network, on = net.find((c) => c.available && c.value === 'on') ?? net.find((c) => c.available);
    return { model: MODEL[r.name]!, policy: ROLE_POLICY[role], role, access, ...(on && on.value !== 'off' ? { network: on.value } : {}), ...(r.provider === 'opencode' ? { localEndpoint: 'fixture' } : {}), ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}), trustRuntime: true, ...more } as ManagedConfig;
  };
  const make = (r: Runtime, access: AccessMode, role: 'review' | 'edit', more: Partial<ManagedConfig> = {}) => managed.create({ provider: r.provider, title: `Parity · ${r.name}`, projectId: 'parity-project', idempotencyKey: randomUUID(), config: config(r, access, role, more) });
  const turn = async (id: string, text: string, attachments?: string[]) => {
    const n = managed.snapshot(id).actions.length;
    await managed.send(id, { idempotencyKey: randomUUID(), text, ...(attachments ? { attachments } : {}) });
    // a real adapter's turn starts node three times (its --version, its help, the stand-in itself): about a second alone, and
    // more than 20 s once under the fast tier's load (2026-11-11), so the wait is generous; a turn that never ends still fails.
    // A turn is over once its runtime's exit is recorded too (its custody no longer reserved or owned): its result is
    // recorded first and its custody let go only after that exit, and the walk's next writer works in the same folder. A
    // send in between waits for the release only so long (managed-release-wait.test.ts), which a loaded PC can outlast.
    await waitFor(() => (managed.snapshot(id).actions.length === n + 1 && ['finished', 'failed', 'interrupted'].includes(managed.get(id).execution) && !['reserved', 'owned'].includes(managed.custody.get(id)?.state ?? '') ? true : undefined), 90_000);
    return managed.snapshot(id);
  };
  return { h, cwd, managed, rooms, registry, scripted, make, turn };
}

const fileOf = (e: ActivityEvent) => (e.target.path ? path.basename(e.target.path) : null);

it('starts stand-in turns for all seven runtimes in the running source checkout', async () => {
  const f = fixture({ real: true, ownSource: true });
  for (const runtime of RUNTIMES) {
    const source = runtime.provider === 'claude' || runtime.provider === 'antigravity' || runtime.name === 'local:strata';
    const agent = f.make(runtime, source ? 'restricted' : 'standard', 'edit', { approvals: 'scoped' });
    expect(agent.cwd, runtime.name).toBe(f.cwd);
    const snapshot = await f.turn(agent.id, 'Read README.md.');
    expect(snapshot.session.execution, runtime.name + ': ' + JSON.stringify(snapshot.actions.at(-1))).toBe('finished');
  }
}, 150_000);

describe('Live Activity for every runtime (package 3.3)', () => {
  it('every runtime has a row, and its sessions say where their activity comes from and what is not known, in its own terms', () => {
    for (const r of RUNTIMES) expect(ACTIVITY[r.name], `${r.name} has no Live Activity row`).toBeDefined();
    for (const r of RUNTIMES) {
      const reach = activityReach(r.provider, r.localRuntime);
      expect(reach.source, r.name).toBe(r.provider === 'claude' || r.provider === 'codex' ? 'transcript' : 'runtime-events');
      expect(reach.reports.length, r.name).toBeGreaterThan(20); expect(reach.unknown.length, r.name).toBeGreaterThan(5);
    }
  });

  it('walks every runtime through the real managed service and Live Activity: each one\'s own report of a read and an edit, and nothing more', async () => {
    const f = fixture({ real: true });
    for (const r of RUNTIMES) { const s = ACTIVITY_SCRIPT[r.name]; if (s) f.scripted[r.name]!.script = s; }
    for (const r of RUNTIMES) {
      const row = ACTIVITY[r.name]!;
      // the real Grok and Cursor stand-ins edit README.md when asked ("[edit]"); Strata's stand-in model reads, then writes
      const agent = f.make(r, r.provider === 'local' && r.localRuntime === 'strata' ? 'restricted' : r.provider === 'claude' ? 'restricted' : r.provider === 'antigravity' ? 'restricted' : 'standard', 'edit', r.provider === 'grok' || r.name === 'local:strata' ? { approvals: 'scoped' } : {});
      if (r.name === 'local:strata') { await f.turn(agent.id, 'read README.md'); await f.turn(agent.id, 'write notes.md'); }
      else await f.turn(agent.id, r.provider === 'grok' || r.provider === 'cursor' ? 'Look at the readme. [edit]' : r.provider === 'opencode' ? 'Read private.txt, then write notes.md. [edit]' : 'Read the readme, then write notes.');
      const feed = await f.h.ctx.activity!.feed({ session: agent.key, windowMin: 60, limit: 50 });
      const view = feed.sessions.find((x) => x.key === agent.key);
      // where it comes from, said in its own terms; a runtime with no transcript Agentic OS reads never reads as one
      if (r.provider === 'claude' || r.provider === 'codex') expect(view?.coverage.transcript, r.name).not.toBe('runtime-events');
      else expect(view?.coverage, r.name).toMatchObject({ transcript: 'runtime-events', live: 'reported', detail: expect.stringMatching(/writes no transcript Lattice Aspect reads, so this is .* Not known: /) });
      const work = feed.events.filter((e) => e.category === 'read' || e.category === 'edit');
      // the read: the file its report names, or none when it names none
      const reads = work.filter((e) => e.category === 'read');
      expect(reads.length, `${r.name}: a read`).toBeGreaterThan(0);
      expect(reads.map(fileOf), `${r.name}: what its read names`).toContain(row.read);
      if (row.read === null) expect(reads.find((e) => !e.target.path)?.target.unresolved, r.name).toBe('a file it did not name');
      // the edit: applied only on the runtime's own completed result, and only to the file its report names
      const edit = work.find((e) => e.category === 'edit');
      expect(edit, `${r.name}: an edit`).toBeDefined();
      expect(fileOf(edit!), `${r.name}: the file its edit names`).toBe(row.edit.file);
      expect(edit!.change?.applied, `${r.name}: applied`).toBe(row.edit.applied);
      // keyed by the agent's own key (the conversation, the Canvas card and the panel name the same agent), observed only
      for (const e of work) { expect(e.sessionKey, r.name).toBe(agent.key); expect(e.attribution, r.name).toBe('provider'); expect(e.basis, r.name).not.toBe('inferred'); }
      // the evidence route answers for it, from what its runtime reported (no transcript to read back for the newer ones)
      const evidence = await f.h.ctx.activity!.evidence(edit!.id);
      expect(evidence.event.id, r.name).toBe(edit!.id);
      if (r.provider !== 'claude' && r.provider !== 'codex') expect(evidence.open.note, r.name).toMatch(/writes no transcript Lattice Aspect reads: its conversation in Lattice Aspect shows this call/);
      // and the Canvas card's line comes from the same events
      expect(f.h.ctx.activity!.cardActivity(agent.key).state, r.name).toBe('active');
    }
  }, 400_000);

  it('an agy step that is not done is running while its turn runs, never done, and closed as not known when the turn ends; a Strata tool that failed is failed, with its own words', async () => {
    const f = fixture();
    const gemini = RUNTIMES.find((r) => r.name === 'antigravity')!, strata = RUNTIMES.find((r) => r.name === 'local:strata')!;
    const a = f.make(gemini, 'restricted', 'review'), b = f.make(strata, 'restricted', 'review');
    let during: ActivityEvent | undefined;
    f.scripted.antigravity!.script = async (s, sink) => {
      sink.event(agyToolEvent({ step_index: 4, state: 'ACTIVE', step_type: 'VIEW_FILE', tool_name: 'view_file' }, `conv:${s.actionId}`)!);
      during = (await f.h.ctx.activity!.feed({ session: a.key, windowMin: 60 })).events.find((e) => e.category === 'read');
    };
    f.scripted['local:strata']!.script = (s, sink) => {
      sink.event({ kind: 'tool', text: 'read_file', sourceId: 'c1:started', itemId: 'c1', nativeTurnId: 't', detail: { phase: 'started', tool: 'read_file', input: { path: 'missing.md' } } });
      sink.event({ kind: 'tool', text: 'read_file', sourceId: 'c1:completed', itemId: 'c1', nativeTurnId: 't', detail: { phase: 'completed', tool: 'read_file', ok: false, output: 'missing.md does not exist.' } });
    };
    await f.turn(a.id, 'Look.'); await f.turn(b.id, 'Look.');
    expect(during).toMatchObject({ status: 'running', coverage: 'call-only', target: { unresolved: 'a file it did not name' } });
    // its turn ended with the step never reported done (review of package 3.3): closed, its outcome not known
    const closed = (await f.h.ctx.activity!.feed({ session: a.key, windowMin: 60 })).events.find((e) => e.category === 'read')!;
    expect(closed).toMatchObject({ id: during!.id, status: 'unknown', target: { unresolved: 'a file it did not name' } });
    expect(f.h.ctx.activity!.cardActivity(a.key).open).toBeUndefined();
    const failed = (await f.h.ctx.activity!.feed({ session: b.key, windowMin: 60 })).events.find((e) => e.category === 'read')!;
    expect(failed).toMatchObject({ status: 'failed', coverage: 'complete', error: 'missing.md does not exist.' });
    expect(path.basename(failed.target.path!)).toBe('missing.md');
  }, 60_000);

  it('the calls of a turn that ended are closed with it (review of package 3.3): a stopped turn\'s open edit is interrupted, and no card keeps "Editing" after it', async () => {
    const f = fixture();
    const hermes = RUNTIMES.find((r) => r.name === 'local:hermes')!;
    const agent = f.make(hermes, 'standard', 'edit');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(() => release());
    let open: ActivityEvent | undefined, during: CardActivity | undefined;
    f.scripted['local:hermes']!.script = async (s, sink) => {
      const u = new AcpUpdates(sink, () => `session:${s.actionId}`, 'Hermes');
      u.update({ sessionUpdate: 'tool_call', toolCallId: 'edit-open', title: 'Write notes.md', kind: 'edit', status: 'pending', locations: [{ path: path.join(s.cwd, 'notes.md') }] });
      open = (await f.h.ctx.activity!.feed({ session: agent.key, windowMin: 60 })).events.find((e) => e.category === 'edit');
      during = f.h.ctx.activity!.cardActivity(agent.key);
      await held;
    };
    await f.managed.send(agent.id, { idempotencyKey: randomUUID(), text: 'Write the notes.' });
    await waitFor(() => during, 30_000);
    expect(open).toMatchObject({ status: 'running' });
    expect(during).toMatchObject({ open: true, line: expect.stringMatching(/^Editing /) });
    await f.managed.interrupt(agent.id);
    await waitFor(() => (['interrupted', 'finished', 'failed', 'unknown'].includes(f.managed.get(agent.id).execution) ? true : undefined), 30_000);
    expect(f.managed.get(agent.id).execution).toBe('interrupted');
    const edit = (await f.h.ctx.activity!.feed({ session: agent.key, windowMin: 60 })).events.find((e) => e.id === open!.id)!;
    expect(edit).toMatchObject({ status: 'interrupted', change: { applied: 'unknown' } });
    const card = f.h.ctx.activity!.cardActivity(agent.key);
    expect(card.open).toBeUndefined();
    expect(card.line).not.toMatch(/^Editing /);
  }, 60_000);

  it('an edit Lattice Aspect refused stays declined when the runtime later reports it completed (review of package 3.3): its own answer is the stronger evidence', async () => {
    const f = fixture();
    const hermes = RUNTIMES.find((r) => r.name === 'local:hermes')!;
    const agent = f.make(hermes, 'standard', 'edit');
    f.scripted['local:hermes']!.script = (s, sink) => {
      const u = new AcpUpdates(sink, () => `session:${s.actionId}`, 'Hermes');
      const note = path.join(s.cwd, 'notes.md'), other = path.join(s.cwd, 'other.md');
      u.update({ sessionUpdate: 'tool_call', toolCallId: 'edit-refused', title: 'Write notes.md', kind: 'edit', status: 'pending', locations: [{ path: note }] });
      // what the adapters do when Agentic OS (or the person, through it) answers its permission request with a refusal
      u.refused('edit-refused');
      u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-refused', status: 'completed' });
      // an edit that was not refused is applied on its own completed report, as before
      u.update({ sessionUpdate: 'tool_call', toolCallId: 'edit-ok', title: 'Write other.md', kind: 'edit', status: 'pending', locations: [{ path: other }] });
      u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-ok', status: 'completed' });
    };
    await f.turn(agent.id, 'Write the notes.');
    const edits = (await f.h.ctx.activity!.feed({ session: agent.key, windowMin: 60 })).events.filter((e) => e.category === 'edit');
    expect(edits.find((e) => fileOf(e) === 'notes.md')).toMatchObject({ status: 'declined', change: { applied: 'declined' } });
    expect(edits.find((e) => fileOf(e) === 'other.md')).toMatchObject({ status: 'succeeded', change: { applied: 'confirmed' } });
  }, 60_000);
});

describe('the Orchestrator role for every runtime (package 3.3)', () => {
  it('every runtime has a row, the shared rule agrees with it, and the declarations say the same', () => {
    for (const r of RUNTIMES) expect(LEAD[r.name], `${r.name} has no Orchestrator row`).toBeDefined();
    for (const r of RUNTIMES) for (const row of LEAD[r.name]!) {
      const cfg = { access: row.access, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) };
      if (row.leads instanceof RegExp) { expect(leadProblem(r.provider, cfg), r.name).toMatch(row.leads); expect(appToolsChannel(r.provider, cfg), r.name).toBeUndefined(); }
      else { expect(leadProblem(r.provider, cfg), r.name).toBeUndefined(); expect(appToolsChannel(r.provider, cfg), r.name).toBe(row.leads); }
    }
    // what keeps each one that may lead from writing project files (review of package 3.3): Agentic OS's own hold where it
    // holds it, the runtime's own mode or the owner's own rules, said as theirs, where those decide
    for (const r of RUNTIMES) for (const row of LEAD[r.name]!) {
      const cfg = { access: row.access, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) };
      if (row.leads instanceof RegExp) { expect(leadWrites(r.provider, cfg), r.name).toBeUndefined(); continue; }
      expect(leadWrites(r.provider, cfg), `${r.name} (${row.access})`).toMatch(WRITES[r.name]!);
    }
    // set to Trusted in Standard Local an Orchestrator has every tool of its runtime (the owner, 2026-11-12), every runtime alike
    for (const r of RUNTIMES) for (const row of LEAD[r.name]!) {
      if (row.leads instanceof RegExp || row.access !== 'standard') continue;
      expect(leadWrites(r.provider, { access: 'standard', approvals: 'trusted', ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) }), r.name).toMatch(/^Set to Trusted, it has every tool of its runtime in its (Coordinate|Review) role .*, so it can write project files: the role says what it is asked to do, not what it may use\.$/);
    }
    // who may lead: every teammate runtime, in every mode (2026-11-20)
    expect([...ORCHESTRATOR_RUNTIMES].sort()).toEqual([...TEAM_RUNTIMES].sort());
    const declared = Object.fromEntries(runtimeDeclarations().map((d) => [d.key, d.capabilities.team]));
    for (const r of RUNTIMES) {
      const key = runtimeKey(r.provider, r.localRuntime), team = declared[key]!;
      expect(team.detail, key).toMatch(LEAD[r.name]!.some((x) => typeof x.leads === 'string') ? /Orchestrator/ : /cannot lead/);
      expect(team.detail ?? '', key).not.toMatch(/audit/);
    }
    expect(Object.keys(declared).sort()).toEqual([...RUNTIME_KEYS].sort());
  });

  it('walks every runtime: who may lead is set as Orchestrator and reaches its tools by its own channel; the others are refused, saying why, and nothing changes', async () => {
    const f = fixture();
    const sub = f.make(RUNTIMES.find((r) => r.name === 'claude')!, 'restricted', 'edit');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Parity team', objective: 'Every runtime may try to lead.', projectId: 'parity-project', participants: [{ sessionId: sub.id, handle: 'builder' }] });
    for (const r of RUNTIMES) for (const row of LEAD[r.name]!) {
      const label = `${r.name} (${row.access})`;
      const lead = f.make(r, row.access, 'review');
      if (row.leads instanceof RegExp) {
        expect(() => f.rooms.teams.setOrchestrator(team.team.id, { key: randomUUID(), sessionId: lead.id }), label).toThrow(row.leads);
        expect(f.rooms.teams.team(team.team.id).orchestrator, label).toBeUndefined();
        continue;
      }
      const snap = f.rooms.teams.setOrchestrator(team.team.id, { key: randomUUID(), sessionId: lead.id });
      const pid = snap.team.orchestrator!.participantId;
      // its protocol names the tools as its runtime sees them
      const protocol = f.rooms.teams.protocol(f.rooms.teams.team(team.team.id), pid);
      expect(protocol, label).toMatch(r.provider === 'claude' ? /mcp__agentic_os__<name>/ : r.provider === 'codex' ? /agentic_os_<name>/ : row.leads === 'bridge' ? new RegExp(`the tools of the ${TOOL_BRIDGE_NAME} MCP server Lattice Aspect gives you`) : /Lattice Aspect's tools beside your file tools/);
      // a turn: the Orchestrator's tools by its runtime's channel, answered by the team service for this team only
      let answered: string | undefined;
      f.scripted[r.name]!.script = async (spec) => {
        const tools: HostTools | undefined = row.leads === 'bridge' ? f.registry.resolve(spec.toolBridge?.env[TURN_TOOLS_TOKEN_ENV])?.turn?.tools : spec.hostTools;
        answered = (await tools?.call('team_status', {}, { callId: `status-${r.name}` }))?.text;
      };
      await f.turn(lead.id, 'Plan the work.');
      const spec = f.scripted[r.name]!.received.at(-1)!;
      expect(spec.hostTools?.specs.map((t) => t.name), label).toEqual(expect.arrayContaining(['team_status', 'create_task', 'start_task', 'configure_agent', 'request_permission', 'report']));
      if (row.leads === 'bridge') expect(spec.toolBridge?.name, label).toBe(TOOL_BRIDGE_NAME); else expect(spec.toolBridge, label).toBeUndefined();
      expect(answered, label).toMatch(/Your scope: you may /);
      f.rooms.teams.removeOrchestrator(team.team.id);
    }
  }, 120_000);

  it('a bridged Orchestrator never widens what a Trusted teammate may do: a wider network becomes a request to the owner, and nothing changes; a role adds no tool to a Trusted agent, so a role change inside its envelope applies', async () => {
    const f = fixture();
    const claude = RUNTIMES.find((r) => r.name === 'claude')!, grok = RUNTIMES.find((r) => r.name === 'grok')!;
    const trusted = f.make(claude, 'standard', 'review', { approvals: 'trusted', network: 'ask' });
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Trusted team', objective: 'Safety.', projectId: 'parity-project', participants: [{ sessionId: trusted.id, handle: 'reader' }] });
    const lead = f.make(grok, 'standard', 'review');
    f.rooms.teams.setOrchestrator(team.team.id, { key: randomUUID(), sessionId: lead.id });
    let answer: string | undefined, args: Record<string, unknown> = { agent: 'reader', network: 'on' };
    f.scripted.grok!.script = async (spec) => { answer = (await f.registry.resolve(spec.toolBridge?.env[TURN_TOOLS_TOKEN_ENV])?.turn?.tools.call('configure_agent', args, { callId: randomUUID() }))?.text; };
    await f.turn(lead.id, 'Let the reader use the network.');
    expect(answer).toBeDefined();
    expect(f.managed.get(trusted.id).config).toMatchObject({ policy: 'review', approvals: 'trusted', network: 'ask' });
    const waiting = f.rooms.teams.snapshot(team.team.id).orchestration?.requests ?? [];
    expect(waiting.map((q) => q.title)).toEqual([expect.stringMatching(/^Change @reader: .*for an agent that runs Trusted: uses the network \(only the user decides that\)/)]);
    // Trusted in Standard Local has every tool in any role (the owner, 2026-11-12), so the Edit role widens nothing: inside the
    // envelope (edits allowed) the Orchestrator's change applies, and its activity line says the agent runs Trusted
    args = { agent: 'reader', role: 'edit' };
    await f.turn(lead.id, 'Let the reader take the Edit role.');
    expect(answer).toMatch(/^Reconfigured @reader/);
    expect(f.managed.get(trusted.id).config).toMatchObject({ role: 'edit', policy: 'workspace', approvals: 'trusted' });
    expect(f.rooms.teams.snapshot(team.team.id).activity.map((a) => a.text).join('\n')).toMatch(/reconfigured @reader within its envelope: role edit\. @reader runs Trusted: its edits and commands run without asking and act as you\./);
  }, 60_000);
});

describe('the gateway\'s create_team for every runtime (package 3.3)', () => {
  it('walks every runtime: made with Project Restricted files and the network off, nothing sent; or refused with the runtime\'s own limit, nothing created', async () => {
    for (const r of RUNTIMES) expect(GATEWAY[r.name], `${r.name} has no create_team row`).toBeDefined();
    const { app, config, ctx, root } = testApp();
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(config.dataDir) };
    const cwd = path.join(root, 'work'); fs.mkdirSync(cwd);
    ctx.store.state.projects.push({ id: 'p-parity', name: 'Parity', rootPath: cwd, archived: false } as never);
    for (const [i, r] of RUNTIMES.entries()) {
      const before = ctx.agents.managed!.all().length;
      const member = { provider: r.provider, title: 'Reviewer', handle: `m${i}`, role: 'review', model: MODEL[r.name] };
      const res = await call(app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: `parity-team-${String(i).padStart(4, '0')}`, name: `Parity ${r.name}`, project: 'Parity', members: [member] }, headers);
      expect(res.status, r.name).toBe(200);
      const row = GATEWAY[r.name]!;
      if (row instanceof RegExp) {
        expect(res.json, r.name).toMatchObject({ created: false, team: null, reason: expect.stringMatching(row) });
        expect(gatewayMemberProblem(member as never), r.name).toMatch(row);
        expect(ctx.agents.managed!.all().length, `${r.name}: nothing created`).toBe(before);
        continue;
      }
      expect(res.json, r.name).toMatchObject({ created: true, team: { members: [{ handle: `m${i}`, provider: r.provider, role: 'review' }] } });
      const snap = ctx.rooms!.teams.snapshot(res.json.team.id);
      for (const p of snap.participants) {
        const s = ctx.agents.managed!.get(p.sessionId);
        expect(s.config, r.name).toMatchObject({ access: 'restricted', network: 'off' });
        expect(ctx.agents.managed!.snapshot(s.id).actions, `${r.name}: nothing sent`).toEqual([]);
      }
      expect(ctx.rooms!.transcripts().find((t) => t.room.id === res.json.team.conversationId)!.messages, r.name).toEqual([]);
    }
    // Gemini and Strata review or edit; a Strata member needs a strata: model
    expect(gatewayMemberProblem({ provider: 'antigravity', handle: 'g', role: 'test', model: 'gemini' })).toMatch(/reviews or edits; the Test role is not offered/);
    expect(gatewayMemberProblem({ provider: 'local', handle: 'l', role: 'edit' })).toMatch(/name a Local · Strata model as strata:<id>/);
  }, 60_000);

  it('a refusal creates nothing (review of package 3.3): a member that creating would refuse leaves no agent and no worktree behind, and a create that still refuses takes back what the request made', async () => {
    const h = testApp({ modulesOff: ['local-models'] }); void h.ctx.rooms.stop();
    h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
    // a git project, so an editing member gets its own worktree (under the test's own folder)
    const repo = path.join(h.root, 'repo'); fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'baseline']]) git(repo, ...args);
    h.ctx.store.state.projects.push({ id: 'p-repo', name: 'Repo', rootPath: repo, archived: false } as never);
    const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, worktrees, adapters: { claude: new Scripted('claude'), local: new Scripted('local') }, runtimeOff: (p) => (p === 'local' && !h.ctx.modules.on('local-models') ? moduleOffText('local-models') : undefined), checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
    rooms.start();
    h.ctx.agents.managed = managed; h.ctx.worktrees = worktrees; h.ctx.rooms = rooms;
    cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(h.config.dataDir) };
    const linked = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length - 1;
    const builder = { provider: 'claude', title: 'Builder', handle: 'builder', role: 'edit', model: 'claude-fixture' };
    const checker = { provider: 'local', title: 'Checker', handle: 'checker', role: 'review', model: `strata:${STANDIN_MODEL}` };
    const team = (requestId: string, members: unknown[]) => call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId, name: 'Refusals', project: 'Repo', members }, headers);

    // the second member's runtime is off: refused before the first is made, naming the member and the module
    const refused = await team('refusal-team-0001', [builder, checker]);
    expect(refused.status).toBe(200);
    expect(refused.json).toMatchObject({ created: false, team: null });
    expect(refused.json.reason).toBe(`@checker: ${moduleOffText('local-models')} Nothing was created.`);
    expect(managed.all()).toEqual([]);
    expect(linked()).toBe(0);

    // the same through add_team_members, to a team the caller created
    const made = await team('refusal-team-0002', [{ ...builder, role: 'review' }]);
    expect(made.json.created).toBe(true);
    const count = managed.all().length;
    const added = await call(h.app, 'POST', `/api/platform/mcp/teams/${made.json.team.id}/members`, { from: 'aura', requestId: 'refusal-add-0001', members: [{ ...builder, handle: 'second' }, checker] }, headers);
    expect(added.json).toMatchObject({ created: false, team: null, reason: `@checker: ${moduleOffText('local-models')} Nothing was created.` });
    expect(managed.all().length).toBe(count);
    expect(linked()).toBe(0);

    // the backstop: a create that refuses after the first member (and its worktree) was made takes both back
    const real = managed.create.bind(managed);
    let creates = 0;
    managed.create = ((input) => { if (++creates === 2) throw Object.assign(new Error('Refused here for the test.'), { code: 'UNAVAILABLE' }); return real(input); }) as typeof managed.create;
    try {
      const late = await team('refusal-team-0003', [builder, { ...builder, handle: 'other', title: 'Other' }]);
      expect(late.json).toMatchObject({ created: false, team: null, reason: 'Refused here for the test. Nothing was kept: what this request made before it was taken back.' });
    } finally { managed.create = real; }
    expect(creates).toBe(2);
    expect(managed.all().length).toBe(count);
    expect(linked()).toBe(0);

    // with nothing refused, the editing member is made in its own worktree
    const ok = await team('refusal-team-0004', [builder]);
    expect(ok.json.created).toBe(true);
    expect(managed.all().length).toBe(count + 1);
    expect(linked()).toBe(1);
  }, 120_000);

  it('MCP create_team and add_team_members refuse worktree CONFLICT/fail-closed errors and roll back earlier members instead of silently falling back to shared (Stage 2 Candidate 2)', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
    const exe = gitExecutable();
    if (!exe) throw new Error('git executable required for MCP isolation test');
    const runGit = (cwd: string, ...args: string[]) => execFileSync(exe, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();

    // 1. Non-git folder (UNSUPPORTED) -> create_team legitimately falls back to shared isolation.
    const nonGitDir = path.join(h.root, 'non-git'); fs.mkdirSync(nonGitDir); fs.writeFileSync(path.join(nonGitDir, 'README.md'), '# Plain\n');
    h.ctx.store.state.projects.push({ id: 'p-plain', name: 'Plain', rootPath: nonGitDir, archived: false } as never);

    // 2. Git repo project -> editing members require worktrees.
    const repo = path.join(h.root, 'iso-repo'); fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'baseline']]) runGit(repo, ...args);
    h.ctx.store.state.projects.push({ id: 'p-iso', name: 'IsoRepo', rootPath: repo, archived: false } as never);

    const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, worktrees, adapters: { claude: new Scripted('claude') }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
    rooms.start();
    h.ctx.agents.managed = managed; h.ctx.worktrees = worktrees; h.ctx.rooms = rooms;
    cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });

    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(h.config.dataDir) };
    const linked = () => runGit(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length - 1;
    const editor = (handle: string) => ({ provider: 'claude', title: `Editor ${handle}`, handle, role: 'edit', model: 'claude-fixture' });

    // 1. Non-git project: create_team falls back cleanly to shared.
    const sharedRes = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'iso-shared-0001', name: 'Plain Team', project: 'Plain', members: [editor('e1')] }, headers);
    expect(sharedRes.status).toBe(200);
    expect(sharedRes.json.created).toBe(true);
    expect(rooms.teams.team(sharedRes.json.team.id).isolation).toBe('shared');
    const baselineSessions = managed.all().length;

    // 2. Git project: CONFLICT on 2nd editor in create_team -> MUST refuse (created: false) and roll back 1st editor & worktree.
    const realEnsure = worktrees.ensure.bind(worktrees);
    let ensureCalls = 0;
    worktrees.ensure = (async (input, opts) => {
      ensureCalls++;
      if (input.handle === 'e2') throw coded('Injected worktree conflict on e2.', 'CONFLICT');
      return realEnsure(input, opts);
    }) as typeof worktrees.ensure;
    try {
      const conflictTeam = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'iso-conflict-0001', name: 'Conflict Team', project: 'IsoRepo', members: [editor('e1'), editor('e2')] }, headers);
      expect(conflictTeam.status).toBe(200);
      expect(conflictTeam.json).toMatchObject({ created: false, team: null });
      expect(conflictTeam.json.reason).toMatch(/Injected worktree conflict on e2/);
      expect(managed.all().length).toBe(baselineSessions);
      expect(linked()).toBe(0);
    } finally { worktrees.ensure = realEnsure; }
    expect(ensureCalls).toBe(2);

    // 2b. Fail-closed error (even if coded UNSUPPORTED) on 1st editor in create_team -> MUST refuse, never fall back to shared.
    worktrees.ensure = (async () => {
      throw markFailClosedWorktreeError(coded('Fail-closed worktree refusal.', 'UNSUPPORTED'));
    }) as typeof worktrees.ensure;
    try {
      const fcTeam = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'iso-failclosed-0001', name: 'FailClosed Team', project: 'IsoRepo', members: [editor('fc1')] }, headers);
      expect(fcTeam.status).toBe(200);
      expect(fcTeam.json).toMatchObject({ created: false, team: null });
      expect(fcTeam.json.reason).toMatch(/Fail-closed worktree refusal/);
      expect(managed.all().length).toBe(baselineSessions);
      expect(linked()).toBe(0);
    } finally { worktrees.ensure = realEnsure; }

    // 3. Create a legitimate worktree-isolated team on IsoRepo, then test add_team_members refusal on CONFLICT and UNSUPPORTED.
    const isoTeamRes = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'iso-ok-0001', name: 'Iso Team', project: 'IsoRepo', members: [editor('lead1')] }, headers);
    expect(isoTeamRes.json.created).toBe(true);
    const isoTeamId = isoTeamRes.json.team.id as string;
    expect(rooms.teams.team(isoTeamId).isolation).toBe('worktree');
    const afterOkSessions = managed.all().length;
    expect(linked()).toBe(1);

    // 3a. add_team_members CONFLICT -> MUST refuse with zero un-isolated member added and roll back any earlier member/worktree.
    worktrees.ensure = (async (input, opts) => {
      if (input.handle === 'bad2') throw coded('Injected add-member conflict on bad2.', 'CONFLICT');
      return realEnsure(input, opts);
    }) as typeof worktrees.ensure;
    try {
      const addConflict = await call(h.app, 'POST', `/api/platform/mcp/teams/${isoTeamId}/members`, { from: 'aura', requestId: 'iso-add-conflict-0001', members: [editor('good1'), editor('bad2')] }, headers);
      expect(addConflict.status).toBe(200);
      expect(addConflict.json).toMatchObject({ created: false, team: null });
      expect(addConflict.json.reason).toMatch(/Injected add-member conflict on bad2/);
      expect(managed.all().length).toBe(afterOkSessions);
      expect(linked()).toBe(1);
      expect(rooms.teams.team(isoTeamId).participants.map((p) => p.handle)).toEqual(['lead1']);
    } finally { worktrees.ensure = realEnsure; }

    // 3b. add_team_members UNSUPPORTED on an already worktree-isolated team -> MUST refuse (allowSharedFallback: false) with zero un-isolated member added.
    worktrees.ensure = (async () => {
      throw coded('Project is no longer a git repo.', 'UNSUPPORTED');
    }) as typeof worktrees.ensure;
    try {
      const addUnsup = await call(h.app, 'POST', `/api/platform/mcp/teams/${isoTeamId}/members`, { from: 'aura', requestId: 'iso-add-unsup-0001', members: [editor('bad3')] }, headers);
      expect(addUnsup.status).toBe(200);
      expect(addUnsup.json).toMatchObject({ created: false, team: null });
      expect(addUnsup.json.reason).toMatch(/Project is no longer a git repo/);
      expect(managed.all().length).toBe(afterOkSessions);
      expect(linked()).toBe(1);
      expect(rooms.teams.team(isoTeamId).participants.map((p) => p.handle)).toEqual(['lead1']);
    } finally { worktrees.ensure = realEnsure; }
  }, 120_000);

  it('Section 26 carried A: MCP partial-crash replay preserves existing member isolation, rolls back newly created members, and teams.create refuses contradictory shared label', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
    const exe = gitExecutable();
    if (!exe) throw new Error('git executable required for MCP partial-replay test');
    const runGit = (cwd: string, ...args: string[]) => execFileSync(exe, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();

    const nonGitDir = path.join(h.root, 'plain-replay'); fs.mkdirSync(nonGitDir); fs.writeFileSync(path.join(nonGitDir, 'README.md'), '# Plain\n');
    h.ctx.store.state.projects.push({ id: 'p-plain-replay', name: 'PlainReplay', rootPath: nonGitDir, archived: false } as never);

    const repo = path.join(h.root, 'replay-repo'); fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'README.md'), '# ReplayRepo\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'baseline']]) runGit(repo, ...args);
    h.ctx.store.state.projects.push({ id: 'p-replay', name: 'ReplayRepo', rootPath: repo, archived: false } as never);

    const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, worktrees, adapters: { claude: new Scripted('claude') }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
    rooms.start();
    h.ctx.agents.managed = managed; h.ctx.worktrees = worktrees; h.ctx.rooms = rooms;
    cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });

    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(h.config.dataDir) };
    const linked = () => runGit(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length - 1;
    const editor = (handle: string) => ({ provider: 'claude', title: `Editor ${handle}`, handle, role: 'edit', model: 'claude-fixture' });
    const realEnsure = worktrees.ensure.bind(worktrees);
    const realDescribe = worktrees.describe.bind(worktrees);

    // 1. Partial-crash replay (2 editors): @alice already exists from attempt 1 with an isolated worktree;
    // on replay @bob hits UNSUPPORTED. Must refuse (created: false), never fall back to shared, and keep @alice intact.
    const req1 = 'replay-partial-0001';
    const teamKey1 = `mcp-team:aura:${req1}`;
    const aliceWt = await worktrees.ensure({ projectRoot: repo, teamKey: teamKey1, handle: 'alice' });
    const aliceSession = managed.create({
      idempotencyKey: `${teamKey1}:alice`,
      provider: 'claude',
      title: 'Replay Team 1 · Editor alice',
      projectId: 'p-replay',
      workRoot: aliceWt.cwd,
      config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const teamsBefore1 = rooms.teams.list().length;
    worktrees.ensure = (async (input, opts) => {
      if (input.handle === 'bob') throw coded('Repository temporarily unsupported on replay.', 'UNSUPPORTED');
      return realEnsure(input, opts);
    }) as typeof worktrees.ensure;
    try {
      const res1 = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: req1, name: 'Replay Team 1', project: 'ReplayRepo', members: [editor('alice'), editor('bob')] }, headers);
      expect(res1.status).toBe(200);
      expect(res1.json).toMatchObject({ created: false, team: null });
      expect(res1.json.reason).toMatch(/Repository temporarily unsupported on replay/);
      expect(rooms.teams.list().length).toBe(teamsBefore1);
      expect(managed.sessionForKey(`${teamKey1}:alice`)?.id).toBe(aliceSession.id);
      expect(managed.sessionForKey(`${teamKey1}:bob`)).toBeUndefined();
      expect(fs.existsSync(path.join(aliceWt.path, '.git'))).toBe(true);
      expect(linked()).toBe(1);
    } finally { worktrees.ensure = realEnsure; }

    // 2. Partial-crash replay (3 editors): @alice pre-exists with worktree, @bob is newly created with a new worktree,
    // @carol fails with UNSUPPORTED. Must refuse, roll back @bob + @bob's worktree, and preserve @alice + @alice's worktree.
    const req2 = 'replay-partial-0002';
    const teamKey2 = `mcp-team:aura:${req2}`;
    const alice2Wt = await worktrees.ensure({ projectRoot: repo, teamKey: teamKey2, handle: 'alice2' });
    const alice2Session = managed.create({
      idempotencyKey: `${teamKey2}:alice2`,
      provider: 'claude',
      title: 'Replay Team 2 · Editor alice2',
      projectId: 'p-replay',
      workRoot: alice2Wt.cwd,
      config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const linkedBefore2 = linked();
    worktrees.ensure = (async (input, opts) => {
      if (input.handle === 'carol2') throw coded('Unsupported during 3-member replay.', 'UNSUPPORTED');
      return realEnsure(input, opts);
    }) as typeof worktrees.ensure;
    try {
      const res2 = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: req2, name: 'Replay Team 2', project: 'ReplayRepo', members: [editor('alice2'), editor('bob2'), editor('carol2')] }, headers);
      expect(res2.status).toBe(200);
      expect(res2.json).toMatchObject({ created: false, team: null });
      expect(res2.json.reason).toMatch(/Unsupported during 3-member replay/);
      expect(rooms.teams.list().length).toBe(teamsBefore1);
      expect(managed.sessionForKey(`${teamKey2}:alice2`)?.id).toBe(alice2Session.id);
      expect(managed.sessionForKey(`${teamKey2}:bob2`)).toBeUndefined();
      expect(managed.sessionForKey(`${teamKey2}:carol2`)).toBeUndefined();
      expect(fs.existsSync(path.join(alice2Wt.path, '.git'))).toBe(true);
      expect(linked()).toBe(linkedBefore2);
    } finally { worktrees.ensure = realEnsure; }

    // 3a. Degraded describe(): even when worktrees.describe() returns undefined on replay, @alice's existing session cwd
    // differs from real(project.rootPath), so shared fallback is still refused.
    worktrees.describe = (() => undefined) as typeof worktrees.describe;
    worktrees.ensure = (async () => {
      throw coded('Degraded repo unsupported.', 'UNSUPPORTED');
    }) as typeof worktrees.ensure;
    try {
      const res3a = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: req1, name: 'Replay Team 1', project: 'ReplayRepo', members: [editor('alice'), editor('bob')] }, headers);
      expect(res3a.status).toBe(200);
      expect(res3a.json).toMatchObject({ created: false, team: null });
      expect(res3a.json.reason).toMatch(/Degraded repo unsupported/);
      expect(rooms.teams.list().length).toBe(teamsBefore1);
    } finally { worktrees.describe = realDescribe; worktrees.ensure = realEnsure; }

    // 3b. True pre-existing shared session (cwd === real(project.rootPath)) on a non-git folder still allows shared fallback.
    const reqPlain = 'replay-plain-shared-0001';
    const plainKey = `mcp-team:aura:${reqPlain}`;
    managed.create({
      idempotencyKey: `${plainKey}:p1`,
      provider: 'claude',
      title: 'Plain Replay Team · Editor p1',
      projectId: 'p-plain-replay',
      config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const res3b = await call(h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: reqPlain, name: 'Plain Replay Team', project: 'PlainReplay', members: [editor('p1'), editor('p2')] }, headers);
    expect(res3b.status).toBe(200);
    expect(res3b.json.created).toBe(true);
    expect(rooms.teams.team(res3b.json.team.id).isolation).toBe('shared');

    // 4. teams.create() direct invariant: passing isolation: 'shared' while a participant already has a workRoot MUST throw CONFLICT and create zero team.
    const teamsBefore4 = rooms.teams.list().length;
    let directErr: unknown;
    try {
      rooms.teams.create({
        idempotencyKey: 'direct-shared-contradiction-0001',
        name: 'Contradictory Shared Team',
        objective: 'Should refuse',
        projectId: 'p-replay',
        isolation: 'shared',
        participants: [{ sessionId: aliceSession.id, handle: 'alice', role: 'Editor' }],
      });
    } catch (err) {
      directErr = err;
    }
    expect(directErr).toBeInstanceOf(Error);
    expect((directErr as { code?: string }).code).toBe('CONFLICT');
    expect(rooms.teams.list().length).toBe(teamsBefore4);
  }, 120_000);
});

describe('attachments for every runtime (package 3.3)', () => {
  it('walks every runtime through the real managed service: the files delivered, or refused saying why; images as each runtime takes them', async () => {
    for (const r of RUNTIMES) expect(ATTACH[r.name], `${r.name} has no attachments row`).toBeDefined();
    const f = fixture();
    for (const r of RUNTIMES) for (const row of ATTACH[r.name]!) {
      const label = `${r.name} (${row.access})`;
      const agent = f.make(r, row.access, 'review');
      const text = await f.h.ctx.attachments.add('managed', agent.id, 'brief.md', new Uint8Array(Buffer.from('# Brief\n')));
      const image = await f.h.ctx.attachments.add('managed', agent.id, 'shot.png', new Uint8Array(PNG));
      expect(image.image, label).toBe(true);
      // what the composer says of an attached image before it is sent
      const note = attachmentImageNote(r.provider, r.localRuntime === 'hermes' ? { localRuntime: 'hermes' } : {});
      if (row.images === 'native') expect(note, label).toBeUndefined();
      else if (row.images === 'acp') expect(note, label).toMatch(row.note ?? /is sent an attached image as a picture when it declares image input/);
      else if (row.images === 'server') expect(note, label).toMatch(/is sent an attached image as a picture when its model server says the model takes pictures/);
      else expect(note, label).toMatch(/gets an attached image's path only/);
      if (row.files instanceof RegExp) {
        await expect(f.managed.send(agent.id, { idempotencyKey: randomUUID(), text: 'Read these.', attachments: [text.id, image.id] }), label).rejects.toThrow(row.files);
        expect(f.managed.snapshot(agent.id).actions, `${label}: nothing sent`).toEqual([]);
        continue;
      }
      await f.turn(agent.id, 'Read these.', [text.id, image.id]);
      const spec = f.scripted[r.name]!.received.at(-1)!;
      expect(spec.text, label).toMatch(/\[Lattice Aspect attachments · 2 files/);
      expect(spec.text, label).toContain(path.join(f.h.ctx.attachments.folder('managed', agent.id), text.file));
      expect(spec.attachmentRoots, label).toEqual([f.h.ctx.attachments.folder('managed', agent.id)]);
      expect(spec.text, label).toContain(path.join(f.h.ctx.attachments.folder('managed', agent.id), image.file));
      if (row.images === 'path') expect(spec.attachmentImages, label).toBeUndefined();
      else expect(spec.attachmentImages?.map((i) => i.type), label).toEqual(['image/png']);
    }
  }, 120_000);

  it('ACP runtimes: an attached image goes as image content when the runtime declares image input, else as its path, said', async () => {
    const images = [{ path: path.join(__dirname, 'fixtures', 'fake-grok.cjs'), type: 'image/png' as const }];
    const declared = { agentCapabilities: { promptCapabilities: { image: true } } };
    for (const label of ['Grok', 'Hermes', 'OpenCode']) {
      const sent = acpPrompt('Look.', images, declared, label);
      expect(sent.sent, label).toBe(1); expect(sent.note, label).toBeUndefined();
      expect(sent.prompt.map((b) => b.type), label).toEqual(['text', 'image']);
      const plain = acpPrompt('Look.', images, { agentCapabilities: { promptCapabilities: { image: false } } }, label);
      expect(plain.prompt.map((b) => b.type), label).toEqual(['text']);
      expect(plain.note, label).toBe(`${label} did not declare image input in its ACP answer, so the attached image reached it as a path in the attachments block only.`);
      // more than one message can hold: the rest as paths, said
      const big = acpPrompt('x'.repeat(ACP_IMAGE_BUDGET - 100), images, declared, label);
      expect(big.sent, label).toBe(0); expect(big.note, label).toMatch(/did not fit in one message/);
    }
  });

  it('the real Grok adapter sends an attached image as ACP image content to a Grok that declares image input', async () => {
    const f = fixture({ real: true });
    const grok = RUNTIMES.find((r) => r.name === 'grok')!;
    const agent = f.make(grok, 'standard', 'review');
    const image = await f.h.ctx.attachments.add('managed', agent.id, 'shot.png', new Uint8Array(PNG));
    await f.turn(agent.id, 'What is in the picture?', [image.id]);
    const calls = fs.readFileSync(path.join(f.h.root, 'stand-ins', 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const prompt = calls.find((c) => typeof c.prompt === 'string' && c.prompt.includes('What is in the picture?'));
    expect(prompt?.blocks).toEqual([{ type: 'image', mimeType: 'image/png', bytes: PNG.length }]);
    expect(f.managed.get(agent.id).effective?.runtime).toMatchObject({ imageInput: 'declared in its ACP answer' });
  }, 150_000);
});

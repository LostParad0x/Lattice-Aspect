import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { openCodeTurnTools } from './fixtures/opencode-turn-tools.js';
import { legacyOpenCodeProfile } from './fixtures/opencode-legacy-profile.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import * as runtimeStarter from '../agents/managed/runtime-starter.js';
import * as probeStage from '../agents/managed/opencode-probe-stage.js';
import { RuntimeNotStarted } from '../agents/managed/contract.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OpenCodeManagedAdapter } from '../agents/managed/opencode.js';
import { allowOpenCodeProbeNativeStandIn } from '../agents/managed/opencode-probe-sandbox.js';
import { hostTools } from '../agents/managed/host-tools.js';
import type { TurnToolRegistry } from '../agents/managed/turn-tools.js';
import { RoomService } from '../orchestration/rooms.js';
import { OrchestrationStore } from '../orchestration/store.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';
import type { Project } from '../../shared/types.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

/*
 * OpenCode's private ACP adapter runs through the ordinary managed-service and
 * room path. The provider's registered permission catalogue admits only this
 * explicit Private Standard Local, Network On, Ask configuration.
 *
 * It exercises the actual RoomService -> ManagedSessions durable outbox with
 * an exact private adapter and ACP stand-in. The runtime constructor itself
 * requires a verified private profile, a private cwd and Standard Local
 * access. The persisted session explicitly says Network On and Ask, and the
 * adapter receives and enforces those values.
 */
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { try { for (const close of cleanups.splice(0)) await close(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); } });

function useOpenCodeStandIn(node: string, mode = 'ok') {
  const releaseSandboxStandIn = allowOpenCodeProbeNativeStandIn(FIXTURE);
  cleanups.push(async () => releaseSandboxStandIn());
  const spawnRuntime = runtimeStarter.spawnRuntime;
  vi.spyOn(runtimeStarter, 'spawnRuntime').mockImplementation((runtime, command, ...args) => {
    const sp = runtime === 'opencode' && command.file === node ? { ...command, argv: [FIXTURE, `--fixture-mode=${mode}`, ...command.argv] } : command;
    return spawnRuntime(runtime, sp, ...args);
  });
}

const calls = (root: string) => {
  const file = path.join(root, 'opencode-calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [];
};
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const stop = async (child: ReturnType<typeof spawn>) => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise<void>(resolve => child.once('close', () => resolve())); } };
const bridgeServer = async (registry: TurnToolRegistry, setPort: (port: number) => void) => {
  const bridge = await openCodeTurnTools(registry);
  setPort(bridge.port);
  cleanups.push(bridge.close);
};

function setup(mode = 'ok') {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const privateRoot = tmpDir('aos-opencode-room-prewire-'), work = path.join(privateRoot, 'work'), managedProfiles = path.join(h.config.dataDir, 'managed-opencode');
  fs.mkdirSync(work); fs.mkdirSync(managedProfiles, { recursive: true });
  // The session's managed cwd is inside the adapter's disposable root. The
  // project entry is synthetic and exists only in this test's in-memory store.
  h.config.roots = [...h.config.roots, privateRoot];
  const at = new Date().toISOString();
  h.ctx.store.state.projects.push({ id: 'opencode-private', name: 'OpenCode private fixture', kind: 'software', description: '', rootPath: work, tags: [], archived: false, createdAt: at, updatedAt: at } satisfies Project);
  const adapter = new OpenCodeManagedAdapter({
    bin: { path: process.execPath, prefixArgs: [FIXTURE, `--fixture-mode=${mode}`], needsShell: false, identityFiles: [FIXTURE] },
    // runtimeEnvironment keeps only platform keys; fixture state is derived
    // from the private cwd by fake-opencode.mjs, never a filtered env variable.
    env: { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC },
    privateProfile: osId => ({ path: path.join(managedProfiles, 'profiles', osId), root: managedProfiles, owned: true }),
    privateRoom: true, testOnlyLauncher: true, conformanceFixture: true,
    localRoute: { providerId: 'lattice-local-fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
  });
  let operations = h.ctx.orchestration.store;
  let rooms!: RoomService;
  const deps = () => ({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations, files: h.ctx.files, notes: h.ctx.notes, adapters: { opencode: adapter }, checkWriter: async () => undefined, forcedEndGraceMs: 250,
    hostTools: (session: ManagedSession, action: ManagedAction) => {
      const tools = [...rooms.teams.orchestratorTools(session, action), ...rooms.teams.memberTools(session, action)];
      return tools.length ? hostTools(tools) : undefined;
    }, turnTools: { registry: h.ctx.turnTools },
  });
  let managed = new ManagedSessions(deps());
  rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  const reboot = async () => {
    await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false);
    operations = new OrchestrationStore(h.config.dataDir);
    managed = new ManagedSessions(deps());
    rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
    rooms.start();
  };
  cleanups.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  return { privateRoot, projects: h.ctx.store.state.projects, turnTools: h.ctx.turnTools, config: h.config, get operations() { return operations; }, get managed() { return managed; }, get rooms() { return rooms; }, reboot };
}

it.runIf(process.platform === 'win32')('journals first-send OpenCode preflight progress for both the starter and its joined send', async () => {
  const f = setup('preflight-progress');
  const firstProject = f.projects.find(project => project.id === 'opencode-private')!;
  const secondRoot = path.join(f.privateRoot, 'other-work');
  fs.mkdirSync(secondRoot);
  f.projects.push({ ...firstProject, id: 'opencode-other', rootPath: secondRoot });
  const create = (approvals: 'ask' | 'scoped' | 'trusted', projectId = firstProject.id) => f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: `Private ${approvals} fixture`, projectId,
    config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', policy: 'workspace', access: 'standard', network: 'on', approvals, trustRuntime: true } });
  const ask = create('ask'), scoped = create('scoped', 'opencode-other'), trusted = create('trusted');
  let resumeProbe!: () => void;
  const gate = new Promise<void>(resolve => { resumeProbe = resolve; });
  const allocate = probeStage.allocateOpenCodeProbeStage;
  const stage = vi.spyOn(probeStage, 'allocateOpenCodeProbeStage').mockImplementation(async (...args) => { await gate; args[1].onLocation?.('Lattice Aspect skipped ProgramData. Windows could not verify its access. The check will use Local AppData.'); return allocate(...args); });
  // Only the isolation ACP stand-ins run. After preflight, stop before any ordinary turn transport or provider call.
  const start = vi.spyOn(OpenCodeManagedAdapter.prototype, 'start').mockImplementation(() => { throw new RuntimeNotStarted('Fixture stops after preflight.'); });
  const send = (session: ManagedSession) => f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Inspect the preflight progress.' }, { answer: 'recorded' });
  const progress = (session: ManagedSession, action: ManagedAction) => f.managed.snapshot(session.id).events.filter(event => event.actionId === action.id && event.sourceId === 'runtime-preflight');
  const settled = (action: ManagedAction) => waitFor(() => f.managed.actionOutcome(action.id)?.settled ? true : undefined, 30_000);
  const live: string[] = [];
  const unsubscribe = f.managed.onLive(message => {
    if (message.kind === 'event' && message.event.sourceId === 'runtime-preflight') live.push(message.event.actionId!);
  });
  try {
    const first = await send(ask);
    await waitFor(() => progress(ask, first).length === 1 ? true : undefined, 15_000);
    const joined = await send(scoped);
    await waitFor(() => progress(scoped, joined).length === 1 ? true : undefined, 15_000);
    for (const [session, action] of [[ask, first], [scoped, joined]] as const) {
      expect(progress(session, action)).toMatchObject([{ kind: 'diagnostic', text: expect.stringMatching(/Verifying OpenCode project isolation.*tens of seconds.*about five minutes/) }]);
      const journal = fs.readFileSync(f.operations.managedHistory.eventsFile, 'utf8');
      expect(journal).toContain(progress(session, action)[0]!.id);
      expect(f.managed.actionOutcome(action.id)?.settled).toBeFalsy();
    }
    expect(stage).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    resumeProbe();
    await Promise.all([settled(first), settled(joined)]);
    for (const [session, action] of [[ask, first], [scoped, joined]] as const) {
      expect(progress(session, action)).toHaveLength(1);
      expect(f.managed.snapshot(session.id).events.filter(e => e.actionId === action.id && e.sourceId === 'opencode-storage')).toMatchObject([
        { kind: 'diagnostic', text: expect.stringContaining('skipped ProgramData. Windows could not verify its access. The check will use Local AppData.') },
      ]);
      const saved = f.managed.snapshot(session.id).actions.find(entry => entry.id === action.id)!;
      const [from, to] = saved.timing?.preflight as [number, number];
      expect(to).toBeGreaterThan(from);
    }
    expect(start).toHaveBeenCalledTimes(2);

    const cached = await send(ask);
    await settled(cached);
    const skipped = await send(trusted);
    await settled(skipped);
    expect(progress(ask, cached)).toEqual([]);
    expect(progress(trusted, skipped)).toEqual([]);
    expect(live).toEqual([first.id, joined.id]);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(4);
  } finally { unsubscribe(); resumeProbe(); }
}, 55_000);

it('restores a private OpenCode session and delivers one attributed team reply after a turn-bound owner approval', async () => {
  const f = setup();
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode private fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
  expect(session.config).toMatchObject({ access: 'standard', network: 'on', approvals: 'ask' });
  const initialized = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Initialize the private fixture.' });
  await waitFor(() => f.managed.actionOutcome(initialized.id)?.settled ? true : undefined, 20_000);
  const nativeId = f.managed.get(session.id).binding.nativeId;
  expect(nativeId).toMatch(/^ses_[A-Za-z0-9_-]+$/);

  await f.reboot();
  expect(f.managed.get(session.id).binding.nativeId).toBe(nativeId);
  f.config.appRoot = path.resolve(__dirname, '..', '..');
  await bridgeServer(f.turnTools, port => { f.config.port = port; });
  const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Private ACP recovery', objective: 'Deliver one recovered private task.', participants: [{ sessionId: session.id, handle: 'acp' }] });
  const roomId = team.team.conversations[0]!;
  const task = f.rooms.teams.createTask(team.team.id, { key: randomUUID(), title: 'Report recovery [ask] [foreign] [bridge]', detail: 'Synthetic private task.', owner: 'acp' });
  f.rooms.teams.startTask(team.team.id, task.id, randomUUID());
  const request = await waitFor(() => f.managed.snapshot(session.id).requests.find(item => item.state === 'pending'), 20_000);
  expect(request).toMatchObject({ sessionId: session.id, kind: 'approval', decisions: ['allow-once', 'deny', 'cancel'] });
  expect(request.nativeTurnId).toMatch(new RegExp(`^${nativeId}:`));
  expect(f.managed.snapshot(session.id).actions.find(action => action.id === request.actionId)).toMatchObject({ sessionId: session.id, kind: 'send' });
  await expect(f.managed.answer(request.id, '0'.repeat(64), { decision: 'allow-once' })).rejects.toMatchObject({ code: 'STALE' });
  await expect(f.managed.answer(request.id, request.binding, { decision: 'allow-agent' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await f.managed.answer(request.id, request.binding, { decision: 'allow-once' });
  await expect(f.managed.answer(request.id, request.binding, { decision: 'allow-once' })).rejects.toMatchObject({ code: 'STALE' });
  await waitFor(() => f.rooms.snapshot(roomId).deliveries.find(item => item.taskId === task.id && item.state === 'finished'), 20_000);

  const snapshot = f.rooms.snapshot(roomId), delivery = snapshot.deliveries.find(item => item.taskId === task.id)!;
  const replies = snapshot.messages.filter(message => message.deliveryId === delivery.id);
  expect(delivery).toMatchObject({ participantId: team.participants[0]!.id, sessionId: session.id, state: 'finished', submitted: true });
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ author: team.participants[0]!.id, replyTo: delivery.messageSeq, outcome: 'finished' });
  expect(replies[0]!.text).toMatch(/^OpenCode fixture heard \d+ characters\.$/);
  const recorded = calls(f.privateRoot);
  const environment = { configFile: true, configContent: true, turnToken: false, descendant: 'clean', descendantConfigReadable: true };
  expect(recorded.filter(call => 'environment' in call).map(call => call.environment)).toEqual([environment, environment]);
  const prompts = recorded.filter((call): call is Record<string, unknown> & { prompt: string } => typeof call.prompt === 'string');
  expect(prompts).toHaveLength(2);
  expect(recorded.filter(call => 'resume' in call)).toHaveLength(1);
  expect(recorded.filter(call => 'foreignPermission' in call)).toEqual([{ foreignPermission: { outcome: { outcome: 'cancelled' } } }]);
  expect(recorded.filter(call => 'bridgePermission' in call)).toEqual([{ bridgePermission: { outcome: { outcome: 'selected', optionId: 'once' } } }]);
  const bridgeCall = recorded.find(call => 'bridgeCall' in call)?.bridgeCall as { error?: unknown } | undefined;
  expect(bridgeCall?.error).toBeUndefined();
  expect(bridgeCall).toMatchObject({ tool: 'team_brief', listed: expect.arrayContaining(['team_brief']), isError: false });
  expect(recorded.filter(call => 'parentPermission' in call)).toEqual([{ parentPermission: { outcome: { outcome: 'selected', optionId: 'once' } } }]);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(f.rooms.snapshot(roomId).messages.filter(message => message.deliveryId === delivery.id)).toHaveLength(1);
}, 60_000);

it('keeps a recovered probe refusal attached to its own agent when another agent reaches preflight', async () => {
  const f = setup();
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'Private check fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', policy: 'workspace', access: 'standard', network: 'on', approvals: 'ask', trustRuntime: true } });
  const blocked: boolean[] = [];
  const preflight = vi.spyOn(OpenCodeManagedAdapter.prototype, 'preflight').mockImplementation(async spec => {
    const reservation = f.managed.custody.get(session.id)!;
    const pending = { ...reservation, state: 'cleanup-pending' as const, openCodeProbe: randomUUID() };
    const all = vi.spyOn(f.managed.custody, 'unresolved').mockReturnValue([{ ...pending, sessionId: 'other-agent' }]);
    const one = vi.spyOn(f.managed.custody, 'get').mockReturnValue(reservation);
    try {
      blocked.push(spec.openCodeProbeCustody!.blocked());
      one.mockReturnValue(pending);
      blocked.push(spec.openCodeProbeCustody!.blocked());
    } finally { one.mockRestore(); all.mockRestore(); }
    throw new Error('Fixture stops at preflight.');
  });
  try {
    const action = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Inspect the recovery gate.' });
    await waitFor(() => f.managed.actionOutcome(action.id)?.settled ? true : undefined, 15_000);
    expect(blocked).toEqual([false, true]);
  } finally { preflight.mockRestore(); }
});

it('records a private-profile refusal as never started, releases writer custody, and permits the next deliberate send', async () => {
  const f = setup();
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode preflight fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
  const competing = path.join(f.config.dataDir, 'managed-opencode', 'profiles', session.id, 'config', 'opencode', 'opencode.jsonc');
  fs.mkdirSync(path.dirname(competing), { recursive: true }); fs.writeFileSync(competing, '{}');

  const refused = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'This must not start.' });
  await waitFor(() => f.managed.actionOutcome(refused.id)?.settled ? true : undefined, 20_000);
  const refusedSnapshot = f.managed.snapshot(session.id), refusedAction = refusedSnapshot.actions.find(action => action.id === refused.id)!;
  expect(refusedAction).toMatchObject({ delivery: 'failed', stage: 'terminal', error: expect.stringMatching(/private profile contains competing configuration.*Nothing was sent/) });
  expect(refusedSnapshot.session).toMatchObject({ execution: 'failed', activeAction: undefined, binding: { writer: 'unknown' } });
  expect(f.managed.custodyFor(session.id).record).toMatchObject({ actionId: refused.id, state: 'released', descendants: 'not-submitted', detail: 'The app refused to start the AI tool, so nothing is running.' });
  expect(calls(f.privateRoot)).toEqual([]);

  fs.unlinkSync(competing);
  const next = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'This can start.' });
  await waitFor(() => f.managed.actionOutcome(next.id)?.settled ? true : undefined, 20_000);
  expect(f.managed.snapshot(session.id).actions.find(action => action.id === next.id)).toMatchObject({ delivery: 'acknowledged' });
  expect(f.managed.get(session.id)).toMatchObject({ execution: 'finished', activeAction: undefined });
}, 45_000);

it('records an unverified executable as never started without opening the project', async () => {
  const f = setup('discover-outer-modes');
  fs.writeFileSync(path.join(f.privateRoot, 'work', 'opencode.json'), '{ owner config belongs here }');
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode isolation refusal fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
  const refused = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'This must stay with Lattice Aspect.' });
  await waitFor(() => f.managed.actionOutcome(refused.id)?.settled ? true : undefined, 20_000);
  expect(f.managed.snapshot(session.id).actions.find(action => action.id === refused.id)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/could not verify project configuration isolation.*Nothing was sent/) });
  expect(f.managed.custodyFor(session.id).record).toMatchObject({ actionId: refused.id, state: 'released', descendants: 'not-submitted' });
  expect(calls(f.privateRoot)).toEqual([]);
}, 45_000);

it.each([
  { from: 'ask' as const, to: 'trusted' as const },
  { from: 'trusted' as const, to: 'ask' as const },
])('rotates a pre-input abandoned OpenCode profile from $from to $to, then protects the newly submitted native history', async ({ from, to }) => {
  const f = setup('pre-prompt-drift-once');
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode abandoned identity fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: from, trustRuntime: true } });
  const first = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'This opens but must not submit.' });
  await waitFor(() => f.managed.actionOutcome(first.id)?.settled ? true : undefined, 20_000);
  await waitFor(() => f.managed.custodyFor(session.id).record?.state === 'released' && !f.managed.get(session.id).activeAction ? true : undefined, 20_000);
  expect(f.managed.get(session.id)).toMatchObject({ binding: { nativeId: undefined, nativeIdentityRequired: false, abandonedNativeIds: [expect.stringMatching(/^ses_/)] }, execution: 'failed' });
  expect(calls(f.privateRoot).filter(call => 'prompt' in call)).toHaveLength(0);
  const marker = path.join(f.config.dataDir, 'managed-opencode', 'profiles', session.id, '.lattice-opencode-profile.json');
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toMatchObject({ owner: 'lattice-aspect' });
  const stored = path.join(path.dirname(marker), 'data', 'opencode', 'session.sqlite');
  fs.mkdirSync(path.dirname(stored), { recursive: true }); fs.writeFileSync(stored, 'unsubmitted native fixture');
  const transitioned = f.managed.configure(session.id, f.managed.get(session.id).configVersion, { ...f.managed.get(session.id).config, approvals: to }, true);
  expect(transitioned.config.approvals).toBe(to);
  expect(fs.existsSync(marker)).toBe(false);
  const profiles = path.dirname(path.dirname(marker)), archived = fs.readdirSync(profiles).find(name => name.startsWith(`${session.id}.profile-rotation-`));
  expect(archived).toBeDefined();
  expect(fs.readFileSync(path.join(profiles, archived!, 'data', 'opencode', 'session.sqlite'), 'utf8')).toBe('unsubmitted native fixture');

  const second = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'This deliberately starts fresh.' });
  await waitFor(() => f.managed.actionOutcome(second.id)?.settled ? true : undefined, 20_000);
  expect(f.managed.snapshot(session.id).actions.find(action => action.id === second.id)).toMatchObject({ delivery: 'acknowledged' });
  expect(calls(f.privateRoot).filter(call => 'new' in call)).toHaveLength(2);
  expect(calls(f.privateRoot).filter(call => 'prompt' in call)).toHaveLength(1);
  await waitFor(() => !f.managed.get(session.id).activeAction && f.managed.custodyFor(session.id).record?.state === 'released' ? true : undefined, 20_000);
  expect(() => f.managed.configure(session.id, f.managed.get(session.id).configVersion, { ...f.managed.get(session.id).config, approvals: from }, true)).toThrow(/different private permission profile/);
}, 45_000);

it('on a normal OpenCode end, ends only broker-proven OpenCode-program children and keeps its dev process, never an outsider', async () => {
  if (process.platform !== 'win32') return;
  const ended = vi.spyOn(runtimeJobs, 'end');
  const f = setup(), outsider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode normal lifecycle fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
    const sent = await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: '[descendant][dev][slow]' });
    const pids = await waitFor(() => {
      const found = calls(f.privateRoot).flatMap(call => [call.descendant, call.grandchild]).filter((value): value is number => typeof value === 'number');
      const dev = calls(f.privateRoot).find(call => typeof call.dev === 'number')?.dev;
      return found.length >= 2 && typeof dev === 'number' ? { runtime: found, dev } : undefined;
    }, 20_000);
    expect([...pids.runtime, pids.dev].every(running)).toBe(true);
    await waitFor(() => f.managed.actionOutcome(sent.id)?.settled ? true : undefined, 20_000);
    const kept = await waitFor(() => f.managed.kept.list().find(record => record.sessionId === session.id), 20_000);
    await waitFor(() => pids.runtime.every(pid => !running(pid)) || undefined, 15_000);
    const generation = f.managed.custody.get(session.id)!.generation;
    expect(ended.mock.calls.filter(([key]) => key === generation).map(([, member]) => member.pid).sort()).toEqual([...pids.runtime].sort());
    expect(running(pids.dev)).toBe(true);
    expect(kept.processes.map(process => process.pid)).toContain(pids.dev);
    expect(running(outsider.pid!)).toBe(true);
    await f.managed.kept.stop(kept.id);
    await waitFor(() => !running(pids.dev) || undefined, 15_000);
    expect(running(outsider.pid!)).toBe(true);
  } finally { ended.mockRestore(); await stop(outsider); }
}, 75_000);

it('a cooperative cancel force-ends the complete OpenCode job, including its distinct dev process', async () => {
  if (process.platform !== 'win32') return;
  const f = setup();
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode cancel lifecycle fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
  await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: '[slow][descendant][dev]' });
  const pids = await waitFor(() => {
    const runtime = calls(f.privateRoot).flatMap(call => [call.descendant, call.grandchild]).filter((value): value is number => typeof value === 'number');
    const dev = calls(f.privateRoot).find(call => typeof call.dev === 'number')?.dev;
    return runtime.length >= 2 && typeof dev === 'number' ? { runtime, dev } : undefined;
  }, 20_000);
  await f.managed.interrupt(session.id, 'Pause everything, cancel', { cooperative: true });
  await waitFor(() => [...pids.runtime, pids.dev].every(pid => !running(pid)) || undefined, 15_000);
  expect(f.managed.kept.list().filter(record => record.sessionId === session.id)).toEqual([]);
}, 75_000);

it('an explicit Stop and an ACP failure still force-end the complete OpenCode job', async () => {
  if (process.platform !== 'win32') return;
  for (const [title, text, end] of [
    ['Stop', '[slow][descendant][dev][ignore-cancel]', async (f: ReturnType<typeof setup>, id: string) => { await f.managed.interrupt(id); }],
    ['failed ACP turn', '[descendant][dev][provider-error]', async () => undefined],
  ] as const) {
    const f = setup();
    const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: `OpenCode ${title} lifecycle fixture`, projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
    await f.managed.send(session.id, { idempotencyKey: randomUUID(), text });
    const pids = await waitFor(() => {
      const runtime = calls(f.privateRoot).flatMap(call => [call.descendant, call.grandchild]).filter((value): value is number => typeof value === 'number');
      const dev = calls(f.privateRoot).find(call => typeof call.dev === 'number')?.dev;
      return runtime.length >= 2 && typeof dev === 'number' ? [...runtime, dev] : undefined;
    }, 20_000);
    await end(f, session.id);
    await waitFor(() => pids.every(pid => !running(pid)) || undefined, 15_000);
    // The service has seen its runtime exit (custody marks each process gone from the exit hook, after the job was settled).
    // The job's end and this exit notice are two receipts: on a loaded PC the second has come more than 3 s after the
    // first (2026-12-02 gate), and the afterEach Quit, finding the exit unseen, then rejected with "The job of this runtime
    // was ended; its exit is still unconfirmed." Waiting for the exit by its condition proves it is seen at all; a runtime
    // whose exit never arrives still fails here.
    await waitFor(() => f.managed.custodyFor(session.id).record?.processes.every(process => process.observed === 'gone') || undefined, 15_000);
    expect(f.managed.kept.list().filter(record => record.sessionId === session.id)).toEqual([]);
  }
}, 75_000);

it('ends the private ACP process and its complete job during actual managed shutdown, never an outsider', async () => {
  if (process.platform !== 'win32') return;
  const f = setup();
  const outsider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  const session = f.managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode shutdown fixture', projectId: 'opencode-private', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
  await f.managed.send(session.id, { idempotencyKey: randomUUID(), text: '[slow][descendant][dev]' });
  const pids = await waitFor(() => {
    const runtime = calls(f.privateRoot).flatMap(call => [call.descendant, call.grandchild]).filter((value): value is number => typeof value === 'number');
    const dev = calls(f.privateRoot).find(call => typeof call.dev === 'number')?.dev;
    return runtime.length >= 2 && typeof dev === 'number' ? [...runtime, dev] : undefined;
  }, 20_000);
  try {
    await f.managed.shutdown();
    await waitFor(() => pids.every(pid => !running(pid)) || undefined, 15_000);
    expect(running(outsider.pid!)).toBe(true);
  } finally { await stop(outsider); }
}, 45_000);

it('the production factory uses its resolved native binary, an owner profile under dataDir, a disjoint project cwd, and the turn-scoped bridge', async () => {
  const h = testApp();
  h.config.appRoot = path.resolve(__dirname, '..', '..');
  await bridgeServer(h.ctx.turnTools, port => { h.config.port = port; });
  const project = path.join(h.root, 'project');
  fs.mkdirSync(project);
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const node = fs.realpathSync.native(process.execPath);
  useOpenCodeStandIn(node);
  const providers = h.config.providers as typeof h.config.providers & { opencodeBinary: string };
  providers.opencodeBinary = node;
  // The registry was built by testApp before this assignment. Resolving now must read the mutable isolated config, cache
  // this direct native executable, and never fall through to an installed OpenCode on PATH.
  expect(h.ctx.providers.resolve('opencode')).toMatchObject({ path: node, needsShell: false });
  const at = new Date().toISOString();
  h.ctx.store.state.projects.push({ id: 'opencode-factory', name: 'OpenCode production factory fixture', kind: 'software', description: '', rootPath: project, tags: [], archived: false, createdAt: at, updatedAt: at } satisfies Project);
  const managed = h.ctx.agents.managed!;
  const session = managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode factory fixture', projectId: 'opencode-factory', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'review', role: 'review', approvals: 'ask', trustRuntime: true } });
  const team = h.ctx.rooms!.teams.create({ idempotencyKey: randomUUID(), name: 'OpenCode factory bridge', objective: 'Verify the production factory.', participants: [{ sessionId: session.id, handle: 'opencode' }] });
  h.ctx.rooms!.teams.setOrchestrator(team.team.id, { key: randomUUID(), sessionId: session.id, handle: 'opencode' });
  const sent = await managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Check the team status through the factory bridge. [bridge]' });
  await waitFor(() => managed.actionOutcome(sent.id)?.settled ? true : undefined, 30_000);

  const nativeId = managed.get(session.id).binding.nativeId;
  expect(nativeId).toMatch(/^ses_[A-Za-z0-9_-]+$/);
  const profile = path.join(h.config.dataDir, 'managed-opencode', 'profiles', session.id);
  expect(fs.existsSync(path.join(profile, 'config', 'opencode', 'opencode.json'))).toBe(true);
  expect(path.relative(h.config.dataDir, profile)).not.toMatch(/^\.\.(?:[\\/]|$)/);
  expect(path.relative(project, profile)).toMatch(/^\.\.(?:[\\/]|$)/);
  expect(path.relative(profile, project)).toMatch(/^\.\.(?:[\\/]|$)/);
  const recorded = calls(h.root);
  expect(recorded.find(call => 'new' in call)?.new).toMatchObject({ cwd: project, mcpServers: [], additionalDirectories: [] });
  expect(recorded.find(call => 'bridgeOverlay' in call)?.bridgeOverlay).toMatchObject({ name: 'agentic_os_tools', codemode: false, command: expect.any(Number), environment: expect.arrayContaining(['AGENTIC_OS_TURN_TOOLS_TOKEN']) });
  expect(recorded.filter(call => 'environment' in call).map(call => call.environment)).toEqual([{ configFile: true, configContent: true, turnToken: false, descendant: 'clean', descendantConfigReadable: true }]);
  expect(recorded.filter(call => 'bridgePermission' in call)).toEqual([{ bridgePermission: { outcome: { outcome: 'selected', optionId: 'once' } } }]);
  const bridgeCall = recorded.find(call => 'bridgeCall' in call)?.bridgeCall as { error?: unknown } | undefined;
  expect(bridgeCall?.error).toBeUndefined();
  expect(bridgeCall).toMatchObject({ tool: 'team_brief', listed: expect.arrayContaining(['team_brief']), isError: false });
  const bridgeFolder = path.join(h.config.dataDir, 'managed-bridge', session.id);
  await waitFor(() => !fs.existsSync(bridgeFolder) || fs.readdirSync(bridgeFolder).every(name => !name.startsWith('opencode-turn-')) || undefined, 20_000);
  expect(managed.get(session.id).effective?.runtime).toMatchObject({ model: OPENCODE_MODEL, mcpServers: ['agentic_os_tools'], approvals: 'ask' });
}, 60_000);

it.each([
  { approvals: 'ask', cockpit: true, oldContext: 131072, newContext: undefined },
  { approvals: 'trusted', cockpit: true, oldContext: undefined, newContext: 262144 },
  { approvals: 'trusted', cockpit: false, oldContext: undefined, newContext: undefined },
] as const)('resumes the same native database through the production factory after restart ($approvals, Cockpit=$cockpit)', async ({ approvals, cockpit, oldContext, newContext }) => {
  const root = tmpDir('aos-opencode-restart-'), project = path.join(root, 'workspace');
  const dataDir = path.join(root, 'operational', 'app-data');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(project, { recursive: true });
  const h = testApp({ dataDir }); await h.ctx.rooms.stop();
  const owner = path.join(root, 'owner'), ownerData = path.join(owner, 'data'), ownerConfig = path.join(owner, 'config', 'opencode', 'opencode.json');
  const ownerConfigText = '{ "agents": { "title": { "disabled": false }, "build": { "description": "owner setting" } } }\n';
  fs.mkdirSync(path.dirname(ownerConfig), { recursive: true }); fs.writeFileSync(ownerConfig, ownerConfigText);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(owner, 'config')); vi.stubEnv('XDG_DATA_HOME', ownerData);
  const node = fs.realpathSync.native(process.execPath);
  useOpenCodeStandIn(node, 'profile-history');
  h.config.providers.opencodeBinary = node;
  expect(h.ctx.providers.resolve('opencode')).toMatchObject({ path: node, needsShell: false });
  const at = new Date().toISOString();
  const addProject = (id: string, rootPath: string) => h.ctx.store.state.projects.push({ id, name: id, kind: 'software', description: '', rootPath, tags: [], archived: false, createdAt: at, updatedAt: at });
  addProject('opencode-restart', project);
  h.config.local = { ...h.config.local, endpoints: [] };
  let endpoint: LocalEndpointConfig = { id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5, contextTokens: oldContext };
  const service = () => new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: new OrchestrationStore(dataDir), files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, liveLocalEndpoints: () => cockpit ? [endpoint] : [] });
  let managed = service();
  cleanups.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  const session = managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode legacy restart', projectId: 'opencode-restart', config: { model: cockpit ? OPENCODE_MODEL : 'owner-provider/native-model', ...(cockpit ? { localEndpoint: 'fixture' } : {}), effort: 'high', access: 'standard', network: 'on', policy: 'review', role: 'review', approvals, trustRuntime: true } });
  const send = async (text: string) => {
    const action = await managed.send(session.id, { idempotencyKey: randomUUID(), text });
    await waitFor(() => managed.actionOutcome(action.id)?.settled ? true : undefined, 30_000);
    await waitFor(() => !managed.get(session.id).activeAction && managed.custodyFor(session.id).record?.state === 'released' ? true : undefined, 20_000);
    expect(managed.snapshot(session.id).actions.find(item => item.id === action.id)).toMatchObject({ delivery: 'acknowledged' });
    return action.id;
  };
  const firstAction = await send('Keep this original native prompt.');
  const nativeId = managed.get(session.id).binding.nativeId;
  expect(nativeId).toMatch(/^ses_/);
  await managed.shutdown(); managed.detachForQuit(false);
  const profile = path.join(dataDir, 'managed-opencode', 'profiles', session.id);
  const dbPath = path.join(approvals === 'trusted' ? ownerData : path.join(profile, 'data'), 'opencode', 'fixture-history.db');
  const history = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT session_id AS sessionId, text FROM prompts ORDER BY rowid').all(); } finally { db.close(); }
  };
  expect(history()).toEqual([{ sessionId: nativeId, text: expect.stringContaining('Keep this original native prompt.') }]);
  const oldRoute = cockpit ? { providerId: 'lattice-local-fixture', modelId: 'model', baseUrl: endpoint.baseUrl, authentication: 'none' as const, ...(oldContext === undefined ? {} : { contextTokens: oldContext }) } : undefined;
  const legacy = legacyOpenCodeProfile(profile, session.id, approvals === 'trusted', oldRoute);
  endpoint = { ...endpoint, baseUrl: 'http://127.0.0.1:9003/v1', contextTokens: newContext };
  managed = service();
  expect(managed.get(session.id).binding.nativeId).toBe(nativeId);
  expect(managed.snapshot(session.id).actions.find(action => action.id === firstAction)).toMatchObject({ delivery: 'acknowledged' });
  if (approvals === 'trusted') {
    fs.writeFileSync(path.join(profile, 'protected-fixture.txt'), 'private fixture');
    const alias = path.join(project, 'profile-alias'); fs.symlinkSync(profile, alias, 'junction');
    addProject('opencode-alias', alias);
    expect(() => managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', projectId: 'opencode-alias', config: session.config })).toThrow(/overlaps .*operational state/);
    addProject('opencode-data-parent', path.dirname(dataDir));
    expect(() => managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', projectId: 'opencode-data-parent', config: session.config })).toThrow(/overlaps protected configuration/);
    if (cockpit) for (const controlled of ['ask', 'scoped'] as const) {
      expect(() => managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', projectId: 'opencode-data-parent', config: { ...session.config, approvals: controlled } })).toThrow(/overlaps protected configuration/);
    }
  }
  await send(`Continue in the original native session.${approvals === 'trusted' ? ' [protected-profile-read]' : ''}`);

  expect(managed.get(session.id).binding.nativeId).toBe(nativeId);
  const recorded = calls(root);
  if (approvals === 'trusted') expect(recorded.find(call => 'protectedProfilePermission' in call)).toEqual({ protectedProfilePermission: { outcome: { outcome: 'selected', optionId: 'reject' } } });
  expect(recorded.filter(call => 'new' in call)).toHaveLength(1);
  expect(recorded.filter(call => 'resume' in call)).toEqual([expect.objectContaining({ resume: expect.objectContaining({ sessionId: nativeId }), previousPrompts: 1 })]);
  expect(history()).toEqual([
    { sessionId: nativeId, text: expect.stringContaining('Keep this original native prompt.') },
    { sessionId: nativeId, text: expect.stringContaining('Continue in the original native session.') },
  ]);
  expect(fs.readFileSync(ownerConfig, 'utf8')).toBe(ownerConfigText);
  const resumed = recorded.filter(call => 'initialize' in call).at(-1);
  expect(resumed).toMatchObject({ environment: { configContent: true, configFile: approvals !== 'trusted', turnToken: false }, titleOverride: { agents: ['title'], titleKeys: ['disabled'], disabled: true } });
  expect(resumed?.contentKeys).toEqual(cockpit ? ['agents', 'model', 'providers'] : ['agents']);
  expect(resumed?.contentProviderOverlay).toEqual(cockpit ? { model: OPENCODE_MODEL, providers: { 'lattice-local-fixture': { baseURL: endpoint.baseUrl, models: { model: newContext === undefined ? {} : { contextTokens: newContext } } } } } : { providers: {} });
  expect(JSON.parse(fs.readFileSync(legacy.marker, 'utf8'))).toMatchObject({ version: 5, agentId: session.id });
  expect(fs.readdirSync(path.dirname(profile))).toEqual([session.id]);
}, 90_000);

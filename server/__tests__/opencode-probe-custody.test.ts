import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ManagedSession, ManagedState } from '../../shared/unified.js';
import { RuntimeCustody } from '../agents/managed/custody.js';
import { canRetryOpenCodeProbe, releaseRetainedOpenCodeProbe, retryOpenCodeProbe, runOpenCodeIsolationProbe } from '../agents/managed/opencode-probe-runtime.js';

const broker = vi.hoisted(() => ({ isAttached: vi.fn(), endJob: vi.fn(), detach: vi.fn() }));
const transport = vi.hoisted(() => ({ start: vi.fn(), make: vi.fn(), request: vi.fn(), disconnect: vi.fn(), close: vi.fn() }));
vi.mock('../agents/managed/runtime-job.js', () => ({ runtimeJobs: broker }));
vi.mock('../agents/managed/runtime-starter.js', () => ({ isStartedChild: () => true, OPEN_CODE_PROBE_START_MS: 60_000 }));
vi.mock('../agents/managed/json-rpc.js', () => ({ JsonRpcProcess: class {
  constructor() { transport.make(); }
  readonly child = Object.defineProperty(Object.assign(new EventEmitter(), {
    openCodeProbeStart: transport.start(),
    disconnectOpenCodeProbe: transport.disconnect,
  }), 'pid', { get() { throw new Error('A numeric PID is not exit evidence'); } });
  onMessage?: (message: object) => void;
  async write({ id, method, params }: { id: string; method: string; params: unknown }) {
    this.onMessage?.({ id, result: await transport.request(method, params) });
  }
  close = transport.close;
} }));

const zero = { result: 'ended', remaining: 0 };
const initialize = { protocolVersion: 1, agentInfo: { name: 'OpenCode' } };
let closeRoot: () => void;
beforeEach(() => {
  vi.resetAllMocks();
  broker.isAttached.mockReturnValue(true);
  broker.endJob.mockResolvedValue(zero);
  transport.start.mockResolvedValue({ result: 'started' });
  transport.request.mockImplementation(async (method, _params, _timeout) => {
    if (method === 'initialize') return initialize;
    closeRoot();
    return { sessionId: 'fixture' };
  });
});
afterEach(() => vi.useRealTimers());

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-custody-'));
  const session = { id: 'session', provider: 'opencode', cwd: dir, config: { policy: 'workspace' }, binding: { generation: 'generation' } } as ManagedSession;
  const state: ManagedState = { sessions: [session], actions: [], events: [], requests: [] };
  const inspect = vi.fn();
  const ledger = new RuntimeCustody(dir, state, undefined, inspect);
  const record = ledger.reserve(session, 'action', 'generation');
  state.actions.push({ id: 'action', sessionId: session.id, kind: 'send', delivery: 'transmitting', generation: 'generation' } as ManagedState['actions'][number]);
  const custody = {
    agent: { id: 'session', name: 'Fixture agent' },
    blocked: () => ledger.unresolved().some(r => r.state === 'cleanup-pending' && r.openCodeProbe),
    reserve: (key: string) => ledger.reserveOpenCodeProbe(session.id, 'action', key),
    clear: (key: string) => ledger.clearOpenCodeProbe(session.id, 'action', key),
    retain: (key: string) => ledger.retainOpenCodeProbe(session.id, 'action', key),
  };
  const reserveStage = vi.fn();
  const releaseStage = vi.fn(async () => {});
  const validate = vi.fn();
  const run = () => runOpenCodeIsolationProbe({ bin: { path: process.execPath, needsShell: false }, launch: dir, cwd: dir, env: {}, custody, retainStage: reserveStage, onRetainedEnd: releaseStage, validate });
  const end = (key: string) => ledger.end(session.id, 'action', record.revision, 'owner-retry-key', async () => (await retryOpenCodeProbe(key)).tree);
  return { state, ledger, record, inspect, run, end, reserveStage, releaseStage, validate };
}

it('refuses direct broker dispatch without a custody record and starts no transport', async () => {
  const dir = os.tmpdir();
  await expect(runOpenCodeIsolationProbe({
    bin: { path: process.execPath, needsShell: false }, cwd: dir, launch: dir, env: {},
    retainStage: vi.fn(), onRetainedEnd: async () => {}, validate: vi.fn(),
  })).rejects.toThrow(/only run the OpenCode safety check for a message sent from the agent/);
  expect(transport.make).not.toHaveBeenCalled();
  expect(transport.start).not.toHaveBeenCalled();
  expect(broker.endJob).not.toHaveBeenCalled();
});

it.each([{ result: 'refused', remaining: 0 }, { result: 'ended' }, { result: 'ended', remaining: -1 }, { result: 'ended', remaining: 2 }, { result: 'detached' }])('holds the same job and stage for an unconfirmed broker reply %j', async first => {
  const f = fixture();
  closeRoot = () => {};
  vi.useFakeTimers();
  broker.endJob.mockResolvedValueOnce(first).mockResolvedValueOnce({ result: 'refused' });
  await expect(f.run()).rejects.toThrow(/Fixture agent.*confirmed stopped.*Stop this program/);
  const job = f.record.openCodeProbe!;
  expect(f.record).toMatchObject({ state: 'cleanup-pending', submitted: false, descendants: 'unresolved' });
  expect(f.record.tree).toBeUndefined();
  expect(canRetryOpenCodeProbe(job)).toBe(true);
  expect(f.reserveStage).toHaveBeenCalledOnce();
  expect(f.releaseStage).not.toHaveBeenCalled();
  expect(broker.detach).not.toHaveBeenCalled();
  expect(transport.disconnect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(broker.endJob).toHaveBeenCalledTimes(1);
  await expect(f.run()).rejects.toThrow(/confirmed (?:stopped|empty)/);
  expect(transport.make).toHaveBeenCalledOnce();
  await expect(f.end(job)).rejects.toThrow(/confirmed (?:stopped|empty)/);
  expect(f.record.ending?.state).toBe('unconfirmed');
  const ended = await f.end(job); // the normal End button retries using its existing idempotency key
  expect(ended).toMatchObject({ state: 'released', tree: { endedJob: true, atExit: { live: 0 } } });
  expect(f.inspect).not.toHaveBeenCalled();
  expect(broker.endJob.mock.calls.map(call => call[0])).toEqual([job, job, job]);
  expect(broker.detach).toHaveBeenCalledExactlyOnceWith(job);
  expect(releaseRetainedOpenCodeProbe('other-generation')).toBeUndefined();
  const release = releaseRetainedOpenCodeProbe(job);
  expect(releaseRetainedOpenCodeProbe(job)).toBe(release);
  await release;
  expect(releaseRetainedOpenCodeProbe(job)).toBeUndefined();
  expect(f.releaseStage).toHaveBeenCalledOnce();
  expect(canRetryOpenCodeProbe(job)).toBe(false);
});

it('clears the start intent on broker zero, even when local pipe drain takes its full allowance', async () => {
  const f = fixture();
  closeRoot = () => {};
  vi.useFakeTimers();
  const done = f.run();
  await vi.advanceTimersByTimeAsync(3_001);
  await done;
  expect(f.validate).toHaveBeenCalledOnce();
  expect(f.record.openCodeProbe).toBeUndefined();
  expect(f.reserveStage).not.toHaveBeenCalled();
  expect(broker.detach).toHaveBeenCalledOnce();
  expect(transport.disconnect).toHaveBeenCalledOnce();
});

it('retains startup silence without issuing a job end before startup settles, then recognizes a proven late refusal', async () => {
  const f = fixture();
  vi.useFakeTimers();
  let started!: (reply: object) => void;
  transport.start.mockReturnValue(new Promise(resolve => { started = resolve; }));
  const result = expect(f.run()).rejects.toThrow(/confirmed (?:stopped|empty)/);
  await vi.advanceTimersByTimeAsync(60_001);
  await result;
  const job = f.record.openCodeProbe!;
  expect(f.record.state).toBe('cleanup-pending');
  expect(transport.request).not.toHaveBeenCalled();
  expect(transport.disconnect).toHaveBeenCalledOnce();
  expect(broker.endJob).not.toHaveBeenCalled();
  started({ result: 'failed', probeEmpty: true });
  await expect(f.end(job)).resolves.toMatchObject({ state: 'released', descendants: 'not-submitted' });
  expect(broker.endJob).not.toHaveBeenCalled();
  await releaseRetainedOpenCodeProbe(job);
});

it('releases a definite startup refusal and does not send requests or call end', async () => {
  const f = fixture();
  transport.start.mockResolvedValue({ result: 'failed', probeEmpty: true });
  await expect(f.run()).rejects.toThrow(/startup was refused/);
  expect(f.record.openCodeProbe).toBeUndefined();
  expect(f.reserveStage).not.toHaveBeenCalled();
  expect(transport.request).not.toHaveBeenCalled();
  expect(broker.endJob).not.toHaveBeenCalled();
});

it('caps each ACP request and separately caps an unanswered broker end', async () => {
  const f = fixture();
  vi.useFakeTimers();
  transport.request.mockResolvedValueOnce(initialize).mockReturnValueOnce(new Promise(() => {}));
  broker.endJob.mockReturnValueOnce(new Promise(() => {}));
  const result = expect(f.run()).rejects.toThrow(/confirmed (?:stopped|empty)/);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(broker.endJob).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(broker.endJob).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(15_001);
  await result;
  const job = f.record.openCodeProbe!;
  expect(f.record.state).toBe('cleanup-pending');
  expect(broker.detach).not.toHaveBeenCalled();
  await expect(f.end(job)).resolves.toMatchObject({ state: 'released' });
  await releaseRetainedOpenCodeProbe(job);
});

it('keeps a durable start intent unresolved across restart without PID inspection or ending', async () => {
  const { ledger, state, record, inspect } = fixture();
  const key = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  ledger.reserveOpenCodeProbe(record.sessionId, record.actionId, key);
  const restored = new RuntimeCustody(path.dirname(ledger.file), state, undefined, inspect);
  const current = restored.get(record.sessionId)!;
  expect(current).toMatchObject({ openCodeProbe: key, state: 'cleanup-pending', descendants: 'unresolved' });
  await restored.inspect(current.sessionId, current.actionId, current.revision);
  await expect(restored.end(current.sessionId, current.actionId, current.revision, 'without-live-job')).rejects.toThrow(/No exact process identity/);
  expect(inspect).not.toHaveBeenCalled();
  expect(() => restored.notSpawned(current.sessionId, current.actionId)).toThrow();
  const other = { ...state.sessions[0]!, id: 'other-agent' };
  expect(() => restored.reserve(state.sessions[0]!, 'same-agent', 'new-generation')).toThrow(/A program from this conversation may still be running/);
  restored.reserve(other, 'other-action', 'other-generation');
  const otherKey = 'aaaaaaaa-cccc-dddd-eeee-ffffffffffff';
  restored.reserveOpenCodeProbe(other.id, 'other-action', otherKey);
  expect(() => restored.clearOpenCodeProbe(other.id, 'other-action', key)).toThrow(/no longer owns/);
  restored.clearOpenCodeProbe(other.id, 'other-action', otherKey);
  expect(current).toMatchObject({ openCodeProbe: key, state: 'cleanup-pending' });
});

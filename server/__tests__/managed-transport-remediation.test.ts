import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ child: null as any, terminate: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<any>(), spawn: () => fixture.child }));
vi.mock('../providers/common.js', async original => ({ ...await original<any>(), endOwnedChild: fixture.terminate }));
vi.mock('../lib/process-scope.js', async original => ({ ...await original<any>(), trackProcess: vi.fn() }));
import { JsonRpcProcess } from '../agents/managed/json-rpc.js';
import { SDK_CLEANUP_GRACE_MS, TRANSPORT_DRAIN_MS } from '../agents/managed/owned-process.js';

function setup(codex = false, startup = codex) {
  vi.useFakeTimers(); fixture.terminate.mockClear();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, exitCode: null });
  fixture.child = child;
  const end = vi.spyOn(child.stdin, 'end');
  const beforeInput = { value: true };
  const rpc = new JsonRpcProcess({ path: 'SYNTHETIC-NEVER-EXECUTED', needsShell: false }, '.', [], {}, undefined, undefined,
    codex ? { runtime: 'codex', jobs: { own: vi.fn(), members: vi.fn(), end: vi.fn(), detach: vi.fn() }, ...(startup ? { codexStartup: { mode: 'Project Restricted', container: true, executable: '~\\AppData\\Local\\Programs\\Codex\\codex.exe', isBeforeInput: () => beforeInput.value } } : {}) } : undefined);
  const failed = vi.fn(); rpc.onClose = failed;
  return { rpc, child, end, failed, beforeInput };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('H5 I4 safely injected child and termination backend', () => {
  it('preserves a completed startup diagnostic if the input pipe reports the exit before close', async () => {
    const { rpc, child } = setup(true);
    const starting = rpc.request('initialize', {}).catch((e: Error) => e.message);
    child.stderr.write('failed to reload config\n');
    child.stdin.emit('error', new Error('fixture input closed'));
    expect(await starting).toContain('Codex wrote before exit: failed to reload config It did not receive your message.');
    child.emit('close', 1); await rpc.close();
  });
  it('names a Codex startup exit with its bounded redacted stderr tail and safe launch facts', async () => {
    const { rpc, child } = setup(true, true);
    const startup = rpc.request('initialize', {}).catch((error: Error) => error.message);
    child.stderr.write('failed to reload config: token=abcdefghijklmnopqrstuv\nsecond reason');
    child.emit('exit', 23); child.emit('close', 23);
    expect(await startup).toBe('Codex stopped before it finished starting (exit code 23). Started as Project Restricted; AppContainer on; executable ~\\AppData\\Local\\Programs\\Codex\\codex.exe. Codex wrote before exit: failed to reload config: token=[redacted] second reason It did not receive your message.');
    await rpc.close();
  });

  it('withholds a split stderr secret until close, then redacts it before the startup error records it', async () => {
    const { rpc, child } = setup(true);
    const startup = rpc.request('initialize', {}).catch((error: Error) => error.message);
    child.stderr.write('authorization=Bearer abcdefghijk');
    expect(await Promise.race([startup, Promise.resolve('waiting')])).toBe('waiting');
    child.stderr.write('lmnopqrstuvwxyz012345\n');
    child.emit('close', 7);
    await expect(startup).resolves.toBe('Codex stopped before it finished starting (exit code 7). Started as Project Restricted; AppContainer on; executable ~\\AppData\\Local\\Programs\\Codex\\codex.exe. Codex wrote before exit: authorization=[redacted] It did not receive your message.');
    await rpc.close();
  });

  it('keeps the final three redacted pre-input diagnostics, including a failure after initialize', async () => {
    const { rpc, child } = setup(true, true);
    const initialized = rpc.request('initialize', {});
    child.stdout.write('{"id":1,"result":{}}\n'); await initialized;
    const preparing = rpc.request('mcpServerStatus/list', {}).catch((error: Error) => error.message);
    child.stderr.write('first noise\nsecond noise\nthird noise\nfailed to reload config\n');
    child.emit('close', 41);
    await expect(preparing).resolves.toBe('Codex stopped before it accepted your message (exit code 41). Started as Project Restricted; AppContainer on; executable ~\\AppData\\Local\\Programs\\Codex\\codex.exe. Codex wrote before exit: second noise third noise failed to reload config It did not receive your message.');
    await rpc.close();
  });

  it('does not claim an unsubmitted message after submission has begun', async () => {
    const { rpc, child, beforeInput } = setup(true, true);
    beforeInput.value = false;
    const turn = rpc.request('turn/start', {}).catch((error: Error) => error.message);
    child.stderr.write('late provider output\n'); child.emit('close', 9);
    await expect(turn).resolves.toBe('Runtime connection closed; unacknowledged actions have unknown outcomes.');
    await rpc.close();
  });

  it('publishes an acknowledgement before later events in the very same pipe read', async () => {
    const { rpc, child } = setup(); let accepted = false, seen = 0;
    rpc.onMessage = () => { expect(accepted).toBe(true); seen++; };
    const response = rpc.request('turn/start', {}, 50, undefined, () => { accepted = true; });
    child.stdout.emit('data', Buffer.from('{"id":1,"result":{"turn":{"id":"exact"}}}\n' + Array.from({ length: 750 }, () => '{"method":"delta"}\n').join('')));
    await response; expect(seen).toBe(750); child.emit('close', 0); await rpc.close(); expect(fixture.terminate).not.toHaveBeenCalled();
  });
  it('a synchronous EOF write failure still memoizes one cleanup attempt', async () => {
    const { rpc, child, end } = setup(); end.mockImplementation(() => { throw Error('synthetic stdin end failure'); });
    const a = rpc.close(), caught = a.catch(e => e); expect(rpc.close()).toBe(a);
    expect((await caught).message).toContain('synthetic'); expect(end).toHaveBeenCalledTimes(1); expect(fixture.terminate).not.toHaveBeenCalled(); child.emit('close', 0);
  });
  it('marks submission only after bounded serialization succeeds and immediately before writing', async () => {
    const { rpc, child } = setup(), begun = vi.fn();
    await expect(rpc.request('turn/start', { text: 'x'.repeat(2_000_001) }, 50, begun)).rejects.toMatchObject({ code: 'NOT_SUBMITTED' }); expect(begun).not.toHaveBeenCalled();
    const pending = rpc.request('turn/start', {}, 50, begun); expect(begun).toHaveBeenCalledTimes(1); child.stdout.emit('data', Buffer.from('{"id":2,"result":{}}\n')); await pending; child.emit('close', 0); await rpc.close();
  });
  it.each(['malformed', 'oversized', 'eof', 'timeout'])('terminal %s detaches, bounds buffers and closes once despite continued output', async mode => {
    const { rpc, child, end, failed } = setup();
    const external = vi.fn(); child.stdout.on('data', external);
    const pending = rpc.request('test', {}, 50).catch(e => e);
    if (mode === 'malformed') child.stdout.emit('data', Buffer.from('not-json\n'));
    if (mode === 'oversized') child.stdout.emit('data', Buffer.alloc(4_000_001, 65));
    if (mode === 'eof') child.emit('close', 0);
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(51);
    const a = rpc.close(), b = rpc.close();
    expect(a).toBe(b);
    // At most 2 MB of synthetic late chunks; all are discarded by the terminal application transport.
    for (let i = 0; i < 20; i++) child.stdout.emit('data', Buffer.alloc(100_000, 65));
    expect((rpc as any).buffer.length).toBe(0);
    expect(child.stdout.listeners('data')).toEqual([external]);
    expect(failed).toHaveBeenCalledTimes(1);
    child.emit('close', 0); await a; await pending;
    expect(end.mock.calls.length).toBeLessThanOrEqual(1);
    expect(fixture.terminate).not.toHaveBeenCalled();
  });

  it('retains unconfirmed cleanup as failure without any PID termination, including duplicate close', async () => {
    const { rpc, child, end } = setup();
    child.stdout.emit('data', Buffer.from('malformed\n'));
    const a = rpc.close(), b = rpc.close();
    const error = a.catch(e => e);
    await vi.advanceTimersByTimeAsync(SDK_CLEANUP_GRACE_MS + TRANSPORT_DRAIN_MS + 1);
    expect((await error).message).toMatch(/exit.*unconfirmed|did not exit/i);
    expect(a).toBe(b); expect(end).toHaveBeenCalledTimes(1);
    expect(fixture.terminate).not.toHaveBeenCalled();
    child.emit('close', 0);
  });
});

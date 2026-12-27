import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the helper is plain JavaScript, sent as it is to the other computer
import { answer, blocks, execArgs, listeners, placed, serverOf, slot, system, unitState, vramOf } from './helper.mjs';

const show = (cmd: string) => `{ path=/x ; argv[]=${cmd} ; ignore_errors=no ; start_time=[n/a] ; pid=1 }`;
describe('the helper for another computer', () => {
  it('knows a model server by its command, and leaves every other service alone', () => {
    const of = (cmd: string) => serverOf(execArgs(show(cmd))) as unknown;
    expect(of('/opt/strata/bin/strata serve --profile /a.json --host 127.0.0.1 --port 8095')).toEqual({ kind: 'strata', port: 8095, healthPath: '/health' });
    expect(of('/usr/bin/llama-server -m m.gguf --port=9001')).toMatchObject({ kind: 'llama.cpp', port: 9001 });
    expect(of('/usr/bin/python3 /home/me/.local/bin/vllm serve some/model')).toMatchObject({ kind: 'vllm', port: 8000 });
    expect(of('/usr/local/bin/ollama serve')).toEqual({ kind: 'ollama', port: 11434, healthPath: '/api/version' });
    for (const other of ['/usr/bin/node monitor.cjs --port 80', '/usr/bin/strata bench', '/usr/bin/llama-server --port 99999', '']) expect(of(other)).toBeUndefined();
  });
  it('finds the port a running server really listens on', () => {
    expect(serverOf(['/usr/bin/llama-server'])).toMatchObject({ port: 9931 }); // no --port: the usual one of recent builds
    const row = (addr: string, st: string, inode: number) => `   0: ${addr} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000 100 0 0 10 0`;
    const table = ['  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode', row('0100007F:26CB', '0A', 7), row('0100007F:1F90', '0A', 8), row('0100007F:26CB', '01', 9), row('6B08A8C0:1F91', '0A', 10), row(`${'0'.repeat(32)}:2CAA`, '0A', 11)].join('\n');
    const all = listeners(table) as unknown, at = (port: number, ...sockets: string[]) => placed({ port }, all, new Set(sockets)) as unknown;
    expect(at(8080, '7', '9')).toEqual({ port: 9931, owns: true, taken: false }); // its own listening socket, not an open conversation
    expect(at(8081, '10')).toEqual({ port: 8081, owns: false, taken: false }); expect(at(1, '11')).toMatchObject({ port: 11434, owns: true }); // one network card only: not reachable; every address: is
    expect(at(8080, '7', '8')).toMatchObject({ port: 8080, owns: true }); // several ports: the one its command names
  });
  it('knows a port that another program has, whatever answers there', () => {
    const all = [{ port: 8095, socket: '1' }];
    expect(placed({ port: 8095 }, all, new Set(['1']))).toMatchObject({ owns: true, taken: false }); expect(placed({ port: 8095 }, all, new Set())).toMatchObject({ owns: false, taken: true });
    expect(placed({ port: 8095 }, [...all, { port: 8095, socket: '2' }], new Set(['1']))).toMatchObject({ owns: false, taken: true }); expect(placed({ port: 8095 }, [], new Set())).toMatchObject({ owns: false, taken: false });
  });
  it('reads several services and their states', () => {
    expect(blocks('Id=a.service\nExecStart={ x=y }\nActiveState=active\n\nId=b.service\nActiveState=failed\n').map((b: { Id: string }) => b.Id)).toEqual(['a.service', 'b.service']);
    expect([unitState('active', 'running', 'loaded'), unitState('activating', '', 'loaded'), unitState('deactivating', '', 'loaded'), unitState('failed', 'failed', 'loaded'), unitState('inactive', 'dead', 'loaded'), unitState('inactive', 'dead', 'not-found')]).toEqual(['running', 'starting', 'stopping', 'failed', 'stopped', 'missing']);
  });
  it('counts each graphics client once', () => {
    const info = (id: number, kib: number) => `drm-pdev:\t0000:03:00.0\ndrm-client-id:\t${id}\ndrm-memory-vram:\t${kib} KiB\n`;
    expect([...(vramOf([info(1, 2048), info(1, 2048), info(2, 1024), info(3, 4096).replace('03:00', '17:00'), 'pos: 0']) as Map<string, number>)]).toEqual([['0000:03:00.0', 3], ['0000:17:00.0', 4]]);
    expect(slot('00000000:2D:00.0')).toBe('0000:2d:00.0');
  });
  describe('starting', () => {
    // systemd as far as a start asks it: `show` answers from these, start and stop change them
    interface Unit { ActiveState: string; Result: string; InvocationID: string; limit?: boolean }
    let units: Record<string, Unit>, did: string[]; const real = system.run as unknown;
    const unit = (ActiveState = 'inactive', Result = 'success'): Unit => ({ ActiveState, Result, InvocationID: ActiveState === 'active' ? 'r1' : '' });
    beforeEach(() => {
      did = []; units = { 'a.service': unit('active'), 'b.service': unit(), 'c.service': unit() };
      system.run = (_file: string, args: string[]) => {
        const [, verb, ...rest] = args as [string, string, ...string[]], ok = (out = '') => Promise.resolve({ ok: true, code: 0, out, err: '' });
        if (verb === 'show') return ok(rest.slice(0, rest.indexOf('-p')).map((u) => (units[u] ? `Id=${u}\nLoadState=loaded\nExecStart=${show('/usr/bin/llama-server --port 9001')}\n${Object.entries(units[u]).map(([k, v]) => `${k}=${String(v)}`).join('\n')}` : `Id=${u}\nLoadState=not-found`)).join('\n\n'));
        const u = units[rest[0]!]!; did.push(`${verb} ${rest[0]!}`);
        if (verb === 'start' && u.limit) { u.Result = 'start-limit-hit'; return Promise.resolve({ ok: false, code: 1, out: '', err: 'Job failed' }); }
        if (verb === 'reset-failed') { u.limit = false; if (u.ActiveState === 'failed') u.ActiveState = 'inactive'; u.Result = 'success'; }
        if (verb === 'start') Object.assign(u, unit('active')); if (verb === 'stop') Object.assign(u, unit());
        return ok();
      };
    });
    afterEach(() => { system.run = real; });
    const start = (more = {}) => answer({ do: 'start', unit: 'b.service', among: ['a.service', 'c.service'], ...more }) as Promise<Record<string, unknown>>;
    it('does nothing unless exactly the servers agreed to run, in the same runs', async () => {
      for (const stop of [undefined, {}, { 'a.service': 'r0' }, { 'c.service': 'r1' }, { 'a.service': 'r1', 'c.service': 'r1' }, ['a.service']]) expect(await start({ stop })).toEqual({ changed: true, running: [{ unit: 'a.service', run: 'r1' }], state: 'stopped' });
      units['b.service'] = unit('active'); expect(await start({ stop: { 'a.service': 'r1' } })).toMatchObject({ changed: true, state: 'running' }); expect(did).toEqual([]);
    });
    it('stops them first, and clears the count of a server that ended well', async () => { expect(await start({ stop: { 'a.service': 'r1' } })).toMatchObject({ unit: 'b.service', state: 'running', run: 'r1' }); expect(did).toEqual(['stop a.service', 'reset-failed b.service', 'start b.service']); });
    it('leaves a failed server its count, until the person clears it', async () => {
      units = { 'b.service': { ...unit('failed', 'exit-code'), limit: true } };
      expect(await start({ among: [] })).toEqual({ limit: true, stopped: [] }); expect(did).toEqual(['start b.service']);
      expect(await start({ among: [], recover: true })).toMatchObject({ state: 'running' }); expect(did.slice(1)).toEqual(['reset-failed b.service', 'start b.service']);
    });
    it('stops nothing for a server that systemd already refuses', async () => {
      units['b.service'] = { ...unit('failed', 'start-limit-hit'), limit: true }; const stop = { 'a.service': 'r1' };
      expect(await start({ stop })).toEqual({ limit: true, stopped: [] }); expect(did).toEqual([]);
      expect(await start({ stop, recover: true })).toMatchObject({ state: 'running' }); expect(did).toEqual(['stop a.service', 'reset-failed b.service', 'start b.service']);
    });
    it('takes one start at a time', async () => { const both = await Promise.allSettled([start({ stop: { 'a.service': 'r1' } }), start({ stop: { 'a.service': 'r1' } })]); expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']); });
  });
  it('refuses what is not a service’s name or a question it knows', async () => {
    await expect(answer({ do: 'start', unit: 'x; reboot' })).rejects.toThrow(/not a service/); await expect(answer({ do: 'run', command: 'ls' })).rejects.toThrow(/does not know/);
  });
});

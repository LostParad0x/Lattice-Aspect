import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { machineSlug, startDoubts, type GpuProgram, type MachineReading, type MachineView, type StartAnswers, type StartQuestion } from '../../shared/machines.js';
import { LOCAL_ENDPOINT_ID } from '../../shared/local-runtimes.js';
import { parseEndpoints, resolveLocalEndpointSelection } from '../local/endpoints.js';
import { LocalServers } from '../local/servers.js';
import { Machines, endpointIdOf, readMachines, type MachinesOptions } from './service.js';
import { helperFile, installCommand, knownHosts, parseTarget, removeCommand, resolveTarget, runCommand, spawnSsh, sshArgs, sshProblem } from './ssh.js';

let dir: string, there: string, env: NodeJS.ProcessEnv;
const open: Machines[] = [];
const QWEN = { unit: 'qwen.service', label: 'Qwen4 35B', kind: 'strata', port: 8095, state: 'running' }, GEMMA = { unit: 'gemma.service', label: 'Gemma', kind: 'llama.cpp', port: 8096, state: 'stopped' };
const state = (s: Record<string, unknown>) => fs.writeFileSync(path.join(there, 'state.json'), JSON.stringify(s));
interface There { servers: Array<{ unit: string; state: string; runs?: number; count?: number }>; [k: string]: unknown }
const read = () => JSON.parse(fs.readFileSync(path.join(there, 'state.json'), 'utf8')) as There;
/** Something else on that computer changes what runs there. */
const meanwhile = (fn: (s: There) => void) => { const s = read(); fn(s); state(s); };
const set = (unit: string, to: string) => meanwhile((s) => { const x = s.servers.find((v) => v.unit === unit)!; x.state = to; if (to === 'running') x.runs = (x.runs ?? 1) + 1; });
const now = () => read().servers.map((s) => s.state);
const id = (unit: string, server = unit) => endpointIdOf('my-workstation', `${unit}.service`, server);
/** What a refused start asks, as the page gets it. */
const question = async (p: Promise<unknown>): Promise<StartQuestion> => { const e = await p.then(() => undefined, (x: Error & { code?: string; current?: StartQuestion }) => x); expect(e).toMatchObject({ code: 'CONFIRM_REQUIRED' }); return e!.current!; };
const agree = (q: StartQuestion): StartAnswers => ({ switch: q.running!.map(({ id: i, run }) => ({ id: i, run })) });
const served = async (url: string) => ((await (await fetch(`${url}/v1/models`)).json()) as { data?: Array<{ id: string }> }).data?.map((x) => x.id);
const make = (more: Partial<MachinesOptions> = {}): Machines => { const m = new Machines({ dataDir: path.join(dir, 'data'), home: dir, spawn: spawnSsh(env), resolve: (s, h) => resolveTarget(s, h, env), retryMs: [30], beatMs: 60_000, settleMs: 0, ...more }); open.push(m); return m; };
const until = async (what: () => boolean | Promise<boolean>, ms = 8_000) => { const end = Date.now() + ms; while (!(await what())) { if (Date.now() > end) throw Error('waited too long'); await new Promise((r) => setTimeout(r, 25)); } };
/** Connected, with the helper there and these servers chosen. */
async function ready(units = ['qwen.service'], more: Partial<MachinesOptions> = {}): Promise<{ m: Machines; v: MachineView }> {
  const m = make(more); await m.add({ ssh: 'my-workstation' }); await m.installHelper('my-workstation');
  return { m, v: await m.choose('my-workstation', { units }) };
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-machines-')); there = path.join(dir, 'there'); fs.mkdirSync(there);
  const script = path.join(dir, 'ssh.mjs');
  fs.writeFileSync(script, `import { standIn } from ${JSON.stringify(pathToFileURL(path.resolve('server/machines/standin/ssh.mjs')).href)};\nstandIn(${JSON.stringify(there)});\n`);
  env = { ...process.env, AGENTIC_OS_SSH_STANDIN: script };
  state({ servers: [QWEN, GEMMA] });
});
afterEach(async () => { await Promise.all(open.splice(0).map((m) => m.close())); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('connecting another computer', () => {
  it('asks for the helper before it puts one there, then connects', async () => {
    const m = make(), v = await m.add({ ssh: 'robin@my-workstation', label: 'Workstation' });
    expect(v).toMatchObject({ phase: 'no-helper', helperOutdated: false, machine: { id: 'workstation', label: 'Workstation', connect: true } });
    expect(fs.readdirSync(there)).toEqual(['state.json']);
    expect(await m.installHelper('workstation')).toMatchObject({ phase: 'connected', facts: { os: 'Stand-in Linux', helper: helperFile().hash } });
    expect(fs.readFileSync(path.join(there, `helper-${helperFile().hash}.mjs`), 'utf8')).toBe(helperFile().source);
  });
  it('offers to update a helper from another version', async () => {
    fs.writeFileSync(path.join(there, 'helper-abc.mjs'), '');
    expect(await make().add({ ssh: 'my-workstation' })).toMatchObject({ phase: 'no-helper', helperOutdated: true });
  });
  it.each([
    ['Host key verification failed.', /doesn’t know my-workstation yet/], ['robin@my-workstation: Permission denied (publickey).', /didn’t accept this PC’s SSH key/],
    ['ssh: connect to host my-workstation port 22: Connection timed out', /didn’t answer/], ['@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @', /no longer has the identity/],
  ])('says plainly why it cannot connect: %s', async (refuse, words) => {
    state({ servers: [], refuse });
    const v = await make().add({ ssh: 'my-workstation' });
    expect(v.phase).toBe('failed'); expect(v.detail).toMatch(words); expect(v.detail).not.toContain(refuse);
  });
  it('says when Node is missing there', async () => { state({ servers: [], node: false }); expect((await make().add({ ssh: 'my-workstation' })).detail).toMatch(/needs Node\.js 20 or later/); });
  it('keeps the list, signs in again at the next start, and leaves out what it cannot trust', async () => {
    const { m } = await ready(); await m.close();
    const next = make(); next.start();
    await until(() => next.endpoints().length === 1);
    expect(readMachines({ machines: [{ id: 'a', label: 'A', ssh: '-oProxyCommand=x', servers: [] }, { id: 'B!', label: 'B', ssh: 'b' }, { id: 'c', label: 'C', ssh: 'c', servers: [{ id: 's', label: 'S', kind: 'strata', unit: 'x; rm', port: 1, healthPath: '/' }, { id: 't', label: 'T', kind: 'strata', unit: 't.service', port: 99999, healthPath: '/' }] }] }).map((x) => [x.id, x.servers.length])).toEqual([['c', 0]]);
  });
  it('tries again when the connection is lost, and not when it was turned off', async () => {
    const { m } = await ready();
    const link = () => (m as unknown as { live: Map<string, { link?: { child?: { kill(): void } } }> }).live.get('my-workstation')?.link;
    const first = link(); first!.child!.kill();
    await until(() => m.endpoints().length === 0);
    await until(() => link() !== first && m.endpoints().length === 1);
    await m.setConnect('my-workstation', false);
    await new Promise((r) => setTimeout(r, 200));
    expect((await m.report()).machines[0]).toMatchObject({ phase: 'off' }); expect(m.endpoints()).toEqual([]);
  });
  it('leaves nothing running or listening when it closes', async () => {
    const { m } = await ready(), url = m.endpoints()[0]!.baseUrl, link = (m as unknown as { live: Map<string, { link: { child: { exitCode: number | null } } }> }).live.get('my-workstation')!.link;
    expect((await fetch(`${url}/health`)).ok).toBe(true);
    await m.close();
    expect(link.child.exitCode).toBe(0); await expect(fetch(`${url}/health`)).rejects.toThrow();
    expect(read().servers[0]!.state).toBe('running'); // the model server there is left as it is
  });
  it('removes its helper with the computer, and says when it could not', async () => {
    const { m } = await ready();
    expect(await m.remove('my-workstation')).toEqual({ removed: true, helperLeft: false }); expect(fs.readdirSync(there)).toEqual(['state.json']);
    await m.add({ ssh: 'my-workstation' }); await m.installHelper('my-workstation'); state({ servers: [], refuse: 'Connection timed out' });
    expect(await m.remove('my-workstation')).toEqual({ removed: true, helperLeft: true }); expect((await m.report()).machines).toEqual([]);
  });
});

describe('the model servers there', () => {
  it('are found there, chosen by the person, and usable by agents only while they answer', async () => {
    const changes: number[] = [], { m, v } = await ready(['qwen.service', 'gemma.service'], { changed: () => changes.push(1) });
    expect((await m.discover('my-workstation')).found.map((f) => [f.unit, f.port])).toEqual([['qwen.service', 8095], ['gemma.service', 8096]]);
    expect(v.servers.map((s) => [s.endpointId, s.state, s.reach])).toEqual([[id('qwen'), 'running', 'yes'], [id('gemma'), 'stopped', 'no']]);
    const [e, ...rest] = m.endpoints();
    expect(rest).toEqual([]); expect(e).toMatchObject({ id: id('qwen'), label: 'Qwen4 35B on my-workstation' });
    expect(parseEndpoints([e]).problems).toEqual([]); // the runtime hosts' file takes it
    expect(changes.length).toBeGreaterThan(0);
    await expect(m.choose('my-workstation', { units: ['nginx.service'] })).rejects.toThrow(/not a model server/);
  });
  it('say what to allow when SSH there refuses the port', async () => {
    state({ servers: [QWEN], deny: [8095] });
    const { m, v } = await ready();
    expect(v.servers[0]).toMatchObject({ reach: 'blocked', state: 'running' }); expect(v.servers[0]!.detail).toMatch(/PermitOpen/); expect(m.endpoints()).toEqual([]);
  });
  it('start, show as starting until they answer, and stop', async () => {
    state({ servers: [{ ...GEMMA, slow: 500 }] });
    const { m } = await ready(['gemma.service']);
    expect((await m.startServer('my-workstation', 'gemma')).servers[0]!.state).toBe('starting'); expect(m.endpoints()).toEqual([]);
    await until(() => m.endpoints().length === 1);
    expect((await m.stopServer('my-workstation', 'gemma')).servers[0]).toMatchObject({ state: 'stopped', reach: 'no' }); expect(m.endpoints()).toEqual([]);
  });
  it('are followed to the port they really listen on, which is kept', async () => {
    state({ servers: [{ ...GEMMA, port: 9931, listens: 8080, slow: 200 }] });
    const { m, v } = await ready(['gemma.service']); expect(v.servers[0]).toMatchObject({ port: 9931, state: 'stopped' });
    expect((await m.startServer('my-workstation', 'gemma')).servers[0]!.state).toBe('starting');
    const states = new Set<string>();
    await until(async () => { states.add((await m.report(true)).machines[0]!.servers[0]!.state); return m.endpoints().length === 1; });
    expect((await m.report(true)).machines[0]!.servers[0]).toMatchObject({ port: 8080, state: 'running', reach: 'yes' });
    expect([...states].filter((s) => !['starting', 'running', 'unknown'].includes(s))).toEqual([]);
    expect(readMachines(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'machines.json'), 'utf8')))[0]!.servers[0]!.port).toBe(8080);
  });
  it('stand in the list of model servers whether or not the computer is connected', async () => {
    const { m } = await ready(), qwen = id('qwen'), servers = new LocalServers({ dataDir: path.join(dir, 'data'), endpoints: () => m.endpoints(), machines: () => m });
    expect(await servers.state(qwen, true)).toMatchObject({ state: 'running', host: 'my-workstation', canStop: true, context: 131072, models: [{ id: 'stand-in-model' }] });
    await m.setConnect('my-workstation', false);
    expect((await servers.allWithProfiles(true)).find((s) => s.id === qwen)).toMatchObject({ state: 'not-running', canStart: false, detail: expect.stringContaining('isn’t connected') as string });
    expect(() => resolveLocalEndpointSelection({ configured: [], live: [], endpointId: qwen })).toThrow(/is not connected/);
  });
});

describe('two services that share a port', () => {
  const ALPHA = { unit: 'alpha.service', label: 'Alpha', port: 8095, state: 'running', model: 'alpha' }, BETA = { ...ALPHA, unit: 'beta.service', label: 'Beta', state: 'stopped', model: 'beta' }, BOTH = ['alpha.service', 'beta.service'];
  beforeEach(() => state({ servers: [ALPHA, BETA] }));
  it('offers only the one that runs, before and after a switch', async () => {
    const { m, v } = await ready(BOTH);
    expect(v.servers.map((s) => [s.id, s.state, s.reach])).toEqual([['alpha', 'running', 'yes'], ['beta', 'stopped', 'no']]);
    expect(m.endpoints().map((e) => e.id)).toEqual([id('alpha')]); expect(await served(m.endpoints()[0]!.baseUrl)).toEqual(['alpha']);
    await m.startServer('my-workstation', 'beta', agree(await question(m.startServer('my-workstation', 'beta'))));
    await until(() => m.endpoints().length === 1); expect(m.endpoints()[0]!.id).toBe(id('beta')); expect(await served(m.endpoints()[0]!.baseUrl)).toEqual(['beta']);
  });
  it('never answers an agent in the other’s name, even at an address it was given before the change', async () => {
    const { m } = await ready(BOTH), url = m.endpoints()[0]!.baseUrl;
    set('alpha.service', 'stopped'); set('beta.service', 'running'); // by someone else, and nothing here has looked yet
    const r = await fetch(`${url}/v1/models`); expect(r.status).toBe(503); expect(JSON.stringify(await r.json())).toMatch(/Alpha is not the model server answering/);
    await m.report(true); expect(m.endpoints().map((e) => e.id)).toEqual([id('beta')]);
  });
  it('offers neither while their state is unknown, and the right one after a reconnect', async () => {
    const { m } = await ready(BOTH), link = () => (m as unknown as { live: Map<string, { link?: { look: unknown; child?: { kill(): void } } }> }).live.get('my-workstation')?.link;
    link()!.look = () => Promise.reject(Error('no answer'));
    expect((await m.report(true)).machines[0]!.servers.map((s) => [s.state, s.reach])).toEqual([['unknown', 'no'], ['unknown', 'no']]); expect(m.endpoints()).toEqual([]);
    await expect(m.startServer('my-workstation', 'beta')).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('nothing was changed') as string });
    set('alpha.service', 'stopped'); set('beta.service', 'running'); link()!.child!.kill();
    await until(() => m.endpoints().length === 1); expect(m.endpoints()[0]!.id).toBe(id('beta'));
  });
  it('says so when another program has the port of a server that runs', async () => {
    set('beta.service', 'running');
    const { m, v } = await ready(BOTH); expect(v.servers[1]).toMatchObject({ state: 'running', reach: 'no', detail: expect.stringContaining('Another program on my-workstation uses port 8095') as string }); expect(m.endpoints()).toHaveLength(1);
  });
});

describe('a start', () => {
  const ALL = ['alpha.service', 'beta.service', 'gamma.service'], at = (unit: string, port: number, st = 'stopped', more = {}) => ({ unit: `${unit}.service`, label: unit[0]!.toUpperCase() + unit.slice(1), port, state: st, ...more });
  const beta = (m: Machines, how?: StartAnswers) => m.startServer('my-workstation', 'beta', how);
  it('stops only the servers agreed to, in the runs that were shown', async () => {
    state({ servers: [at('alpha', 9001, 'running'), at('beta', 9002), at('gamma', 9003)] });
    const { m } = await ready(ALL), first = await question(beta(m)); expect(first.running).toMatchObject([{ id: 'alpha', label: 'Alpha' }]); expect(now()).toEqual(['running', 'stopped', 'stopped']);
    set('alpha.service', 'stopped'); set('gamma.service', 'running'); // while the question is open
    const second = await question(beta(m, agree(first))); expect(second.running!.map((r) => r.id)).toEqual(['gamma']); expect(now()).toEqual(['stopped', 'stopped', 'running']);
    set('gamma.service', 'stopped'); set('gamma.service', 'running'); // the same service, started anew by someone
    const third = await question(beta(m, agree(second))); expect(third.running![0]!.run).not.toBe(second.running![0]!.run); expect(now()).toEqual(['stopped', 'stopped', 'running']);
    await beta(m, agree(third)); expect(now()).toEqual(['stopped', 'running', 'stopped']);
  });
  it('leaves everything as it is when the computer finds other servers than agreed at the last moment', async () => {
    state({ servers: [at('alpha', 9001, 'running'), at('beta', 9002), at('gamma', 9003)] });
    const { m } = await ready(ALL, { settleMs: 400 }), yes = agree(await question(beta(m))), start = beta(m, yes);
    await new Promise((r) => setTimeout(r, 250)); set('gamma.service', 'running'); // after this PC looked, before that one acts
    expect((await question(start)).running!.map((r) => r.id)).toEqual(['alpha', 'gamma']); expect(now()).toEqual(['running', 'stopped', 'running']);
    await until(() => m.endpoints().length === 2); // Alpha is offered again
  });
  it('is one at a time on a computer, whoever asks', async () => {
    state({ servers: [at('alpha', 9001), at('beta', 9002), at('gamma', 9003)] });
    const { m } = await ready(ALL, { settleMs: 100 }), one = m.startServer('my-workstation', 'alpha'), more = [beta(m), m.startEndpoint(id('gamma')), m.stopServer('my-workstation', 'alpha'), m.choose('my-workstation', { units: [] }), m.setConnect('my-workstation', false), m.remove('my-workstation')];
    for (const r of await Promise.allSettled(more)) expect(r).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT', message: expect.stringContaining('is starting Alpha on my-workstation') as string } });
    await one; expect(now()).toEqual(['running', 'stopped', 'stopped']);
    await expect(m.startServer('my-workstation', 'alpha')).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('already running') as string });
  });
  it('asks about a card that is in use, and a yes covers only what it said', async () => {
    const program = (pid: number, name = 'llama-server') => ({ name, pid, memoryMib: 9000 });
    state({ servers: [at('beta', 9002)], programs: [program(7)] });
    let held: string | undefined; const { m } = await ready(['beta.service'], { pause: { holding: () => held } });
    const q = await question(beta(m)); expect(q.doubts).toEqual(['program:7']); await expect(beta(m)).rejects.toThrow(/llama-server already uses 8\.8 GB/);
    await expect(m.startEndpoint(id('beta'))).rejects.toMatchObject({ code: 'CONFLICT' });
    meanwhile((s) => { s.programs = [program(8, 'python')]; }); expect((await question(beta(m, { anyway: q.doubts }))).doubts).toEqual(['program:8']); expect(now()).toEqual(['stopped']);
    held = 'Everything is paused.'; await expect(beta(m, { anyway: ['program:8'] })).rejects.toMatchObject({ code: 'PAUSED' });
    held = undefined; await beta(m, { anyway: ['program:8'] }); expect(now()).toEqual(['running']);
  });
  it('does not take an earlier reading for the card as it is now', async () => {
    state({ servers: [at('beta', 9002)] });
    const { m, v } = await ready(['beta.service']); expect(v.reading?.gpuPrograms).toEqual([]);
    meanwhile((s) => { s.programs = [{ name: 'job', pid: 9, memoryMib: 23040 }]; s.status = 'fail'; });
    expect((await question(beta(m))).doubts).toEqual(['unread']); await expect(m.startEndpoint(id('beta'))).rejects.toMatchObject({ code: 'CONFLICT' }); expect(now()).toEqual(['stopped']);
    const shown = (await m.report(true)).machines[0]!; expect(shown.unread).toBe(true); expect(shown.reading).toBeUndefined();
    meanwhile((s) => { delete s.status; }); expect((await question(beta(m, { anyway: ['unread'] }))).doubts).toEqual(['program:9']); // it can be read again, and it is in use
  });
  it('lets a person switch back and forth, and leaves a server that keeps failing to its limit', async () => {
    state({ servers: [at('alpha', 9001, 'running', { burst: 2 }), at('beta', 9002, 'stopped', { burst: 2 })] });
    const { m } = await ready(['alpha.service', 'beta.service']);
    for (let i = 0; i < 3; i++) for (const to of ['beta', 'alpha']) await m.startServer('my-workstation', to, agree(await question(m.startServer('my-workstation', to))));
    expect(now()).toEqual(['running', 'stopped']);
    await m.stopServer('my-workstation', 'alpha'); meanwhile((s) => { Object.assign(s.servers[1]!, { crashes: true, count: 0 }); });
    for (let i = 0; i < 2; i++) expect((await beta(m)).servers[1]!.state).toBe('failed');
    const q = await question(beta(m)); expect(q).toEqual({ recover: true }); expect(read().servers[1]!.count).toBe(2); await expect(m.startEndpoint(id('beta'))).rejects.toMatchObject({ code: 'CONFLICT' });
    await beta(m, { recover: true }); expect(read().servers[1]!.count).toBe(1);
  });
  it('does not stop a server that works for one that keeps failing', async () => {
    state({ servers: [at('alpha', 9001, 'running'), at('beta', 9002, 'failed', { crashes: true, burst: 1, count: 1, result: 'start-limit-hit' })] });
    const { m } = await ready(['alpha.service', 'beta.service']), yes = agree(await question(beta(m)));
    expect(await question(beta(m, yes))).toEqual({ recover: true }); expect(now()).toEqual(['running', 'failed']); await until(() => m.endpoints().length === 1);
    await beta(m, { ...yes, recover: true }); expect(now()).toEqual(['stopped', 'failed']);
  });
});

describe('what stands against a start', () => {
  const R97 = { id: 'a', name: 'R9700', memoryUsedMib: 80, memoryTotalMib: 32624 }, WX = { id: 'b', name: 'WX 3100', memoryUsedMib: 40, memoryTotalMib: 4096 };
  const reading = (used: number, programs: Array<Partial<GpuProgram>> = [], more: Partial<MachineReading> = {}): MachineReading => ({ at: '', cpu: { name: '', threads: 1 }, memory: { usedMib: 1, totalMib: 2 }, gpus: [WX, { ...R97, memoryUsedMib: used }], gpuPrograms: programs.map((p, i) => ({ name: 'job', pid: i + 1, memoryMib: 0, card: 'a', ...p })), whole: true, ...more });
  const keys = (a: MachineReading | undefined, b = a, server = {}) => startDoubts('PC', { label: 'Qwen', ...server }, a, b).map((d) => d.key);
  it('is nothing on a free card, or on a computer without one', () => { expect(keys(reading(80))).toEqual([]); expect(keys(reading(0, [], { gpus: [] }))).toEqual([]); });
  it('is a reading that is missing or not whole, first or second', () => { for (const [a, b] of [[undefined, reading(80)], [reading(80), undefined], [reading(80, [], { whole: false }), reading(80)], [reading(80), reading(80, [], { whole: undefined })]] as const) expect(startDoubts('PC', { label: 'Qwen' }, a, b).map((d) => d.key)).toEqual(['unread']); });
  it('is several small programs as much as one large one', () => {
    expect(keys(reading(6224, Array.from({ length: 4 }, () => ({ memoryMib: 1536 }))))).toEqual(['card']); expect(keys(reading(9080, [{ memoryMib: 9000 }]))).toEqual(['program:1']);
    expect(keys(reading(6224))).toEqual(['card']); // someone else's, which only the card itself counts
  });
  it('is a job that has opened the card or is still loading', () => { expect(keys(reading(300, [{ memoryMib: 200, compute: true }]))).toEqual(['program:1']); expect(keys(reading(200), reading(900))).toEqual(['growing']); });
  it('is not the screen’s own card, nor what this server or those it replaces hold', () => {
    expect(keys(reading(80, [{ memoryMib: 3000, card: 'b' }], { gpus: [{ ...WX, memoryUsedMib: 3500 }, R97] }))).toEqual([]); { const r = reading(80, [{ memoryMib: 3000, card: 'b' }], { gpus: [{ ...WX, memoryUsedMib: 3500 }, R97] }); expect(keys(r, r, { card: 'b' })).toEqual(['program:1']); }
    expect(keys(reading(28_000, [], { held: [{ unit: 'x', card: 'a', memoryMib: 27_900 }] }))).toEqual([]);
  });
  it('is too little room for what the server took last time', () => { expect(keys(reading(1900), reading(1900), { memoryMib: 31_000 })).toEqual(['room']); expect(keys(reading(1900), reading(1900), { memoryMib: 27_700 })).toEqual([]); });
});

describe('what an agent is bound to', () => {
  const saved = (label: string, unit: string, more = {}) => ({ id: label, label, ssh: label, connect: false, servers: [{ id: unit, label: unit, kind: 'strata', unit: `${unit}.service`, port: 1, healthPath: '/health', ...more }], addedAt: '' });
  const ids = (machines: unknown[]) => readMachines({ machines }).map((m) => m.servers[0]!.endpointId), A = saved('lab', 'west-qwen'), B = saved('lab-west', 'qwen');
  it('keeps an older id that only one server has, and gives two that shared one their own, in either order', () => {
    expect(ids([A])).toEqual(['machine-lab-west-qwen']); expect(ids([B])).toEqual(['machine-lab-west-qwen']);
    const both = ids([A, B]); expect(new Set([...both, 'machine-lab-west-qwen']).size).toBe(3); expect(ids([B, A])).toEqual([...both].reverse());
    for (const e of both) expect(e).toMatch(LOCAL_ENDPOINT_ID);
  });
  it('keeps an older id through a restart, whatever is added later', async () => {
    const file = path.join(dir, 'data', 'machines.json'); fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, JSON.stringify({ version: 1, machines: [A] }));
    await make().close(); const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { machines: unknown[] };
    expect(ids(kept.machines)).toEqual(['machine-lab-west-qwen']); expect(ids([...kept.machines, saved('lab-west', 'qwen', { endpointId: endpointIdOf('lab-west', 'qwen.service', 'qwen') })])).toEqual(['machine-lab-west-qwen', endpointIdOf('lab-west', 'qwen.service', 'qwen')]);
    expect(() => resolveLocalEndpointSelection({ configured: [], live: [], endpointId: 'machine-lab-west-qwen' })).toThrow(/choose the agent’s model again/);
  });
  it('is the same again when a computer is removed and added back, and never another computer’s', async () => {
    const { m, v } = await ready(), was = v.servers[0]!.endpointId; await m.remove('my-workstation');
    await m.add({ ssh: 'other', label: 'my-workstation' }); await m.installHelper('my-workstation'); expect((await m.choose('my-workstation', { units: ['qwen.service'] })).servers[0]!.endpointId).not.toBe(was); await m.remove('my-workstation');
    await m.add({ ssh: 'my-workstation' }); await m.installHelper('my-workstation'); expect((await m.choose('my-workstation', { units: ['qwen.service'] })).servers[0]!.endpointId).toBe(was);
  });
});

describe('the SSH it uses', () => {
  const target = { host: 'h', user: 'robin', port: 22, identities: ['C:\\Users\\A B\\.ssh\\k'], knownHosts: ['C:\\Users\\A B\\.ssh\\known hosts'] };
  it('opens only loopback forwards, asks nothing and accepts no unknown computer', () => {
    const args = sshArgs(target, [{ local: 5001, remote: 8095 }], 'x'), line = args.join(' ');
    expect(args.slice(0, 2)).toEqual(['-F', 'none']); expect(line).toContain('-L 127.0.0.1:5001:127.0.0.1:8095');
    for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'GatewayPorts=no', 'UserKnownHostsFile="C:/Users/A B/.ssh/known hosts"']) expect(args).toContain(o);
    expect(args.slice(-3)).toEqual(['--', 'robin@h', 'x']);
    expect(() => sshArgs({ ...target, knownHosts: [] }, [], 'x')).toThrow(/doesn’t know this computer/);
  });
  it('reads what a name in the settings stands for', () => {
    const t = parseTarget('user robin\nhostname 10.0.0.5\nport 2222\nidentityfile ~/.ssh/a\nidentityfile ~/.ssh/missing\nuserknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2\n', '/home/me', (f) => !/missing|hosts2/.test(f));
    expect(t).toEqual({ host: '10.0.0.5', user: 'robin', port: 2222, identities: ['/home/me/.ssh/a'], knownHosts: ['/home/me/.ssh/known_hosts'] });
    expect(() => parseTarget('hostname h\nproxyjump other\n', '/')).toThrow(/ProxyJump/);
    fs.mkdirSync(path.join(dir, '.ssh')); fs.writeFileSync(path.join(dir, '.ssh', 'config'), 'Host my-workstation *.lan\n  HostName 10.0.0.5\nHost *\n  User x\nhost nas\n');
    expect(knownHosts(dir)).toEqual(['my-workstation', 'nas']);
  });
  it('sends commands every login shell passes on unchanged', () => {
    for (const c of [runCommand('abc123'), installCommand('abc123', 10), removeCommand()]) { expect(c.startsWith("sh -c '") && c.endsWith("'")).toBe(true); expect(c.slice(7, -1)).not.toMatch(/['\\]/); }
    expect(sshProblem('something new', 'PC')).toBe('The SSH connection to PC ended before it was ready.');
  });
  it('makes ids an agent’s settings can hold', () => {
    expect(endpointIdOf('a', 'b.service', machineSlug('lattice-qwen4-with-a-long-name', []))).toMatch(LOCAL_ENDPOINT_ID); expect(machineSlug('NAS', ['nas'])).toBe('nas-2'); expect(machineSlug('日本', [])).toBe('pc');
  });
});

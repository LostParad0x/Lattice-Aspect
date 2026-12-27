import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { LaunchProfiles, portInUse, shapeProblems } from '../local/profiles.js';
import { withLiveEndpoints, type LocalEndpointConfig } from '../local/endpoints.js';
import { usableEndpoints } from '../local/routes.js';
import { knownCardLabels } from '../local/card-tags.js';
import { LocalServers } from '../local/servers.js';
import { CapabilityReader, parseHelp } from '../local/capabilities.js';
import type { RunCommand } from '../local/hardware.js';
import { WINDOW_REQUIRED, aliasFor, argProblem, buildCommand, capabilityProblems, commandLine, type LaunchProfile } from '../../shared/local-profiles.js';

/** Launch profiles (upgrade plan 4.4, 2026-11-10). Every server here is a stand-in Node script (fixtures/fake-model-server.cjs)
 * on a free port this test chose; no real model server is started, stopped or signalled. Each process ends itself within
 * 20 s, and each test ends what it started by its handle in afterEach. */

const STANDIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-model-server.cjs');
const HELP = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'llama-server-help-b12395.txt'), 'utf8');
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a log still open: left for the OS */ } }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lp-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const llama = path.join(bin, 'llama-server.exe'), ollama = path.join(bin, 'ollama.exe'), model = path.join(dir, 'model-q4_k_m.gguf');
  fs.writeFileSync(llama, ''); fs.writeFileSync(ollama, ''); fs.writeFileSync(model, Buffer.alloc(2048));
  return { dir, data: path.join(dir, 'data'), llama, ollama, model };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}

/** Runs the stand-in in place of the program the profile names, with the argument list the profile built. */
function standinSpawn(mode: () => string, seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; detached?: boolean }> = []) {
  return (command: string, args: string[], options: SpawnOptions) => {
    seen.push({ command, args, env: options.env ?? {}, detached: options.detached });
    const c = nodeSpawn(process.execPath, [STANDIN, ...args], { ...options, env: { ...options.env, STANDIN_MODE: mode(), STANDIN_LIFE_MS: '20000' } });
    children.push(c);
    return c;
  };
}

function stranger(port: number): Promise<ChildProcess> {
  const c = nodeSpawn(process.execPath, [STANDIN, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, STANDIN_LIFE_MS: '20000' }, windowsHide: true });
  children.push(c);
  return new Promise((resolve) => c.stderr!.on('data', (d: Buffer) => { if (/listening/.test(String(d))) resolve(c); }));
}

const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const llamaInput = (s: ReturnType<typeof sandbox>, port: number, more: Partial<LaunchProfile> = {}) => ({ name: 'Qwen on llama.cpp', backend: 'llama-cpp', executable: s.llama, model: s.model, port, contextTokens: 8192, gpuLayers: 99, devices: 'Vulkan0', extraArgs: ['--jinja'], startTimeoutSec: 10, ...more });

describe('Launch profiles: the command, as an argument list', () => {
  it('builds llama.cpp\'s and Ollama\'s commands from the profile, and refuses a linked-only backend', () => {
    // the alias is always sent (cockpit plan C2); with no name to make it from, it is local-model
    const llama = buildCommand({ backend: 'llama-cpp', executable: 'C:\\llama\\llama-server.exe', model: 'D:\\Models\\a b.gguf', port: 9100, contextTokens: 8192, gpuLayers: 40, devices: 'CUDA0,Vulkan1', extraArgs: ['--jinja', '--temp', '0.7'] });
    expect(llama.command).toBe('C:\\llama\\llama-server.exe');
    expect(llama.args).toEqual(['-m', 'D:\\Models\\a b.gguf', '--host', '127.0.0.1', '--port', '9100', '-c', '8192', '-ngl', '40', '--device', 'CUDA0,Vulkan1', '--alias', 'local-model', '--jinja', '--temp', '0.7']);
    expect(llama.env).toEqual({});
    expect(llama.line).toBe('C:\\llama\\llama-server.exe -m "D:\\Models\\a b.gguf" --host 127.0.0.1 --port 9100 -c 8192 -ngl 40 --device CUDA0,Vulkan1 --alias local-model --jinja --temp 0.7');
    const bare = buildCommand({ backend: 'llama-cpp', executable: 'C:\\l\\llama-server.exe', model: 'C:\\m.gguf', port: 9101, contextTokens: 4096, extraArgs: [] });
    expect(bare.args).toEqual(['-m', 'C:\\m.gguf', '--host', '127.0.0.1', '--port', '9101', '-c', '4096', '--alias', 'local-model']);
    expect(() => buildCommand({ backend: 'llama-cpp', executable: 'C:\\l\\llama-server.exe', model: 'C:\\m.gguf', port: 9101, extraArgs: [] })).toThrow(WINDOW_REQUIRED);
    expect(buildCommand({ backend: 'ollama', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11500, extraArgs: [] })).toEqual({ command: 'C:\\o\\ollama.exe', args: ['serve'], env: { OLLAMA_HOST: '127.0.0.1:11500' }, line: 'OLLAMA_HOST=127.0.0.1:11500 C:\\o\\ollama.exe serve' });
    const ollama = buildCommand({ backend: 'ollama', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11500, contextTokens: 16384, extraArgs: [] });
    expect(ollama).toEqual({ command: 'C:\\o\\ollama.exe', args: ['serve'], env: { OLLAMA_HOST: '127.0.0.1:11500', OLLAMA_CONTEXT_LENGTH: '16384' }, line: 'OLLAMA_HOST=127.0.0.1:11500 OLLAMA_CONTEXT_LENGTH=16384 C:\\o\\ollama.exe serve' });
    for (const backend of ['lm-studio', 'strata', 'vllm', 'openai'] as const) expect(() => buildCommand({ backend, executable: 'C:\\x.exe', model: 'm', port: 9000, extraArgs: [] })).toThrow(/linked only/);
    expect(commandLine({ command: 'a', args: ['say "hi"'], env: {} })).toBe('a "say \\"hi\\""');
  });

  it('refuses arguments a shell would act on, that download a model, or that override the profile\'s own fields', () => {
    for (const a of ['--x&&calc', 'a|b', '>out.txt', 'a;b', '`x`', '$(whoami)', '%PATH%', 'cmd.exe', 'powershell', '/c', '-EncodedCommand', 'line\nbreak']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/shell/);
    for (const a of ['-hf', '--hf-repo', '--model-url', '-mu']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/download/);
    for (const a of ['--host', '--port=80', '-m', '-c', '--device']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/profile's own fields/);
    // --flash-attn and -fa were free extra arguments until cockpit plan C2 made flash attention a field
    for (const a of ['--jinja', 'on', '--temp', '0.7', 'C:\\Models\\mmproj.gguf', '--spec-draft-n-min', '--cache-type-k-draft', '--no-mmap']) expect(argProblem(a, 'llama-cpp'), a).toBeUndefined();
  });
});

describe('Launch profiles: the card a device is (2026-11-25)', () => {
  it('names a profile\'s device from the build\'s device list already read in this run; with none kept, nothing, and no program is run', async () => {
    const s = sandbox(), port = await freePort();
    const kept = new Map<string, Array<{ id: string; name: string }>>();
    let listed = 0;
    // a reader whose device list is only ever the one kept; listDevices (the program run) counts if it were called
    const reader = { devices: (exe: string) => kept.get(exe.toLowerCase()), cached: () => undefined, listDevices: async () => { listed += 1; return { executable: s.llama }; } } as unknown as CapabilityReader;
    const lp = new LaunchProfiles({ dataDir: s.data, capabilities: reader });
    const v = await lp.create(llamaInput(s, port, { devices: 'Vulkan1' }));
    expect(v.deviceNames).toBeUndefined();
    kept.set(s.llama.toLowerCase(), [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER' }, { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700 (RADV GFX1201)' }]);
    expect(lp.report().profiles[0]!.deviceNames).toEqual([{ id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700 (RADV GFX1201)' }]);
    // a device the kept list does not name gives no name
    const other = await lp.create(llamaInput(s, await freePort(), { name: 'Other', devices: 'Vulkan5' }));
    expect(other.deviceNames).toBeUndefined();
    expect(listed).toBe(0);
  });
});

describe('Launch profiles: the display-only card name (2026-11-25)', () => {
  it('is stored, read back, kept through an edit that leaves the devices, and dropped when they change; a profile without it loads as before', async () => {
    const s = sandbox(), port = await freePort();
    const lp = new LaunchProfiles({ dataDir: s.data });
    const plain = await lp.create(llamaInput(s, port, { name: 'Without a name' }));
    expect(plain.profile.cardName).toBeUndefined();
    const v = await lp.create(llamaInput(s, await freePort(), { devices: 'Vulkan1', cardName: 'AMD Radeon(TM) AI PRO R9700' }));
    expect(v.profile).toMatchObject({ cardName: 'AMD Radeon AI PRO R9700', devices: 'Vulkan1' });
    expect(v.profile.card).toBeUndefined();
    const again = new LaunchProfiles({ dataDir: s.data });
    expect(again.report().profiles.map((x) => x.profile.cardName ?? null)).toEqual([null, 'AMD Radeon AI PRO R9700']);
    // the full form's edit does not send it: kept while the devices stay, dropped when they change
    const kept = await again.update(v.profile.id, llamaInput(s, v.profile.port, { devices: 'Vulkan1', contextTokens: 16384 }));
    expect(kept.profile.cardName).toBe('AMD Radeon AI PRO R9700');
    const moved = await again.update(v.profile.id, llamaInput(s, v.profile.port, { devices: 'Vulkan0' }));
    expect(moved.profile.cardName).toBeUndefined();
    await expect(again.create(llamaInput(s, await freePort(), { name: 'Bad', cardName: 'line\nbreak' }))).rejects.toThrow(/"cardName"/);
  });

  it('two profiles naming the same card both start, as before: the name is no card tag, so no card check is asked', async () => {
    const s = sandbox(), asked: string[] = [];
    // a card check that would refuse any card it were asked about
    const cardCheck = async (card: string) => { asked.push(card); return { kind: 'launch-profile' as const, id: 'other', label: 'Another server' }; };
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok'), pollMs: 100, graceMs: 500, cardCheck });
    const a = await lp.create(llamaInput(s, await freePort(), { name: 'Speech', devices: 'Vulkan1', cardName: 'AMD Radeon AI PRO R9700' }));
    const b = await lp.create(llamaInput(s, await freePort(), { name: 'Chat', devices: 'Vulkan1', cardName: 'AMD Radeon AI PRO R9700' }));
    await lp.start(a.profile.id); await lp.settled(a.profile.id);
    await lp.start(b.profile.id); await lp.settled(b.profile.id);
    expect([lp.get(a.profile.id).state, lp.get(b.profile.id).state]).toEqual(['running', 'running']);
    expect(asked).toEqual([]);
    expect(lp.cardHolders('AMD Radeon AI PRO R9700')).toEqual([]);
    await lp.stop(a.profile.id); await lp.stop(b.profile.id);
  }, 30_000);

  it('Image and video\'s card list is unchanged by it: only card tags are known card labels', async () => {
    const s = sandbox();
    const h = testApp();
    const lp = new LaunchProfiles({ dataDir: s.data });
    h.ctx.localProfiles = lp;
    const before = knownCardLabels(h.ctx);
    await lp.create(llamaInput(s, await freePort(), { devices: 'Vulkan1', cardName: 'AMD Radeon AI PRO R9700' }));
    expect(knownCardLabels(h.ctx)).toEqual(before);
    expect(knownCardLabels(h.ctx)).not.toContain('AMD Radeon AI PRO R9700');
  });
});

describe('Launch profiles: validation', () => {
  it('refuses a port in use, a path that does not exist, a shell argument and a program that is not the backend\'s', async () => {
    const s = sandbox(), held = await freePort(), free = await freePort();
    const busy = await stranger(held);
    const lp = new LaunchProfiles({ dataDir: s.data });
    await expect(lp.create(llamaInput(s, held))).rejects.toThrow(/127\.0\.0\.1:\d+ is already in use/);
    await expect(lp.create(llamaInput(s, free, { model: path.join(s.dir, 'missing.gguf') }))).rejects.toThrow(/model file .* does not exist/);
    await expect(lp.create(llamaInput(s, free, { executable: path.join(s.dir, 'bin', 'nope', 'llama-server.exe') }))).rejects.toThrow(/program .* does not exist/);
    await expect(lp.create(llamaInput(s, free, { cwd: path.join(s.dir, 'nowhere') }))).rejects.toThrow(/working folder .* does not exist/);
    await expect(lp.create(llamaInput(s, free, { extraArgs: ['--x', '&&', 'calc'] }))).rejects.toThrow(/shell/);
    await expect(lp.create(llamaInput(s, free, { executable: 'C:\\Windows\\System32\\cmd.exe' }))).rejects.toThrow(/never runs another program or a shell/);
    await expect(lp.create({ ...llamaInput(s, free), backend: 'ollama', executable: s.ollama, model: 'qwen3:8b', extraArgs: ['--x'] })).rejects.toThrow(/Ollama's server takes its settings/);
    expect(shapeProblems({ name: 'x', backend: 'vllm', port: 80 })).toEqual(['"port" must be a whole number from 1024 to 65535.']);
    // a linked-only backend's port is expected to be in use: it is where the server already runs
    const linked = await lp.create({ name: 'vLLM in WSL', backend: 'vllm', model: 'qwen3.8-27b', port: held });
    expect(linked).toMatchObject({ startable: false, state: 'stopped', profile: { backend: 'vllm', extraArgs: [], leaveRunning: false } });
    expect(linked.command).toBeUndefined();
    const ok = await lp.create(llamaInput(s, free));
    expect(ok).toMatchObject({ startable: true, state: 'stopped', modelBytes: 2048, command: { args: expect.arrayContaining(['--port', String(free)]) } });
    // stored, and read back by a new instance
    expect(new LaunchProfiles({ dataDir: s.data }).report().profiles.map(v => v.profile.name)).toEqual(['vLLM in WSL', 'Qwen on llama.cpp']);
    expect(exited(busy)).toBe(false);
  });
});

describe('Launch profiles: start, health, stop', () => {
  it('starts the argument list directly, waits for health, becomes an endpoint, and stop ends it and the endpoint goes', async () => {
    const s = sandbox(), port = await freePort(), seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; detached?: boolean }> = [];
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok', seen), pollMs: 100, graceMs: 500, env: { ...process.env, STANDIN_SECRET_TOKEN: 'not-for-the-server' } });
    const v = await lp.create(llamaInput(s, port));
    expect(lp.endpoints()).toEqual([]);
    const starting = await lp.start(v.profile.id);
    expect(starting.state).toBe('starting');
    await lp.settled(v.profile.id);
    const running = lp.get(v.profile.id);
    expect(running).toMatchObject({ state: 'running', endpointId: `profile-${v.profile.id}`, pid: expect.any(Number) });
    expect(seen[0]).toMatchObject({ command: s.llama, args: ['-m', s.model, '--host', '127.0.0.1', '--port', String(port), '-c', '8192', '-ngl', '99', '--device', 'Vulkan0', '--alias', 'qwen-on-llama.cpp', '--jinja'], detached: false });
    expect(seen[0]!.env.STANDIN_SECRET_TOKEN).toBeUndefined();
    expect(running.lines?.join('\n')).toMatch(/secret=absent/);
    expect(lp.endpoints()).toEqual([{ id: `profile-${v.profile.id}`, label: 'Qwen on llama.cpp', baseUrl: `http://127.0.0.1:${port}`, healthPath: '/health', startTimeoutSec: 10, contextTokens: 8192 }]);
    expect((await lp.health(v.profile.id)).health).toMatchObject({ answering: true, status: 200, ours: true });
    expect(await lp.start(v.profile.id)).toMatchObject({ state: 'running' });
    expect(seen).toHaveLength(1);
    await expect(lp.update(v.profile.id, llamaInput(s, port))).rejects.toThrow(/Stop its server/);
    const stopped = await lp.stop(v.profile.id);
    expect(stopped.state).toBe('stopped');
    expect(exited(children[0]!)).toBe(true);
    expect(lp.endpoints()).toEqual([]);
    expect(await portInUse(port)).toBe(false);
    await expect(lp.stop(v.profile.id)).rejects.toThrow(/has no running server of its own for .*, so it stops nothing/);
  }, 30_000);

  it('Ollama: OLLAMA_HOST carries the port and the window, and its health route is /api/tags', async () => {
    const s = sandbox(), port = await freePort(), seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok', seen), pollMs: 100, graceMs: 500 });
    const v = await lp.create({ name: 'Ollama 2', backend: 'ollama', executable: s.ollama, model: 'qwen3:8b', port, contextTokens: 16384, startTimeoutSec: 10 });
    await lp.start(v.profile.id); await lp.settled(v.profile.id);
    expect(lp.get(v.profile.id).state).toBe('running');
    expect(seen[0]).toMatchObject({ args: ['serve'] });
    expect(seen[0]!.env).toMatchObject({ OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_CONTEXT_LENGTH: '16384' });
    expect(lp.endpoints()[0]).toMatchObject({ healthPath: '/api/tags', baseUrl: `http://127.0.0.1:${port}` });
    expect((await lp.stop(v.profile.id)).state).toBe('stopped');
  }, 30_000);

  it('a server that never answers fails at its limit with its log, and the server it started is ended; one that exits fails at once', async () => {
    const s = sandbox(), port = await freePort();
    let mode = 'silent';
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => mode), pollMs: 200, graceMs: 500 });
    const v = await lp.create(llamaInput(s, port, { startTimeoutSec: 5 }));
    await lp.start(v.profile.id); await lp.settled(v.profile.id);
    const failed = lp.get(v.profile.id);
    expect(failed.state).toBe('failed');
    expect(failed.detail).toMatch(/did not answer \/health on 127\.0\.0\.1:\d+ within 5 seconds, so Lattice Aspect stopped the server it started/);
    expect(failed.lines?.join('\n')).toMatch(/standin: listening/);
    expect(exited(children[0]!)).toBe(true);
    expect(lp.endpoints()).toEqual([]);
    mode = 'crash';
    await lp.start(v.profile.id); await lp.settled(v.profile.id);
    const crashed = lp.get(v.profile.id);
    expect(crashed.state).toBe('failed');
    expect(crashed.detail).toMatch(/ended with exit code 3 before it answered \/health/);
    expect(crashed.lines?.join('\n')).toMatch(/could not load the model/);
    const logs = fs.readdirSync(path.join(s.data, 'local-profiles')).filter(f => f.endsWith('.log'));
    expect(logs).toHaveLength(2);
  }, 30_000);

  it('refuses a stranger on the same port: no start, no stop, and the stranger keeps running; Health links it', async () => {
    const s = sandbox(), port = await freePort();
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok'), pollMs: 100, graceMs: 500 });
    const v = await lp.create(llamaInput(s, port));
    const other = await stranger(port);
    await expect(lp.start(v.profile.id)).rejects.toThrow(/already listening on 127\.0\.0\.1:\d+.*never stopped or replaced/);
    await expect(lp.stop(v.profile.id)).rejects.toThrow(/stops nothing/);
    expect(children).toHaveLength(1);
    const linked = await lp.health(v.profile.id);
    expect(linked).toMatchObject({ state: 'linked', endpointId: `profile-${v.profile.id}`, health: { answering: true, ours: false } });
    expect(lp.endpoints()).toHaveLength(1);
    await expect(lp.stop(v.profile.id)).rejects.toThrow(/never stopped/);
    expect(exited(other)).toBe(false);
    other.kill();
    await new Promise(r => other.once('exit', r));
    expect((await lp.health(v.profile.id)).state).toBe('stopped');
    expect(lp.endpoints()).toEqual([]);
  }, 30_000);

  it('nothing starts while the app is paused, and a linked-only profile never starts', async () => {
    const s = sandbox(), port = await freePort();
    let held: string | undefined = 'Lattice Aspect is paused (holding new work) since 10:00, by You: nothing new starts until the pause is released.';
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok'), pause: { holding: () => held }, pollMs: 100, graceMs: 500 });
    const v = await lp.create(llamaInput(s, port));
    await expect(lp.start(v.profile.id)).rejects.toMatchObject({ code: 'PAUSED', message: expect.stringMatching(/paused .* was not started/) });
    expect(children).toHaveLength(0);
    const linked = await lp.create({ name: 'LM Studio', backend: 'lm-studio', model: '', port: 1234 });
    held = undefined;
    await expect(lp.start(linked.profile.id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(lp.stop(linked.profile.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(children).toHaveLength(0);
  });

  it('at quit, stops the servers it started, and leaves one whose profile says so', async () => {
    const s = sandbox(), a = await freePort(), b = await freePort();
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok'), pollMs: 100, graceMs: 500 });
    const one = await lp.create(llamaInput(s, a, { name: 'Stops at quit' }));
    const two = await lp.create(llamaInput(s, b, { name: 'Left running', leaveRunning: true }));
    await lp.start(one.profile.id); await lp.start(two.profile.id);
    await Promise.all([lp.settled(one.profile.id), lp.settled(two.profile.id)]);
    expect([lp.get(one.profile.id).state, lp.get(two.profile.id).state]).toEqual(['running', 'running']);
    // ended at the end by the handle this test's spawn holds, never by its number (open fault 2, 2026-11-23)
    const leftPid = lp.get(two.profile.id).pid!, left = children.find((c) => c.pid === leftPid);
    try {
      expect(await lp.shutdown()).toEqual({ ended: ['Stops at quit'], left: ['Left running'], unconfirmed: [] });
      expect(exited(children[0]!)).toBe(true);
      expect(await portInUse(a)).toBe(false);
      expect(exited(children[1]!)).toBe(false);
      expect(await portInUse(b)).toBe(true);
      await expect(lp.start(one.profile.id)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    } finally { if (left && !exited(left)) left.kill(); }
  }, 30_000);
});

describe('Launch profiles: endpoints and routes', () => {
  it('withLiveEndpoints leaves the configured list exactly as it was when nothing is live, and never shadows a configured id', () => {
    const configured: LocalEndpointConfig[] = [{ id: 'strata', label: 'Strata', baseUrl: 'http://127.0.0.1:8081', healthPath: '/v1/models', startTimeoutSec: 300 }];
    const live: LocalEndpointConfig[] = [{ id: 'profile-abcd1234', label: 'Mine', baseUrl: 'http://127.0.0.1:9100', healthPath: '/health', startTimeoutSec: 60 }, { id: 'strata', label: 'Imposter', baseUrl: 'http://127.0.0.1:9200', healthPath: '/health', startTimeoutSec: 60 }];
    expect(withLiveEndpoints(configured, 'http://127.0.0.1:8081', [])).toBe(configured);
    expect(withLiveEndpoints(undefined, 'http://127.0.0.1:8081', [])).toBeUndefined();
    expect(withLiveEndpoints(configured, 'http://127.0.0.1:8081', live)).toEqual([configured[0], live[0]]);
    expect(withLiveEndpoints(undefined, 'http://127.0.0.1:8081', live)!.map(e => e.id)).toEqual(['strata', 'profile-abcd1234']);
  });

  it('the routes need the page key, the approval token and the Origin; a started server shows in /api/local/endpoints and goes when stopped', async () => {
    const s = sandbox(), port = await freePort();
    const h = testApp();
    h.ctx.localProfiles = new LaunchProfiles({ dataDir: h.config.dataDir, spawn: standinSpawn(() => 'ok'), pause: h.ctx.pause, pollMs: 100, graceMs: 500 });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    expect((await call(h.app, 'GET', '/api/local/profiles')).json).toMatchObject({ profiles: [], backends: expect.arrayContaining([{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }, expect.objectContaining({ kind: 'vllm', startable: false })]) });
    const input = llamaInput(s, port);
    expect((await call(h.app, 'POST', '/api/local/profiles', input, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/profiles', input, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/profiles', input, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/profiles', { ...input, extraArgs: ['a|b'] }, headers)).status).toBe(400);
    const created = await call(h.app, 'POST', '/api/local/profiles', input, headers);
    expect(created.status).toBe(200);
    const id = created.json.profile.id as string;
    for (const action of ['start', 'stop', 'health', 'delete']) {
      expect((await call(h.app, 'POST', `/api/local/profiles/${id}/${action}`, {}, { ...headers, ...NO_PAGE_KEY })).status, action).toBe(403);
      expect((await call(h.app, 'POST', `/api/local/profiles/${id}/${action}`, {}, { origin: 'http://127.0.0.1:4871' })).status, action).toBe(403);
    }
    expect(children).toHaveLength(0);
    expect((await call(h.app, 'POST', '/api/local/profiles/zzzz/start', {}, headers)).status).toBe(404);
    // paused: refused, nothing started
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', `/api/local/profiles/${id}/start`, {}, headers)).json).toMatchObject({ code: 'PAUSED' });
    expect(children).toHaveLength(0);
    await h.ctx.pause.setLevel('off', 'test');
    expect((await call(h.app, 'POST', `/api/local/profiles/${id}/start`, {}, headers)).json).toMatchObject({ state: 'starting' });
    await h.ctx.localProfiles.settled(id);
    const listed = await call(h.app, 'GET', '/api/local/endpoints');
    // 2026-11-23: a running server of ours offers the profile's own Stop there; stopped, it stays listed as not running
    // with the profile's own Start, so an agent bound to it says its model is not running
    expect(listed.json.endpoints.find((e: { id: string }) => e.id === `profile-${id}`)).toMatchObject({ label: 'Qwen on llama.cpp', state: 'running', canStart: false, canStop: true });
    expect((await call(h.app, 'POST', `/api/local/profiles/${id}/stop`, {}, headers)).json).toMatchObject({ state: 'stopped' });
    expect((await call(h.app, 'GET', '/api/local/endpoints')).json.endpoints.find((e: { id: string }) => e.id === `profile-${id}`)).toMatchObject({ state: 'not-running', canStart: true, canStop: false, detail: 'Qwen on llama.cpp is not running.' });
    expect(usableEndpoints(h.ctx).some((e) => e.id === `profile-${id}`)).toBe(false);
    expect((await call(h.app, 'POST', `/api/local/profiles/${id}/delete`, {}, headers)).json).toEqual({ removed: id });
  }, 30_000);
});

// ------------------------------------------------------------------------------------------------ cockpit plan C2

/** A help read with no process: the reader is handed the captured help of build 12395 (or another text) as its output. */
const helpRun = (stdout: () => string, runs: string[][] = []): RunCommand => async (_file, args) => { runs.push(args); return { ok: true, code: 0, stdout: stdout(), stderr: '', timedOut: false }; };
const OLD_HELP = '-m,    --model FNAME                    model path to load\n-c,    --ctx-size N                     size of the prompt context\n-fa,   --flash-attn                     enable Flash Attention (default: disabled)\n--no-mmap                               do not memory-map model\n';

describe('Launch profiles: server settings in depth (cockpit plan C2)', () => {
  it('sends each setting in its fixed place, after the 4.4 arguments and before the extra ones', () => {
    const full = buildCommand({
      backend: 'llama-cpp', name: 'Qwen 3.8 27B · Draft', executable: 'C:\\l\\llama-server.exe', model: 'F:\\m\\q.gguf', port: 9100, contextTokens: 32768, gpuLayers: 99, devices: 'Vulkan1',
      projector: 'F:\\m\\mmproj.gguf', kvCacheType: 'q8_0', flashAttention: 'on', noMmap: true, speculative: { method: 'draft-simple', draftModel: 'F:\\m\\draft.gguf', draftTokens: 8 }, batch: 2048, ubatch: 512, concurrentRequests: 2, extraArgs: ['--jinja'],
    });
    expect(full.args).toEqual(['-m', 'F:\\m\\q.gguf', '--host', '127.0.0.1', '--port', '9100', '-c', '32768', '-ngl', '99', '--device', 'Vulkan1',
      '--alias', 'qwen-3.8-27b-draft', '--mmproj', 'F:\\m\\mmproj.gguf', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0', '--flash-attn', 'on', '--load-mode', 'none',
      '--spec-type', 'draft-simple', '--spec-draft-model', 'F:\\m\\draft.gguf', '--spec-draft-n-max', '8', '-b', '2048', '-ub', '512', '-np', '2', '--jinja']);
    // MTP needs no draft file; none sends nothing; the profile's own alias wins
    expect(buildCommand({ backend: 'llama-cpp', name: 'x', alias: 'Qwen-MTP', executable: 'C:\\l\\llama-server.exe', model: 'F:\\m\\q.gguf', port: 9100, contextTokens: 8192, speculative: { method: 'draft-mtp', draftTokens: 3 }, extraArgs: [] }).args.slice(8)).toEqual(['--alias', 'Qwen-MTP', '--spec-type', 'draft-mtp', '--spec-draft-n-max', '3']);
    expect(buildCommand({ backend: 'llama-cpp', name: 'x', executable: 'C:\\l\\llama-server.exe', model: 'F:\\m\\q.gguf', port: 9100, contextTokens: 8192, speculative: { method: 'none' }, extraArgs: [] }).args.slice(8)).toEqual(['--alias', 'x']);
    // Ollama is unchanged by every one of them, and still builds with no window
    expect(buildCommand({ backend: 'ollama', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11500, extraArgs: [], kvCacheType: 'q8_0', batch: 4 }).args).toEqual(['serve']);
  });

  it('the alias is made from the name: lower case, safe letters, at most 64, never empty', () => {
    expect(aliasFor({ name: 'Qwen 27B · DFlash' })).toBe('qwen-27b-dflash');
    expect(aliasFor({ name: '  ..Über Model!!  ' })).toBe('ber-model');
    expect(aliasFor({ name: '···' })).toBe('local-model');
    expect(aliasFor({})).toBe('local-model');
    expect(aliasFor({ name: 'a'.repeat(80) })).toHaveLength(64);
    expect(aliasFor({ name: `${'a'.repeat(63)} b` })).toBe('a'.repeat(63));
    expect(aliasFor({ name: 'ignored', alias: 'mine' })).toBe('mine');
  });

  it('a profile stored before C2 loads exactly as it was, and its command differs only by the alias', () => {
    const s = sandbox();
    const old = { id: 'a1b2c3d4', name: 'Qwen on llama.cpp', backend: 'llama-cpp', executable: s.llama, model: s.model, port: 9300, contextTokens: 8192, gpuLayers: 99, devices: 'Vulkan0', extraArgs: ['--jinja'], leaveRunning: false, startTimeoutSec: 10 };
    fs.mkdirSync(path.join(s.data, 'local-profiles'), { recursive: true });
    fs.writeFileSync(path.join(s.data, 'local-profiles', 'profiles.json'), JSON.stringify({ version: 1, profiles: [old] }));
    const v = new LaunchProfiles({ dataDir: s.data }).get('a1b2c3d4');
    expect(v.profile).toEqual(old);
    const args = v.command!.args, at = args.indexOf('--alias');
    expect(args.slice(at, at + 2)).toEqual(['--alias', 'qwen-on-llama.cpp']);
    // the 4.4 command, byte for byte, once the alias pair is taken out
    expect([...args.slice(0, at), ...args.slice(at + 2)]).toEqual(['-m', s.model, '--host', '127.0.0.1', '--port', '9300', '-c', '8192', '-ngl', '99', '--device', 'Vulkan0', '--jinja']);
  });

  it('refuses every spelling of a flag a setting owns, every download flag and every remote one in the extra arguments', () => {
    const owned = ['-a', '--alias', '-mm', '--mmproj', '--spec-type', '--spec-draft-model', '-md', '--model-draft', '--spec-draft-n-max', '-ctk', '--cache-type-k', '-ctv', '--cache-type-v', '-fa', '--flash-attn', '-lm', '--load-mode', '-b', '--batch-size', '-ub', '--ubatch-size', '-np', '--parallel'];
    for (const a of [...owned, '--parallel=4']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/profile's own fields/);
    for (const a of ['--spec-draft-hf', '-hfd', '-hfrd', '--hf-repo-draft', '--mmproj-url', '-mmu', '-dr', '--docker-repo', '-hff', '--embd-gemma-default', '--fim-qwen-1.5b-default', '--fim-qwen-7b-spec', '--gpt-oss-120b-default', '--vision-gemma-4b-default']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/download/);
    for (const a of ['--rpc', '--connect', '--connect-code', '--tools-runtime']) expect(argProblem(a, 'llama-cpp'), a).toMatch(/another machine or open the server beyond 127\.0\.0\.1/);
    // every spelling refused here is in build 12395's help: none is invented
    const flags = parseHelp(HELP).flags;
    for (const a of [...owned, '--spec-draft-hf', '-hfd', '-hfrd', '--hf-repo-draft', '-mmu', '--mmproj-url', '--rpc', '--connect', '--tools-runtime']) expect(flags, a).toContain(a);
  });

  it('checks the settings\' shapes, and refuses them on another backend', () => {
    const base = { name: 'x', backend: 'llama-cpp', executable: 'C:\\l\\llama-server.exe', model: 'C:\\m.gguf', port: 9100 };
    expect(shapeProblems({ ...base, alias: 'qwen-mtp', projector: 'F:\\m\\mmproj.gguf', speculative: { method: 'draft-mtp', draftTokens: 3 }, kvCacheType: 'q8_0', flashAttention: 'auto', noMmap: true, batch: 2048, ubatch: 512, concurrentRequests: 64 })).toEqual([]);
    expect(shapeProblems({ ...base, alias: 'has space' })).toEqual([expect.stringMatching(/^"alias" must be 1 to 64/)]);
    expect(shapeProblems({ ...base, projector: 'F:\\m\\mmproj.bin' })).toEqual(['"projector" must be the full path of a vision projector file (.gguf).']);
    expect(shapeProblems({ ...base, speculative: { method: 'none', draftModel: 'F:\\d.gguf' } })).toEqual(['A draft model or a number of draft tokens needs a speculative decoding method other than none.']);
    expect(shapeProblems({ ...base, speculative: { method: 'Draft MTP!' } })[0]).toMatch(/"speculative.method"/);
    expect(shapeProblems({ ...base, speculative: { method: 'draft-simple', draftTokens: 65 } })).toEqual(['"speculative.draftTokens" must be a whole number from 1 to 64.']);
    expect(shapeProblems({ ...base, kvCacheType: 'f8_e4m3' })[0]).toMatch(/^"kvCacheType" must be one of f32, f16/);
    expect(shapeProblems({ ...base, flashAttention: 'yes' })).toEqual(['"flashAttention" must be on, off or auto.']);
    expect(shapeProblems({ ...base, batch: 256, ubatch: 512 })).toEqual(['The micro-batch ("ubatch") cannot be larger than the batch ("batch").']);
    expect(shapeProblems({ ...base, concurrentRequests: 65 })).toEqual(['"concurrentRequests" must be a whole number from 1 to 64.']);
    expect(shapeProblems({ ...base, noMmap: 'yes' })).toEqual(['"noMmap" must be true or false.']);
    expect(shapeProblems({ name: 'o', backend: 'ollama', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11500, kvCacheType: 'q8_0', batch: 4 })).toEqual(['Ollama does not take "kvCacheType", "batch" from a profile; only a llama.cpp profile has these settings.']);
  });

  it('capabilityProblems: nothing for build 12395 with every setting set; a plain sentence for each a build does not list', () => {
    const p = { backend: 'llama-cpp' as const, projector: 'F:\\m\\mmproj.gguf', speculative: { method: 'draft-dflash2', draftModel: 'F:\\d.gguf', draftTokens: 8 }, kvCacheType: 'q8_0', flashAttention: 'on' as const, noMmap: true, batch: 2048, ubatch: 512, concurrentRequests: 1 };
    expect(capabilityProblems(p, parseHelp(HELP))).toEqual([]);
    expect(capabilityProblems(p, parseHelp(OLD_HELP))).toEqual([
      'This build of llama.cpp has no --alias, so the model\'s name on the server cannot be set.',
      'This build of llama.cpp has no --mmproj, so a vision projector cannot be set.',
      'This build of llama.cpp has no --spec-type, so speculative decoding cannot be set.',
      'This build of llama.cpp has no --spec-draft-model, so a draft model cannot be set.',
      'This build of llama.cpp has no --spec-draft-n-max, so the number of draft tokens cannot be set.',
      'This build of llama.cpp has no --cache-type-k, so the KV cache type cannot be set.',
      'This build of llama.cpp lists --flash-attn without on, off or auto, so flash attention cannot be set from here.',
      'This build of llama.cpp has no --load-mode, so loading without memory mapping cannot be set. It lists --no-mmap, which can go in the extra arguments.',
      'This build of llama.cpp has no -b, so the batch size cannot be set.',
      'This build of llama.cpp has no -ub, so the micro-batch size cannot be set.',
      'This build of llama.cpp has no -np, so concurrent requests cannot be set.',
    ]);
    const caps = { ...parseHelp(HELP), kvTypes: ['f16', 'q8_0'] };
    expect(capabilityProblems({ backend: 'llama-cpp', speculative: { method: 'draft-future' }, kvCacheType: 'q4_0' }, caps)).toEqual([
      expect.stringMatching(/^This build of llama\.cpp does not list draft-future among its --spec-type values \(none, draft-simple, .*\), so that speculative decoding method cannot be set\.$/),
      'This build of llama.cpp does not list q4_0 among its --cache-type-k values (f16, q8_0), so that KV cache type cannot be set.',
    ]);
    // a value list the help did not give is not held against the profile
    expect(capabilityProblems({ backend: 'llama-cpp', speculative: { method: 'draft-future' } }, { ...parseHelp(HELP), specTypes: [] })).toEqual([]);
    expect(capabilityProblems({ backend: 'ollama', kvCacheType: 'q8_0' }, parseHelp(OLD_HELP))).toEqual([]);
  });

  it('on save, the files must exist and a kept read of the build counts; saving itself never runs the build', async () => {
    const s = sandbox(), port = await freePort(), runs: string[][] = [];
    const reader = new CapabilityReader({ run: helpRun(() => OLD_HELP, runs) });
    const lp = new LaunchProfiles({ dataDir: s.data, capabilities: reader });
    await expect(lp.create(llamaInput(s, port, { projector: path.join(s.dir, 'missing-mmproj.gguf') }))).rejects.toThrow(/The vision projector .*missing-mmproj\.gguf does not exist\./);
    await expect(lp.create(llamaInput(s, port, { speculative: { method: 'draft-simple', draftModel: path.join(s.dir, 'missing-draft.gguf') } }))).rejects.toThrow(/The draft model .*missing-draft\.gguf does not exist\./);
    // nothing kept yet: the settings are checked by shape only, and nothing ran
    const saved = await lp.create(llamaInput(s, port, { flashAttention: 'on' }));
    expect(saved.profile.flashAttention).toBe('on');
    expect(runs).toEqual([]);
    // once a read of this build is kept, a setting it does not list is refused on save
    await reader.readCapabilities(s.llama);
    expect(runs).toHaveLength(1);
    await expect(lp.update(saved.profile.id, llamaInput(s, port, { flashAttention: 'on' }))).rejects.toThrow(/lists --flash-attn without on, off or auto/);
    expect(runs).toHaveLength(1);
  });

  it('Start reads the build first: a setting it does not list refuses the start, and nothing is spawned', async () => {
    const s = sandbox(), port = await freePort(), seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [], runs: string[][] = [];
    let help = HELP;
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok', seen), pollMs: 100, graceMs: 500, capabilities: new CapabilityReader({ run: helpRun(() => help, runs) }) });
    const v = await lp.create(llamaInput(s, port, { speculative: { method: 'draft-mtp' } }));
    help = OLD_HELP;
    await expect(lp.start(v.profile.id)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/has no --spec-type, so speculative decoding cannot be set\..* Qwen on llama\.cpp was not started\.$/) });
    expect(runs).toEqual([['--help']]);
    expect(seen).toHaveLength(0);
  });

  it('Start reads /props once it answers: the served window and image input; a short window is said as the rail says it', async () => {
    const s = sandbox(), port = await freePort(), runs: string[][] = [];
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'props-201520'), pollMs: 100, graceMs: 500, capabilities: new CapabilityReader({ run: helpRun(() => HELP, runs) }) });
    const v = await lp.create(llamaInput(s, port, { name: 'Qwen 27B', contextTokens: 262144, speculative: { method: 'draft-mtp' } }));
    await lp.start(v.profile.id); await lp.settled(v.profile.id);
    const running = lp.get(v.profile.id);
    expect(running).toMatchObject({ state: 'running', servedWindow: 201520, vision: true, detail: 'Qwen 27B is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.' });
    expect(running.lines?.join('\n')).toMatch(/the build's help lists every setting this profile uses/);
    expect(running.lines?.join('\n')).toMatch(/\/props: serving a 201520 tokens window, image input on\./);
    expect(runs).toEqual([['--help']]);
    const [endpoint] = lp.endpoints();
    expect(endpoint).toMatchObject({ contextTokens: 262144 });
    const servers = new LocalServers({ dataDir: s.data, endpoints: () => lp.endpoints(), profileObservation: e => lp.endpointObservation(e) });
    expect(servers.observedContext(endpoint!, aliasFor(v.profile))).toBe(201520);
    expect(servers.observedContext(endpoint!, 'another-model')).toBeUndefined();
    expect(servers.observedContext({ ...endpoint!, baseUrl: 'http://127.0.0.1:1' }, aliasFor(v.profile))).toBeUndefined();
    expect((await lp.stop(v.profile.id)).servedWindow).toBeUndefined();
    expect(servers.observedContext(endpoint!, aliasFor(v.profile))).toBeUndefined();
  }, 30_000);

  it('a /props that fails or says nothing leaves the window unknown and never fails the start; a failed capabilities read is logged, not blocking', async () => {
    const s = sandbox(), a = await freePort(), b = await freePort();
    let mode = 'props-broken';
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => mode), pollMs: 100, graceMs: 500, capabilities: new CapabilityReader({ run: async () => ({ ok: false, code: null, stdout: '', stderr: 'CLI timed out.', timedOut: true }), helpMs: 1000 }) });
    const one = await lp.create(llamaInput(s, a, { name: 'Broken props', contextTokens: 32768 }));
    await lp.start(one.profile.id); await lp.settled(one.profile.id);
    const broken = lp.get(one.profile.id);
    expect(broken.state).toBe('running');
    expect(broken.servedWindow).toBeUndefined();
    expect(broken.detail).toMatch(/^Answered \/health after \d+ s\.$/);
    expect(broken.lines?.join('\n')).toMatch(/the build's capabilities could not be read \(llama-server --help did not finish within 1 second and was ended\.\)/);
    expect(broken.lines?.join('\n')).toMatch(/\/props did not say the served window; it is left unknown\./);
    mode = 'ok';
    const two = await lp.create(llamaInput(s, b, { name: 'No props' }));
    await lp.start(two.profile.id); await lp.settled(two.profile.id);
    expect(lp.get(two.profile.id)).toMatchObject({ state: 'running' });
    expect(lp.get(two.profile.id).servedWindow).toBeUndefined();
    await lp.stop(one.profile.id); await lp.stop(two.profile.id);
  }, 30_000);

  it('a profile already saved on disk without a window still loads, shows commandProblem, refuses Start, and works once edited', async () => {
    const s = sandbox(), port = await freePort(), seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const legacy = { id: 'a0012345', name: 'Legacy Llama', backend: 'llama-cpp', executable: s.llama, model: s.model, port, gpuLayers: 99, extraArgs: [], leaveRunning: false, startTimeoutSec: 10 };
    fs.mkdirSync(path.join(s.data, 'local-profiles'), { recursive: true });
    fs.writeFileSync(path.join(s.data, 'local-profiles', 'profiles.json'), JSON.stringify({ version: 1, profiles: [legacy] }));
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok', seen), pollMs: 100, graceMs: 500 });
    const rep = lp.report();
    expect(rep.problems).toBeUndefined();
    expect(rep.profiles).toHaveLength(1);
    const v = lp.get('a0012345');
    expect(v.profile).toEqual(legacy);
    expect(v.command).toBeUndefined();
    expect(v.commandProblem).toBe(WINDOW_REQUIRED);
    await expect(lp.start('a0012345')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: WINDOW_REQUIRED });
    expect(seen).toHaveLength(0);
    await expect(lp.update('a0012345', { ...legacy, name: 'Still missing window' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: WINDOW_REQUIRED });
    const fixed = await lp.update('a0012345', { ...legacy, contextTokens: 16384 });
    expect(fixed.commandProblem).toBeUndefined();
    expect(fixed.command?.args).toContain('-c');
    expect(fixed.command?.args).toContain('16384');
    await lp.start('a0012345'); await lp.settled('a0012345');
    expect(lp.get('a0012345').state).toBe('running');
    expect(seen).toHaveLength(1);
    await lp.stop('a0012345');
  }, 30_000);

  it('Ollama profiles without a window still save and start with Ollama\'s own default (no OLLAMA_CONTEXT_LENGTH)', async () => {
    const s = sandbox(), port = await freePort(), seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const lp = new LaunchProfiles({ dataDir: s.data, spawn: standinSpawn(() => 'ok', seen), pollMs: 100, graceMs: 500 });
    const v = await lp.create({ name: 'Ollama Default Window', backend: 'ollama', executable: s.ollama, model: 'qwen3:8b', port, startTimeoutSec: 10 });
    expect(v.commandProblem).toBeUndefined();
    expect(v.command?.env).toEqual({ OLLAMA_HOST: `127.0.0.1:${port}` });
    await lp.start(v.profile.id); await lp.settled(v.profile.id);
    expect(lp.get(v.profile.id).state).toBe('running');
    expect(seen[0]!.env.OLLAMA_HOST).toBe(`127.0.0.1:${port}`);
    expect(seen[0]!.env.OLLAMA_CONTEXT_LENGTH).toBeUndefined();
    await lp.stop(v.profile.id);
  }, 30_000);
});

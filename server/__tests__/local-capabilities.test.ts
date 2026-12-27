import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { CapabilityReader, parseDevices, parseHelp } from '../local/capabilities.js';
import { LaunchProfiles } from '../local/profiles.js';
import { runOffThread, type RunCommand } from '../local/hardware.js';

/** What an installed llama.cpp build can do (cockpit plan C2, 2026-11-21). The parser is checked against the real help and
 * device list of build 12395 (captured on the owner's PC; fixtures/llama-server-*-b12395.txt). No real llama-server is
 * run: the program a reader is given is an empty llama-server.exe in a temporary folder, and what runs in its place is a
 * stand-in Node script (fixtures/fake-llama-help.cjs) on the same worker-thread runner the service uses. Each stand-in
 * ends itself within 8 s, writes its PID, and is ended by that PID after each test if it is still there. */

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const HELP = fs.readFileSync(path.join(FIX, 'llama-server-help-b12395.txt'), 'utf8');
const DEVICES = fs.readFileSync(path.join(FIX, 'llama-server-devices-b12395.txt'), 'utf8');
const STANDIN = path.join(FIX, 'fake-llama-help.cjs');
const dirs: string[] = [];
const pidFiles: string[] = [];

afterEach(() => {
  for (const f of pidFiles.splice(0)) {
    let pid = 0;
    try { pid = Number(fs.readFileSync(f, 'utf8')); } catch { continue; }
    try { if (pid > 0) { process.kill(pid, 0); process.kill(pid); } } catch { /* already gone */ }
  }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lc-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const llama = path.join(bin, 'llama-server.exe');
  fs.writeFileSync(llama, 'stand-in');
  return { dir, llama };
}

/** Runs the stand-in in place of the program named, through the service's own off-thread runner, and records each run. */
function standin(dir: string, mode: () => string, runs: string[][] = []): RunCommand {
  return (_file, args, ms) => {
    runs.push(args);
    const pidFile = path.join(dir, `pid-${runs.length}`);
    pidFiles.push(pidFile);
    return runOffThread(process.execPath, [STANDIN, mode(), pidFile, ...args], ms);
  };
}

describe('Capabilities: the help parser', () => {
  it('reads build 12395\'s flags, speculative methods, KV types, load modes and flash attention', () => {
    const c = parseHelp(HELP, '2026-11-21T00:00:00.000Z');
    expect(c.specTypes).toEqual(['none', 'draft-simple', 'draft-eagle3', 'draft-mtp', 'draft-dflash', 'draft-dspark', 'draft-dflash2', 'draft-lilicorr', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache']);
    expect(c.kvTypes).toEqual(['f32', 'f16', 'bf16', 'f8_e4m3', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1']);
    expect(c.loadModes).toEqual(['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio']);
    expect(c.flashAttention).toBe(true);
    for (const f of ['--mmproj', '-mm', '--alias', '-a', '--flash-attn', '-fa', '--parallel', '-np', '-b', '--batch-size', '-ub', '--ubatch-size', '--spec-type', '--spec-draft-model', '-md', '--model-draft', '--spec-draft-n-max', '-ctk', '--cache-type-k', '-ctv', '--cache-type-v', '--load-mode', '-lm', '--list-devices', '--spec-draft-hf', '-hfrd', '-mmu', '--rpc', '--connect', '--no-webui', '--fim-qwen-1.5b-default', '-ncffn']) expect(c.flags, f).toContain(f);
    // a flag that build does not have, and words from descriptions, are not flags
    for (const f of ['--no-mmap', '--mlock', '-----', 'auto', '-1']) expect(c.flags, f).not.toContain(f);
    expect(c.at).toBe('2026-11-21T00:00:00.000Z');
  });

  it('never crashes on a help shaped differently: it finds fewer things', () => {
    expect(parseHelp('')).toMatchObject({ flags: [], specTypes: [], kvTypes: [], loadModes: [], flashAttention: false });
    expect(parseHelp('garbage\n\twith tabs\n----- header -----\n- a dash item: nothing\n\u0000')).toMatchObject({ flags: [], specTypes: [], flashAttention: false });
    expect(parseHelp(undefined as unknown as string).flags).toEqual([]);
    // an older build had --flash-attn as a switch with no value: listed, but not the form the profile writes
    const old = parseHelp('-fa,   --flash-attn                     enable Flash Attention (default: disabled)\n--no-mmap                               do not memory-map model\n');
    expect(old).toMatchObject({ flags: ['-fa', '--flash-attn', '--no-mmap'], flashAttention: false, loadModes: [] });
    // values in a description of another shape are simply not found
    expect(parseHelp('--spec-type TYPE                        one of several types\n-ctk,  --cache-type-k TYPE              KV cache data type for K\n').kvTypes).toEqual([]);
  });

  it('reads the device list, and nothing from lines of another shape', () => {
    expect(parseDevices(DEVICES)).toEqual([
      { id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16045, freeMiB: 15277 },
      { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 31707 },
      { id: 'Vulkan2', name: 'AMD Radeon(TM) Graphics', totalMiB: 48690, freeMiB: 46256 },
    ]);
    expect(parseDevices('Available devices:\n  (none)\n')).toEqual([]);
    expect(parseDevices('  ROCm0: AMD Radeon AI PRO R9700 (32479 MiB, 32470 MiB free)')).toEqual([{ id: 'ROCm0', name: 'AMD Radeon AI PRO R9700', totalMiB: 32479, freeMiB: 32470 }]);
  });
});

describe('Capabilities: running the build', () => {
  it('runs --help once, keeps it by size and modified time, and reads it again when the build changes', async () => {
    const s = sandbox(), runs: string[][] = [];
    const reader = new CapabilityReader({ run: standin(s.dir, () => 'real', runs) });
    expect(reader.cached(s.llama)).toBeUndefined();
    const one = await reader.readCapabilities(s.llama);
    expect(one.capabilities?.specTypes).toContain('draft-mtp');
    expect(runs).toEqual([['--help']]);
    expect(reader.cached(s.llama)).toEqual(one.capabilities);
    expect(await reader.readCapabilities(s.llama)).toEqual(one);
    expect(runs).toHaveLength(1);
    // an updated build: another size and time
    fs.writeFileSync(s.llama, 'stand-in, updated');
    fs.utimesSync(s.llama, new Date(), new Date(Date.now() + 60_000));
    expect(reader.cached(s.llama)).toBeUndefined();
    await reader.readCapabilities(s.llama);
    expect(runs).toHaveLength(2);
  }, 30_000);

  it('a help that never ends is ended at its limit and said plainly; one too long is read to 1 MiB; a failed or empty read is not kept', async () => {
    const s = sandbox();
    let mode = 'hang';
    const runs: string[][] = [];
    const reader = new CapabilityReader({ run: standin(s.dir, () => mode, runs), helpMs: 1500 });
    const started = Date.now();
    const hung = await reader.readCapabilities(s.llama);
    expect(hung).toEqual({ executable: s.llama, problem: 'llama-server --help did not finish within 2 seconds and was ended.' });
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(reader.cached(s.llama)).toBeUndefined();
    mode = 'garbage';
    expect((await reader.readCapabilities(s.llama)).problem).toBe('llama-server --help printed nothing that reads as a list of flags.');
    mode = 'fail';
    expect((await reader.readCapabilities(s.llama)).problem).toMatch(/^llama-server --help failed with exit code 2: error: the stand-in refuses/);
    mode = 'big';
    const big = await reader.readCapabilities(s.llama);
    expect(big.capabilities?.note).toBe('Its help was longer than 1 MiB; only the first 1 MiB was read.');
    expect(big.capabilities?.flags).toContain('--spec-type');
    expect(runs).toHaveLength(4);
  }, 30_000);

  it('lists the devices each time it is asked, one command at a time', async () => {
    const s = sandbox(), runs: string[][] = [];
    const reader = new CapabilityReader({ run: standin(s.dir, () => 'real', runs) });
    const [a, b] = await Promise.all([reader.listDevices(s.llama), reader.readCapabilities(s.llama)]);
    expect(a.devices?.map(d => d.id)).toEqual(['Vulkan0', 'Vulkan1', 'Vulkan2']);
    expect(b.capabilities?.flashAttention).toBe(true);
    await reader.listDevices(s.llama);
    expect(runs).toEqual([['--list-devices'], ['--help'], ['--list-devices']]);
  }, 30_000);

  it('runs only llama-server by name, and only one that exists; nothing while paused', async () => {
    const s = sandbox(), runs: string[][] = [];
    let held: string | undefined = undefined;
    const reader = new CapabilityReader({ run: standin(s.dir, () => 'real', runs), pause: { holding: () => held } });
    await expect(reader.readCapabilities('C:\\Windows\\System32\\cmd.exe')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/never runs another program or a shell/) });
    await expect(reader.listDevices('llama-server.exe')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/full path/) });
    await expect(reader.readCapabilities(path.join(s.dir, 'nope', 'llama-server.exe'))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/does not exist/) });
    held = 'Lattice Aspect is paused (holding new work).';
    await expect(reader.readCapabilities(s.llama)).rejects.toMatchObject({ code: 'PAUSED' });
    await expect(reader.listDevices(s.llama)).rejects.toMatchObject({ code: 'PAUSED' });
    expect(runs).toEqual([]);
  });
});

describe('Capabilities: the routes', () => {
  it('need the page key, the approval token and the Origin; are refused while paused; and answer from the build', async () => {
    const s = sandbox(), runs: string[][] = [];
    const h = testApp();
    h.ctx.localProfiles = new LaunchProfiles({ dataDir: h.config.dataDir, pause: h.ctx.pause, capabilities: new CapabilityReader({ run: standin(s.dir, () => 'real', runs), pause: h.ctx.pause }) });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    for (const route of ['capabilities', 'devices']) {
      const url = `/api/local/profiles/${route}`;
      expect((await call(h.app, 'POST', url, { executable: s.llama }, { ...headers, ...NO_PAGE_KEY })).status, route).toBe(403);
      expect((await call(h.app, 'POST', url, { executable: s.llama }, { origin: 'http://127.0.0.1:4871' })).status, route).toBe(403);
      expect((await call(h.app, 'POST', url, { executable: s.llama }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status, route).toBe(403);
      expect((await call(h.app, 'POST', url, {}, headers)).status, route).toBe(400);
      expect((await call(h.app, 'POST', url, { executable: 'C:\\Windows\\System32\\cmd.exe' }, headers)).status, route).toBe(400);
    }
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/profiles/capabilities', { executable: s.llama }, headers)).json).toMatchObject({ code: 'PAUSED' });
    expect((await call(h.app, 'POST', '/api/local/profiles/devices', { executable: s.llama }, headers)).json).toMatchObject({ code: 'PAUSED' });
    expect(runs).toEqual([]);
    await h.ctx.pause.setLevel('off', 'test');
    const caps = await call(h.app, 'POST', '/api/local/profiles/capabilities', { executable: s.llama }, headers);
    expect(caps.status).toBe(200);
    expect(caps.json).toMatchObject({ executable: s.llama, capabilities: { flashAttention: true, specTypes: expect.arrayContaining(['draft-mtp', 'draft-dflash2']) } });
    const devices = await call(h.app, 'POST', '/api/local/profiles/devices', { executable: s.llama }, headers);
    expect(devices.json.devices[1]).toEqual({ id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 31707 });
    expect(runs).toEqual([['--help'], ['--list-devices']]);
  }, 30_000);
});

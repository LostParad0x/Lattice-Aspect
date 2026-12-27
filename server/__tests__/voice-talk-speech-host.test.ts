import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { RuntimeJobs } from '../agents/managed/runtime-job.js';
import { chooseDevice, speechCppVoiceName, speechServerArgs, speechServerUrl, SpeechServerHost, type SpeechHostEvent, type SpeechHostInspect, type SpeechHostOptions, type VoiceProcessEntry } from '../voice/talk/speech/host.js';
import { DEFAULT_VOICE_TALK, type SpeechCppSettings } from '../../shared/voice.js';

/**
 * The speech server host (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package C) against a stand-in speech.exe
 * (fixtures/fake-speech.mjs, run by this Node): no real speech.cpp, model or GPU, nothing past loopback. What it must show:
 * start to ready with the proof's launch and an allow-listed environment, each failure in plain words, reuse inside the
 * warm time and the stop after it (a fake clock), stop ending exactly its own process while another stand-in runs on,
 * recovery ending only a matching identity and leaving a reused pid alone, the non-loopback refusal, and nothing started
 * when the owner runs the server himself. Two tests use the service's real job broker and process helper on Windows.
 */
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-speech.mjs');
const CREATED = '133700000000000000';
const dirs: string[] = [];
const hosts: SpeechServerHost[] = [];
const strays: ChildProcess[] = [];
let realJobs: RuntimeJobs | undefined;

afterEach(async () => {
  await Promise.allSettled(hosts.splice(0).map((h) => h.shutdown()));
  // only what these tests started themselves, through the handle Node holds
  for (const c of strays.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
afterAll(() => { realJobs?.stop(); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number) { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)); });
  });
}

const health: SpeechHostOptions['health'] = async (url, signal) => {
  const r = await fetch(`${url}/health`, { signal });
  return r.ok && ((await r.json()) as { status?: string }).status === 'ok';
};

function fakeJobs(opts: { own?: 'ok' | 'none' } = {}) {
  const calls: Array<[string, string, number?]> = [];
  const jobs = {
    own: async (key: string, pid: number, executable: string) => { calls.push(['own', key, pid]); return opts.own === 'none' ? undefined : { pid, createdAt: CREATED, executable }; },
    members: async () => ({ attached: true, members: [] }),
    end: async () => 'gone' as const,
    detach: (key: string) => { calls.push(['detach', key]); },
    force: (key: string) => { calls.push(['force', key]); },
    // no job object here: the stop falls back to the handle Node holds, as it does when a broker cannot end the job
    endJob: async (key: string) => { calls.push(['endJob', key]); return { result: 'detached' as const }; },
  };
  return { jobs, calls };
}

function fakeTimer() {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const timer = (fn: () => void, ms: number) => { const t = { fn, ms, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; };
  const live = () => timers.filter((t) => !t.cancelled);
  return { timer, timers, live, fire: () => { const t = live().pop(); t!.cancelled = true; t!.fn(); } };
}

interface Setup { dir: string; log: string; settings: SpeechCppSettings; host: SpeechServerHost; events: SpeechHostEvent[]; calls: Array<[string, string, number?]>; port: number; read(): any[]; serves(): any[]; ledger(): { version: number; processes: VoiceProcessEntry[] } | undefined }

async function setup(mode = 'ok', o: { settings?: Partial<SpeechCppSettings>; host?: Partial<SpeechHostOptions>; own?: 'ok' | 'none' } = {}): Promise<Setup> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-speech-host-'));
  dirs.push(dir);
  const log = path.join(dir, 'log.jsonl');
  const model = path.join(dir, 'Drama-35B-A3B-v3-Q4_K.gguf'), voice = path.join(dir, 'breeze.voice.gguf');
  fs.writeFileSync(model, 'not a model'); fs.writeFileSync(voice, 'not a voice');
  const port = await freePort();
  const settings: SpeechCppSettings = { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: `http://127.0.0.1:${port}`, program: process.execPath, model, voiceFile: voice, device: 'R9700', ...o.settings };
  const { jobs, calls } = fakeJobs({ own: o.own });
  const events: SpeechHostEvent[] = [];
  const env = { ...process.env, OPENAI_API_KEY: 'sk-test-not-real', ELEVENLABS_API_KEY: 'test-not-real', HTTPS_PROXY: 'http://127.0.0.1:9', NODE_OPTIONS: '--inspect' };
  const host = new SpeechServerHost({ dataDir: path.join(dir, 'data'), health, jobs, env, prefixArgs: [FIXTURE, log, mode], pollMs: 50, stopMs: 3000, onEvent: (e) => events.push(e), ...o.host });
  hosts.push(host);
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const ledgerFile = path.join(dir, 'data', 'voice', 'processes.json');
  return { dir, log, settings, host, events, calls, port, read, serves: () => read().filter((e) => e.event === 'serve'), ledger: () => (fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) : undefined) };
}

const req = (s: Setup, keepWarmMinutes = 15) => ({ speechcpp: s.settings, keepWarmMinutes });

describe('the speech server host', () => {
  it('starts speech.exe serve with the proof\'s launch, owned before anything else, an allow-listed environment and its identity recorded, then stops it', async () => {
    const s = await setup();
    const lease = await s.host.acquire(req(s));
    expect(lease).toMatchObject({ url: `http://127.0.0.1:${s.port}`, voice: 'breeze', owned: true });
    const serve = s.serves()[0];
    expect(serve.argv).toEqual(['serve', s.settings.model, '--host', '127.0.0.1', '--port', String(s.port), '--device', 'Vulkan2', '--add-voice', `breeze=${s.settings.voiceFile}`]);
    // the device was chosen by name: "R9700" is the card's description, speech.exe's own list names it Vulkan2
    expect(s.read().filter((e) => e.event === 'devices')).toHaveLength(1);
    expect(serve.env).toEqual({ noUpdate: '1', noColor: '1', keys: [] });
    for (const e of s.read().filter((x) => x.env)) expect(e.env).toEqual({ noUpdate: '1', noColor: '1', keys: [] });
    expect(path.resolve(serve.cwd).toLowerCase()).toBe(path.dirname(process.execPath).toLowerCase());
    // owned by its job before it was waited on, with the pid it really has
    expect(s.calls[0]).toEqual(['own', expect.stringMatching(/^voice-speech-/), serve.pid]);
    expect(lease.identity).toEqual({ pid: serve.pid, createdAt: CREATED, executable: process.execPath });
    expect(s.ledger()).toEqual({ version: 1, processes: [{ kind: 'speech-server', pid: serve.pid, createdAt: CREATED, executable: process.execPath, url: lease.url, startedAt: expect.any(String), service: process.pid }] });
    const states = s.events.map((e) => e.state);
    expect(states.indexOf('starting')).toBeLessThan(states.indexOf('loading'));
    expect(s.events.find((e) => e.detail?.startsWith('Loaded drama-3 on Vulkan2'))).toBeTruthy();
    expect(s.host.status()).toMatchObject({ state: 'ready', owned: true, device: 'Vulkan2', users: 1 });

    await s.host.stop();
    expect(await gone(serve.pid)).toBe(true);
    expect(s.ledger()!.processes).toEqual([]);
    expect(s.calls.map((c) => c[0])).toEqual(['own', 'force', 'endJob', 'detach']);
    expect(s.host.status()).toMatchObject({ state: 'idle', owned: false });
    // twice is safe
    await s.host.stop();
    lease.release(); lease.release();
  }, 20_000);

  it('takes speech.exe\'s own device name as given, and passes no device when none is named', async () => {
    expect(chooseDevice('vulkan0', [{ name: 'Vulkan0', description: 'NVIDIA GeForce RTX 4080 SUPER', kind: 'gpu' }])).toBe('Vulkan0');
    expect(chooseDevice('', [])).toBeUndefined();
    expect(chooseDevice('auto', [])).toBeUndefined();
    expect(chooseDevice('cpu', [])).toBe('cpu');
    expect(speechServerArgs({ model: 'C:\\m.gguf', port: 8093 })).toEqual(['serve', 'C:\\m.gguf', '--host', '127.0.0.1', '--port', '8093']);
    expect(speechCppVoiceName('C:\\voices\\Warm Woman.voice.gguf')).toBe('warm-woman');
    expect(speechCppVoiceName('')).toBe('none');
    const s = await setup('ok', { settings: { device: '', voiceFile: '' } });
    const lease = await s.host.acquire(req(s));
    expect(lease.voice).toBe('none');
    expect(s.serves()[0].argv).toEqual(['serve', s.settings.model, '--host', '127.0.0.1', '--port', String(s.port)]);
    expect(s.read().filter((e) => e.event === 'devices')).toEqual([]);
  }, 20_000);

  it('F2: async defaultDevice picks the non-display card on a cold start when Settings leave device empty, and never overrides an explicit card', async () => {
    let readCount = 0;
    const auto = await setup('ok', {
      settings: { device: '', voiceFile: '' },
      host: { defaultDevice: async () => { readCount += 1; return 'AMD Radeon AI PRO R9700'; } },
    });
    const lease = await auto.host.acquire(req(auto));
    expect(readCount).toBe(1);
    expect(auto.serves()[0].argv).toContain('--device');
    expect(auto.serves()[0].argv).toContain('Vulkan2');
    expect(auto.host.status()).toMatchObject({ device: 'Vulkan2', deviceLabel: 'AMD Radeon AI PRO R9700' });
    await auto.host.stop();
    lease.release();

    // Explicit device in Settings is never overridden by defaultDevice
    let called = 0;
    const explicit = await setup('ok', {
      settings: { device: 'Vulkan0', voiceFile: '' },
      host: { defaultDevice: async () => { called += 1; return 'AMD Radeon AI PRO R9700'; } },
    });
    const lease2 = await explicit.host.acquire(req(explicit));
    expect(called).toBe(0);
    expect(explicit.serves()[0].argv).toContain('Vulkan0');
    await explicit.host.stop();
    lease2.release();

    // V2 (2026-11-27): when automatic fallback card is NOT in speech.exe's device list, disclose plainly on the call
    // and report the actual device speech.exe loaded on its default (Vulkan0 -> RTX 4080 SUPER)
    const unmatched = await setup('ok', {
      settings: { device: '', voiceFile: '' },
      host: { defaultDevice: async () => 'Intel Arc B580' },
    });
    const lease3 = await unmatched.host.acquire(req(unmatched));
    expect(unmatched.serves()[0].argv).not.toContain('--device');
    expect(unmatched.events.some((e) => /"Intel Arc B580" could not be matched/.test(e.detail ?? ''))).toBe(true);
    expect(unmatched.events.some((e) => /Loaded drama-3 on NVIDIA GeForce RTX 4080 SUPER \(Vulkan0\).*was not matched/.test(e.detail ?? ''))).toBe(true);
    expect(unmatched.host.status()).toMatchObject({ device: 'Vulkan0', deviceLabel: 'NVIDIA GeForce RTX 4080 SUPER' });
    await unmatched.host.stop();
    lease3.release();

    // V7 / A2 / A3 / A5 (2026-11-27): a .wav + .txt reference is compiled once via `speech.exe voice` into an atomically
    // cached .voice.gguf inside <dataDir>/voice/compiled-voices/ (never into the recording's own folder), keyed on wav +
    // transcript + model, with `--transcript=<text>` so a leading `-` cannot be parsed as a flag.
    const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-speech-vref-'));
    dirs.push(refDir);
    const refWav = path.join(refDir, 'heart-clear-ref.wav');
    const refTxt = path.join(refDir, 'heart-clear-ref.txt');
    fs.writeFileSync(refWav, 'RIFF fake wav');
    fs.writeFileSync(refTxt, 'Hello from Heart.');
    const withWav = await setup('ok', { settings: { voiceFile: refWav } });
    const lease4 = await withWav.host.acquire(req(withWav, 0));
    const compiledDir = path.join(withWav.dir, 'data', 'voice', 'compiled-voices');
    const compiledFiles = fs.readdirSync(compiledDir).filter((f) => f.endsWith('.voice.gguf') && !f.startsWith('.'));
    expect(compiledFiles).toHaveLength(1);
    const compiled = path.join(compiledDir, compiledFiles[0]!);
    expect(fs.existsSync(path.join(refDir, 'heart-clear.voice.gguf'))).toBe(false);
    expect(lease4.voice).toBe('heart-clear');
    expect(withWav.serves()[0].argv).toContain(`heart-clear=${compiled}`);
    const voiceRuns1 = withWav.read().filter((e: { event?: string }) => e.event === 'voice');
    expect(voiceRuns1).toHaveLength(1);
    expect(voiceRuns1[0].argv).toEqual(['voice', withWav.settings.model, refWav, expect.stringMatching(/\.tmp\.voice\.gguf$/), '--transcript=Hello from Heart.', '--device', 'cpu']);
    expect(withWav.events.some((e) => /duration untried — ending the call cancels it/.test(e.detail ?? ''))).toBe(true);
    lease4.release();
    await withWav.host.stop();
    // Second acquire reuses cached .voice.gguf without running `speech.exe voice` again
    const lease5 = await withWav.host.acquire(req(withWav, 0));
    expect(withWav.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(1);
    expect(lease5.voice).toBe('heart-clear');
    await withWav.host.stop();
    lease5.release();
  }, 20_000);

  it('A2 & A3: failed, timed-out, and cancelled voice compiles leave no bad .voice.gguf; stale cache invalidates on wav/transcript/model change; leading "-" transcript is safe', async () => {
    const refDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-speech-vcomp-'));
    dirs.push(refDir);
    const refWav = path.join(refDir, 'dash-ref.wav');
    const refTxt = path.join(refDir, 'dash-ref.txt');
    fs.writeFileSync(refWav, 'RIFF wav v1');
    fs.writeFileSync(refTxt, '- --help -v Hello starting with dash.');

    // 1. Failed compile (even after writing partial bytes to temp) leaves ZERO .voice.gguf in compiled-voices
    const failed = await setup('voice-fail', { settings: { voiceFile: refWav } });
    await expect(failed.host.acquire(req(failed, 0))).rejects.toMatchObject({ reason: 'voice_missing', message: expect.stringMatching(/failed midway through voice compile/) });
    const failDir = path.join(failed.dir, 'data', 'voice', 'compiled-voices');
    expect(fs.readdirSync(failDir)).toEqual([]);
    const failVoiceArgs = failed.read().find((e: { event?: string }) => e.event === 'voice')?.argv as string[];
    expect(failVoiceArgs).toContain('--transcript=- --help -v Hello starting with dash.');

    // 2. Timed-out compile kills speech.exe voice and leaves ZERO .voice.gguf
    const timed = await setup('voice-slow', { settings: { voiceFile: refWav }, host: { voiceCompileMs: 400 } });
    await expect(timed.host.acquire(req(timed, 0))).rejects.toMatchObject({ reason: 'timeout', message: expect.stringMatching(/timed out/) });
    const slowPid = timed.read().find((e: { event?: string }) => e.event === 'voice')?.pid as number;
    expect(await gone(slowPid)).toBe(true);
    const timedDir = path.join(timed.dir, 'data', 'voice', 'compiled-voices');
    for (let i = 0; i < 20 && fs.readdirSync(timedDir).length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.readdirSync(timedDir)).toEqual([]);

    // 3. Cancelled call aborts slow compile immediately, kills child, removes temp file, and never spawns serve
    const cancelled = await setup('voice-slow', { settings: { voiceFile: refWav }, host: { voiceCompileMs: 20_000 } });
    const ac = new AbortController();
    const pending = cancelled.host.acquire(req(cancelled, 0), ac.signal);
    for (let i = 0; i < 40 && !cancelled.read().some((e: { event?: string }) => e.event === 'voice'); i++) await new Promise((r) => setTimeout(r, 50));
    const cancelPid = cancelled.read().find((e: { event?: string }) => e.event === 'voice')?.pid as number;
    ac.abort();
    await expect(pending).rejects.toMatchObject({ reason: 'cancelled' });
    expect(await gone(cancelPid)).toBe(true);
    expect(cancelled.serves()).toEqual([]);
    const cancelDir = path.join(cancelled.dir, 'data', 'voice', 'compiled-voices');
    for (let i = 0; i < 20 && fs.readdirSync(cancelDir).length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.readdirSync(cancelDir)).toEqual([]);

    // 4. Stale cache invalidation: changing wav bytes, transcript text, or model invalidates cache; x-ref.wav vs x.wav never collide
    const cacheTest = await setup('ok', { settings: { voiceFile: refWav } });
    const l1 = await cacheTest.host.acquire(req(cacheTest, 0));
    l1.release(); await cacheTest.host.stop();
    expect(cacheTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(1);
    // Change transcript -> recompiles
    fs.writeFileSync(refTxt, 'Updated transcript text.');
    const l2 = await cacheTest.host.acquire(req(cacheTest, 0));
    l2.release(); await cacheTest.host.stop();
    expect(cacheTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(2);
    // Change wav bytes -> recompiles
    fs.writeFileSync(refWav, 'RIFF wav v2 different audio');
    const l3 = await cacheTest.host.acquire(req(cacheTest, 0));
    l3.release(); await cacheTest.host.stop();
    expect(cacheTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(3);
    // Same voice stem in another file (`dash.wav` vs `dash-ref.wav`) with different bytes -> distinct cache entry
    const altWav = path.join(refDir, 'dash.wav');
    const altTxt = path.join(refDir, 'dash.txt');
    fs.writeFileSync(altWav, 'RIFF another speaker entirely');
    fs.writeFileSync(altTxt, 'Updated transcript text.');
    const l4 = await cacheTest.host.acquire({ speechcpp: { ...cacheTest.settings, voiceFile: altWav }, keepWarmMinutes: 0 });
    l4.release(); await cacheTest.host.stop();
    expect(cacheTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(4);
    // Change model file -> recompiles
    fs.writeFileSync(cacheTest.settings.model, 'new model weights v2 longer');
    const l5 = await cacheTest.host.acquire({ speechcpp: { ...cacheTest.settings, voiceFile: altWav }, keepWarmMinutes: 0 });
    l5.release(); await cacheTest.host.stop();
    expect(cacheTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(5);

    // 5. B4: updating speech.exe (size/mtime) invalidates compiled-voice cache
    const progCopy = path.join(refDir, process.platform === 'win32' ? 'speech-copy.exe' : 'speech-copy');
    fs.copyFileSync(process.execPath, progCopy);
    const progTest = await setup('ok', { settings: { program: progCopy, voiceFile: altWav } });
    const lp1 = await progTest.host.acquire(req(progTest, 0));
    lp1.release(); await progTest.host.stop();
    expect(progTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(1);
    const laterTime = new Date(Date.now() + 5_000);
    fs.utimesSync(progCopy, laterTime, laterTime);
    const lp2 = await progTest.host.acquire(req(progTest, 0));
    lp2.release(); await progTest.host.stop();
    expect(progTest.read().filter((e: { event?: string }) => e.event === 'voice')).toHaveLength(2);

    // 6. B3: reference recording > 10 MB is refused before reading/compiling
    const bigWav = path.join(refDir, 'huge-ref.wav');
    const bigTxt = path.join(refDir, 'huge-ref.txt');
    const fd = fs.openSync(bigWav, 'w');
    fs.ftruncateSync(fd, 10 * 1024 * 1024 + 1024);
    fs.closeSync(fd);
    fs.writeFileSync(bigTxt, 'Too big.');
    expect(cacheTest.host.check({ ...cacheTest.settings, voiceFile: bigWav })).toMatch(/larger than 10 MB/);
    await expect(cacheTest.host.acquire({ speechcpp: { ...cacheTest.settings, voiceFile: bigWav }, keepWarmMinutes: 0 })).rejects.toMatchObject({ reason: 'voice_missing', message: expect.stringMatching(/larger than 10 MB/) });

    // 7. B5 & B6: stale .tmp.voice.gguf files are swept on host start (while finished .voice.gguf stays),
    // and a legacy <name>.voice.gguf beside the recording emits the update recompile notice
    const legacyWav = path.join(refDir, 'legacy-ref.wav');
    const legacyTxt = path.join(refDir, 'legacy-ref.txt');
    const legacyCompiled = path.join(refDir, 'legacy.voice.gguf');
    fs.writeFileSync(legacyWav, 'RIFF legacy wav');
    fs.writeFileSync(legacyTxt, 'Hello from legacy.');
    fs.writeFileSync(legacyCompiled, 'old compiled beside wav');
    const sweepTest = await setup('ok', { settings: { voiceFile: legacyWav } });
    const sweepDir = path.join(sweepTest.dir, 'data', 'voice', 'compiled-voices');
    fs.mkdirSync(sweepDir, { recursive: true });
    const staleTmp = path.join(sweepDir, '.stale-1234.tmp.voice.gguf');
    const keepGood = path.join(sweepDir, 'keep-good.voice.gguf');
    fs.writeFileSync(staleTmp, 'partial from killed service');
    fs.writeFileSync(keepGood, 'finished cache');
    const lSweep = await sweepTest.host.acquire(req(sweepTest, 0));
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(keepGood)).toBe(true);
    expect(sweepTest.events.some((e) => /an earlier compiled file beside the recording is not reused after this update.*up to 180 seconds/.test(e.detail ?? ''))).toBe(true);
    lSweep.release(); await sweepTest.host.stop();
  }, 45_000);

  describe('says in plain words why it could not start, and leaves nothing running', () => {
    const cases: Array<[string, string, Partial<SpeechCppSettings>, RegExp, string]> = [
      ['the program is missing', 'ok', { program: 'C:\\nowhere\\speech.exe' }, /speech\.exe was not found at C:\\nowhere\\speech\.exe/, 'program_missing'],
      ['the model is missing', 'ok', { model: 'C:\\nowhere\\model.gguf' }, /speech model file was not found/, 'model_missing'],
      ['the model is not a GGUF path', 'ok', { model: 'drama-3' }, /full path of a \.gguf file/, 'model_missing'],
      ['the voice file is missing', 'ok', { voiceFile: 'C:\\nowhere\\x.voice.gguf' }, /voice file was not found/, 'voice_missing'],
      ['the device name is not listed', 'ok', { device: 'Vulkan9' }, /graphics card "Vulkan9" was not found\. speech\.exe lists: CPU .*Vulkan2 \(AMD Radeon AI PRO R9700\)/, 'device_not_found'],
      ['the devices cannot be listed', 'nodevices', {}, /could not list its devices \(exit code 1: speech: internal: the Vulkan loader could not be opened\)/, 'devices_unreadable'],
      ['the card runs out of memory', 'oom', {}, /did not fit in the memory of (?:AMD Radeon AI PRO R9700|Vulkan2).*choose another graphics card/, 'out_of_memory'],
      ['the model file is refused', 'model', {}, /could not load the model file; it may not be a speech\.cpp model/, 'model_missing'],
      ['speech.exe refuses the device', 'device', {}, /could not use the device Vulkan2/, 'device_not_found'],
      ['the command line is refused', 'usage', {}, /did not accept its start-up options; it may be older than speech\.cpp 0\.11/, 'refused'],
    ];
    for (const [what, mode, settings, message, reason] of cases) {
      it(what, async () => {
        const s = await setup(mode, { settings });
        await expect(s.host.acquire(req(s))).rejects.toMatchObject({ message: expect.stringMatching(message), reason });
        for (const e of s.serves()) expect(await gone(e.pid)).toBe(true);
        expect(s.ledger()?.processes ?? []).toEqual([]);
        expect(s.events.at(-1)).toMatchObject({ state: 'failed' });
        expect(s.host.status()).toMatchObject({ owned: false, users: 0 });
      }, 20_000);
    }

    it('it did not answer in time: the server is stopped', async () => {
      const s = await setup('silent', { host: { readyMs: 900 } });
      await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'timeout', message: expect.stringMatching(/did not answer within 1 seconds, so it was stopped/) });
      const pid = s.serves()[0].pid;
      expect(await gone(pid)).toBe(true);
      expect(s.ledger()!.processes).toEqual([]);
    }, 20_000);

    it('it could not be owned: the process is ended through its handle and the start refuses', async () => {
      const started: ChildProcess[] = [];
      const s = await setup('ok', { own: 'none', host: { spawn: (cmd, args, options) => { const c = spawn(cmd, args, options); started.push(c); return c; } } });
      await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'not_owned', message: expect.stringMatching(/could not be placed in a Windows job the app owns, so it was stopped/) });
      // the devices list, then the server: both ended
      expect(started).toHaveLength(2);
      for (const c of started) expect(await gone(c.pid!)).toBe(true);
      expect(s.ledger()).toBeUndefined();
    }, 20_000);

    it('something already answers at the port: nothing is started', async () => {
      const s = await setup();
      const other = spawn(process.execPath, [FIXTURE, path.join(s.dir, 'other.jsonl'), 'ok', 'serve', 'x.gguf', '--host', '127.0.0.1', '--port', String(s.port)], { stdio: 'ignore', windowsHide: true });
      strays.push(other);
      for (let i = 0; i < 50 && !(await health(s.settings.url, AbortSignal.timeout(500)).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100));
      await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'port_busy', message: expect.stringMatching(/Something already answers at http:\/\/127\.0\.0\.1:\d+, so the app did not start its own/) });
      expect(s.serves()).toEqual([]);
      expect(alive(other.pid!)).toBe(true);
    }, 20_000);
  });

  it('keeps the server warm after a call, reuses it inside that time, and stops it after (a fake clock)', async () => {
    const clock = fakeTimer();
    const s = await setup('ok', { host: { timer: clock.timer } });
    const first = await s.host.acquire(req(s, 15));
    const pid = first.identity!.pid;
    expect(clock.live()).toEqual([]);
    first.release();
    expect(clock.live().map((t) => t.ms)).toEqual([15 * 60_000]);
    expect(s.host.status()).toMatchObject({ state: 'warm', users: 0, warmUntil: expect.any(Number) });
    // a call inside the warm time: the same process, at once, and the warm timer is cancelled
    const second = await s.host.acquire(req(s, 15));
    expect(second.identity!.pid).toBe(pid);
    expect(s.serves()).toHaveLength(1);
    expect(clock.live()).toEqual([]);
    second.release();
    expect(alive(pid)).toBe(true);
    clock.fire();
    expect(await gone(pid)).toBe(true);
    for (let i = 0; i < 30 && s.ledger()!.processes.length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(s.ledger()!.processes).toEqual([]);
    expect(s.events.some((e) => /kept warm for 15 minutes after the last call and is now stopped/.test(e.detail ?? ''))).toBe(true);
    // the next call starts a new one
    const third = await s.host.acquire(req(s, 0));
    expect(third.identity!.pid).not.toBe(pid);
    // 0 minutes: stopped with the call
    third.release();
    expect(await gone(third.identity!.pid)).toBe(true);
  }, 30_000);

  it('starts again with new settings for the next call, and refuses to change them under a call in progress', async () => {
    const s = await setup();
    const a = await s.host.acquire(req(s));
    await expect(s.host.acquire({ speechcpp: { ...s.settings, device: 'Vulkan0' }, keepWarmMinutes: 15 })).rejects.toMatchObject({ reason: 'conflict' });
    a.release();
    const b = await s.host.acquire({ speechcpp: { ...s.settings, device: 'Vulkan0' }, keepWarmMinutes: 15 });
    expect(await gone(a.identity!.pid)).toBe(true);
    expect(b.identity!.pid).not.toBe(a.identity!.pid);
    expect(s.serves().at(-1).argv).toContain('Vulkan0');
  }, 20_000);

  it('a model with built-in speakers and no voice file (2026-11-18): no --add-voice; the request options never restart the server, a new model file does', async () => {
    const s = await setup('ok', { settings: { voiceFile: '' } });
    const qwen = path.join(s.dir, 'Qwen3-TTS-12Hz-1.7B-CustomVoice-Q8_0.gguf');
    fs.writeFileSync(qwen, 'not a model');
    const settings = { ...s.settings, model: qwen };
    const a = await s.host.acquire({ speechcpp: settings, keepWarmMinutes: 15 });
    expect(s.serves()[0].argv).toEqual(['serve', qwen, '--host', '127.0.0.1', '--port', String(s.port), '--device', 'Vulkan2']);
    expect(a.voice).toBe('none'); // the lease names a voice file's voice only; the call asks for the speaker itself
    // speaker, language, how to speak and the delivery settings are request options: the same server, even under a call
    const b = await s.host.acquire({ speechcpp: { ...settings, speaker: 'sohee', language: 'en', instructions: 'Speak warmly.', temperature: 0.7, cues: false, pieces: 'longer' }, keepWarmMinutes: 15 });
    expect(b.identity!.pid).toBe(a.identity!.pid);
    expect(s.serves()).toHaveLength(1);
    a.release(); b.release();
    // another model file is another server
    const c = await s.host.acquire({ speechcpp: s.settings, keepWarmMinutes: 15 });
    expect(c.identity!.pid).not.toBe(a.identity!.pid);
    expect(s.serves()).toHaveLength(2);
    c.release();
  }, 20_000);

  it('stop ends exactly its own process while another stand-in keeps running', async () => {
    const s = await setup();
    const otherPort = await freePort();
    const other = spawn(process.execPath, [FIXTURE, path.join(s.dir, 'other.jsonl'), 'ok', 'serve', 'x.gguf', '--host', '127.0.0.1', '--port', String(otherPort)], { stdio: 'ignore', windowsHide: true });
    strays.push(other);
    const lease = await s.host.acquire(req(s));
    await s.host.stop();
    expect(await gone(lease.identity!.pid)).toBe(true);
    expect(alive(other.pid!)).toBe(true);
  }, 20_000);

  it('a server that ends by itself is reported, its record dropped, and the next call starts a new one', async () => {
    const s = await setup('crash');
    const lease = await s.host.acquire(req(s));
    expect(await gone(lease.identity!.pid)).toBe(true);
    for (let i = 0; i < 30 && !s.events.some((e) => e.state === 'exited'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(s.events.find((e) => e.state === 'exited')?.detail).toMatch(/stopped by itself \(exit code 5\)/);
    expect(s.ledger()!.processes).toEqual([]);
    lease.release();
    const next = await s.host.acquire(req(s));
    expect(next.identity!.pid).not.toBe(lease.identity!.pid);
  }, 20_000);

  it('refuses an address that is not loopback before anything starts', async () => {
    for (const url of ['http://192.168.1.5:8093', 'http://speech.example.com:8093', 'https://127.0.0.1:8093', 'http://127.0.0.1', 'http://127.0.0.1:8093/v1', 'not an address']) {
      const s = await setup('ok', { settings: { url } });
      await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'not_loopback' });
      expect(s.read()).toEqual([]);
    }
    expect(() => speechServerUrl('http://10.0.0.2:8093', false)).toThrow(/must be on this PC/);
    // the app's own server listens on 127.0.0.1 only; one the owner runs may be on another loopback address
    expect(() => speechServerUrl('http://[::1]:8093', true)).toThrow(/127\.0\.0\.1 only/);
    expect(speechServerUrl('http://[::1]:8093', false).url).toBe('http://[::1]:8093');
    expect(speechServerUrl('http://localhost:8093/', true).url).toBe('http://127.0.0.1:8093');
  }, 30_000);

  it('starts nothing when the owner runs the server himself, and never stops his', async () => {
    const s = await setup('ok', { settings: { program: '', model: '', device: 'whatever' } });
    const lease = await s.host.acquire(req(s));
    expect(lease).toEqual({ url: s.settings.url, voice: 'breeze', owned: false, release: expect.any(Function) });
    lease.release();
    await s.host.stop();
    expect(s.read()).toEqual([]);
    expect(s.calls).toEqual([]);
    expect(s.ledger()).toBeUndefined();
    const far = await setup('ok', { settings: { program: '', url: 'http://192.168.1.5:8093' } });
    await expect(far.host.acquire(req(far))).rejects.toMatchObject({ reason: 'not_loopback' });
  }, 20_000);

  it('takes no new lease after shutdown', async () => {
    const s = await setup();
    const lease = await s.host.acquire(req(s));
    await s.host.shutdown();
    expect(await gone(lease.identity!.pid)).toBe(true);
    await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'stopped' });
  }, 20_000);

  it('recovery ends only an entry whose pid, creation time and executable match, and leaves a reused pid alone', async () => {
    const s0 = await setup();
    const asked: Array<[number, unknown, boolean]> = [];
    const answers: Record<number, Awaited<ReturnType<SpeechHostInspect>>> = {
      101: { state: 'gone', identity: { pid: 101, createdAt: '1', executable: 'C:\\speech\\speech.exe' } },
      102: { state: 'reused', identity: { pid: 102, createdAt: '999', executable: 'C:\\Windows\\notepad.exe' } },
      103: { state: 'inaccessible' },
      104: { state: 'gone' },
    };
    const inspect: SpeechHostInspect = async (pid, expected, end) => { asked.push([pid, expected, end]); return answers[pid]!; };
    const file = path.join(s0.dir, 'data', 'voice', 'processes.json');
    const entry = (pid: number, kind = 'speech-server') => ({ kind, pid, createdAt: String(pid === 102 ? 2 : 1), executable: 'C:\\speech\\speech.exe', url: 'http://127.0.0.1:8093', startedAt: '2026-11-17T00:00:00.000Z', service: 1 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, processes: [entry(101), entry(102), entry(103), entry(104), entry(105, 'something-else'), { kind: 'speech-server', pid: -1 }] }));
    const host = new SpeechServerHost({ dataDir: path.join(s0.dir, 'data'), health, inspect, jobs: fakeJobs().jobs });
    hosts.push(host);
    expect(await host.recover()).toEqual({ ended: 1, dropped: 2, kept: 1 });
    // each asked to end only with its exact recorded identity
    expect(asked).toEqual([
      [101, { pid: 101, createdAt: '1', executable: 'C:\\speech\\speech.exe' }, true],
      [102, { pid: 102, createdAt: '2', executable: 'C:\\speech\\speech.exe' }, true],
      [103, { pid: 103, createdAt: '1', executable: 'C:\\speech\\speech.exe' }, true],
      [104, { pid: 104, createdAt: '1', executable: 'C:\\speech\\speech.exe' }, true],
    ]);
    // the one that could not be looked at is kept for the next try; another kind is kept as found; the malformed one dropped
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).processes.map((e: VoiceProcessEntry) => e.pid)).toEqual([103, 105]);
    // once only
    expect(await host.recover()).toEqual({ ended: 1, dropped: 2, kept: 1 });
    expect(asked).toHaveLength(4);
  });

  it('the first start runs recovery before it starts its own server', async () => {
    const s = await setup('ok', { host: { inspect: async () => ({ state: 'gone', identity: { pid: 7, createdAt: '1', executable: 'C:\\speech\\speech.exe' } }) } });
    const file = path.join(s.dir, 'data', 'voice', 'processes.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, processes: [{ kind: 'speech-server', pid: 7, createdAt: '1', executable: 'C:\\speech\\speech.exe', url: s.settings.url, startedAt: '2026-11-17T00:00:00.000Z', service: 1 }] }));
    const lease = await s.host.acquire(req(s));
    expect(s.ledger()!.processes.map((e) => e.pid)).toEqual([lease.identity!.pid]);
    expect(s.events.some((e) => /left running before it last stopped/.test(e.detail ?? ''))).toBe(true);
  }, 20_000);
});

describe.runIf(process.platform === 'win32')('the speech server host with the real job broker and process helper (Windows)', () => {
  const jobs = () => (realJobs ??= new RuntimeJobs());

  it('owns the server in a real job, records its real identity, and stop ends exactly it while another stand-in runs on', async () => {
    const s = await setup('ok', { host: { jobs: jobs() } });
    const otherPort = await freePort();
    const other = spawn(process.execPath, [FIXTURE, path.join(s.dir, 'other.jsonl'), 'ok', 'serve', 'x.gguf', '--host', '127.0.0.1', '--port', String(otherPort)], { stdio: 'ignore', windowsHide: true });
    strays.push(other);
    const lease = await s.host.acquire(req(s));
    expect(lease.identity).toMatchObject({ pid: s.serves()[0].pid, createdAt: expect.stringMatching(/^\d{10,20}$/) });
    // the image Windows reports (a linked Node, such as nvm's, resolves to its real folder)
    expect(lease.identity!.executable.toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase());
    expect(s.ledger()!.processes[0]).toMatchObject(lease.identity!);
    await s.host.stop();
    expect(await gone(lease.identity!.pid)).toBe(true);
    expect(alive(other.pid!)).toBe(true);
    expect(s.ledger()!.processes).toEqual([]);
  }, 90_000);

  it('recovery after a crash ends the process whose identity matches and leaves one whose pid has another creation time alone', async () => {
    const s = await setup();
    const left = spawn(process.execPath, [FIXTURE, path.join(s.dir, 'left.jsonl'), 'silent', 'serve', 'x.gguf', '--host', '127.0.0.1', '--port', String(await freePort())], { stdio: 'ignore', windowsHide: true });
    const reused = spawn(process.execPath, [FIXTURE, path.join(s.dir, 'reused.jsonl'), 'silent', 'serve', 'x.gguf', '--host', '127.0.0.1', '--port', String(await freePort())], { stdio: 'ignore', windowsHide: true });
    strays.push(left, reused);
    const inspect: SpeechHostInspect = async (pid, expected, end) => (await jobs().inspect(pid, expected, end)) ?? { state: 'inaccessible' };
    const seen = await jobs().inspect(left.pid!);
    expect(seen?.state).toBe('same');
    const file = path.join(s.dir, 'data', 'voice', 'processes.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const base = { kind: 'speech-server', executable: seen!.identity!.executable, url: s.settings.url, startedAt: '2026-11-17T00:00:00.000Z', service: 1 };
    // the second entry has the live process's pid but another creation time: that pid now belongs to something else
    fs.writeFileSync(file, JSON.stringify({ version: 1, processes: [{ ...base, pid: left.pid, createdAt: seen!.identity!.createdAt }, { ...base, pid: reused.pid, createdAt: '133000000000000000' }] }));
    const host = new SpeechServerHost({ dataDir: path.join(s.dir, 'data'), health, inspect, jobs: jobs() });
    hosts.push(host);
    expect(await host.recover()).toEqual({ ended: 1, dropped: 1, kept: 0 });
    expect(await gone(left.pid!)).toBe(true);
    expect(alive(reused.pid!)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).processes).toEqual([]);
  }, 90_000);
});

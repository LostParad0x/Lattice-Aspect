/**
 * The capped measurement runner for the memory estimator (2026-11-24; docs/research/model-intelligence-estimator-measurement-plan-2026-11-24.md,
 * approved by the owner that day). It measures; it changes no product behaviour and touches nothing under server/, shared/ or
 * client/ (it only imports two pure readers from them: the app's GGUF header reader and its KV byte table).
 *
 *   node scripts/job.mjs run --class exclusive --label "estimator measurements: <group>" --minutes <cap> -- \
 *     node_modules/.bin/tsx scripts/measure-estimator.mts --plan <plan.json> --minutes <cap>
 *   (with AOS_LEASES_DIR=C:\Temp\aos-leases-gpu for the GPU lease around it, as the earlier GPU runs on this PC did)
 *
 * A plan names a session: the card (matched by name), the backend, the runs (model file, window, KV cache types, flags) and
 * the session's own limits. For each run it starts ONE llama-server on that card alone, waits for /health and /props,
 * records the window the server gave, sends two prompts (about 1,600 and 9,600 tokens; the second only when it fits),
 * samples memory once a second (Windows' GPU adapter and process counters for every card, nvidia-smi, free RAM), ends the
 * server by its PID, confirms the card's memory came back to its baseline, and appends one JSON record to runs.jsonl.
 *
 * Caps, every one of them a halt of the whole session unless it says otherwise:
 *   - one model server at a time (two only when the plan names an occupant: Group A condition 2), and none started while
 *     one of ours is alive; a llama-server this runner did not start, found at the start or before a run, halts it;
 *   - per run 180 s to become ready, 120 s for the prompts, 300 s in all (the run ends; two such failures in a row halt);
 *   - free system RAM below 8 GiB; the server's own shared GPU memory above 4 GiB; a counter sample more than 3 s late;
 *     the card's memory not back within 512 MiB of its baseline 15 s after a server ended;
 *   - on a card that drives the desktop (requireNvidiaSmi): nvidia-smi silent for 6 s, a device-lost or driver error from
 *     the server, a display-driver reset in the System event log since the session began;
 *   - the occupant (when there is one) ending by itself;
 *   - the session's --minutes (the process ends, after ending what it started).
 * A model's ladder (runs sharing `ladder`) stops at its first confirmed spill when the plan says stopLadderOnSpill: shared
 * memory up by more than 256 MiB, or the server putting layers off the card.
 *
 * Everything written is scrubbed: model and program paths become file names, the user name and host name never appear.
 *
 * --stand-in runs the same code against stand-ins (scripts/measure-estimator-stand-in.mjs): a fake server, a fake counter
 * sampler, a fake nvidia-smi and a fake event log, all driven by files in the stand-in folder. No GPU, no network.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readGgufHeader } from '../server/local/gguf.js';
import { KV_BYTES } from '../shared/local-hardware.js';
// @ts-expect-error a plain .mjs module without types
import { status as leaseStatus } from './job-lease.mjs';

/** What else held the machine-wide heavy-job lease while a run was measured (R9700 sessions run beside other agents' checks). */
function concurrentLoad(): { machineLeases: Array<{ class: string; label: string }>; note: string } {
  if (SI) return { machineLeases: [], note: 'stand-in' };
  try {
    const s = leaseStatus({ dir: path.join(os.homedir(), '.agentic-os', 'leases') }) as { leases: Array<{ class: string; label: string; state: string }> };
    const held = s.leases.filter((l) => l.state !== 'gone').map((l) => ({ class: l.class, label: scrub(String(l.label ?? '')) }));
    return { machineLeases: held, note: held.length ? 'Measured under concurrent load: memory figures stand; tokens per second are indicative only, and a spill is judged by shared GPU memory and the server\'s own lines.' : 'No machine-wide heavy job was held when the run started.' };
  } catch (e) { return { machineLeases: [], note: `the machine-wide lease folder could not be read: ${scrub((e as Error).message)}` }; }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const MIB = 1024 ** 2, GIB = 1024 ** 3;

// ------------------------------------------------------------------------------------------------ options and plan

interface RunSpec { id: string; ladder?: string; /** Apply the plan's maxOvercommitGiB guard (dense models only, where the estimator's KV is exact). */ guardOvercommit?: boolean; model: string; ctx: number; ctk?: string; ctv?: string; fa?: 'on' | 'off' | 'auto'; ub?: number; b?: number; extra?: string[]; standIn?: Record<string, unknown> }
interface OccupantSpec { model: string; ctx: number; ctk?: string; ctv?: string; fa?: 'on' | 'off' | 'auto'; extra?: string[]; standIn?: Record<string, unknown> }
interface Plan {
  session: string; group: string; condition?: number | null; purpose?: string;
  card: { match: string }; backend: 'vulkan';
  server?: string;
  stopLadderOnSpill?: boolean; requireNvidiaSmi?: boolean; haltOnDisplayEvent?: boolean;
  /** Skip a run (recorded, not run) whose file bytes plus the estimator's KV exceed the card's free memory at baseline by more than this. */
  maxOvercommitGiB?: number | null;
  occupant?: OccupantSpec | null;
  /** llama-server's -lv (logging only). */
  logVerbosity?: number;
  /** A session in runs.jsonl whose runs of the same model, window and flags give the shared memory a run uses without a spill. */
  spillReference?: string | string[];
  runs: RunSpec[];
  limits?: Partial<Limits>;
}
interface Limits { readySec: number; promptSec: number; runSec: number; minFreeRamGiB: number; maxProcSharedGiB: number; lateSampleSec: number; baselineSlackMiB: number; baselineWaitSec: number; nvidiaSilentSec: number; spillMiB: number; consecutiveFailures: number }
const DEFAULT_LIMITS: Limits = { readySec: 180, promptSec: 120, runSec: 300, minFreeRamGiB: 8, maxProcSharedGiB: 4, lateSampleSec: 3, baselineSlackMiB: 512, baselineWaitSec: 15, nvidiaSilentSec: 6, spillMiB: 256, consecutiveFailures: 2 };
/** Measured host-visible shared-memory slope with context length on on-card Vulkan runs (A1 & A3c: ~1,024 B/token,
 * e.g. 125 -> 166 -> 228 -> 291 MiB from 32K to 192K on Qwen3.5 4B). Added to spillMiB when no reference session is given
 * so long on-card windows are not falsely flagged as spills (2026-11-24). */
const SPILL_SHARED_BYTES_PER_TOKEN = 1024;
// the stand-in may tighten a limit to prove it fires; it may never loosen one for a real run
const LOOSEN_FORBIDDEN: Array<keyof Limits> = ['readySec', 'promptSec', 'runSec', 'maxProcSharedGiB', 'lateSampleSec', 'baselineSlackMiB', 'baselineWaitSec', 'nvidiaSilentSec', 'spillMiB', 'consecutiveFailures'];

const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const planPath = opt('--plan');
const minutes = Number(opt('--minutes') ?? 40);
const standIn = opt('--stand-in');
const outDir = path.resolve(opt('--out') ?? path.join(REPO, 'docs', 'research', 'measurements', 'estimator-calibration-2026-11'));
if (!planPath) { console.error('Give --plan <file.json>.'); process.exit(2); }
if (!Number.isFinite(minutes) || minutes < 0.2 || minutes > 40) { console.error('--minutes is 0.2 to 40.'); process.exit(2); }
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8')) as Plan;
// a plan names models relative to the library folder given here, so no PC's own path is in a committed plan
const modelRoot = opt('--model-root');
for (const s of [...plan.runs, ...(plan.occupant ? [plan.occupant] : [])]) if (!path.isAbsolute(s.model)) {
  if (!modelRoot) { console.error(`${s.model} is relative: give --model-root <library folder>.`); process.exit(2); }
  s.model = path.join(modelRoot, s.model);
}
const limits: Limits = { ...DEFAULT_LIMITS };
for (const [k, v] of Object.entries(plan.limits ?? {}) as Array<[keyof Limits, number]>) {
  if (typeof v !== 'number' || !(k in DEFAULT_LIMITS)) continue;
  const loosens = k === 'minFreeRamGiB' ? v < DEFAULT_LIMITS[k] : LOOSEN_FORBIDDEN.includes(k) && v > DEFAULT_LIMITS[k];
  if (loosens) { console.error(`The plan may tighten ${k}, never loosen it (${v} against ${DEFAULT_LIMITS[k]}).`); process.exit(2); }
  limits[k] = v;
}
if (!standIn && plan.limits && Object.keys(plan.limits).length) { console.error('A real run uses the binding limits as they are: limits in a plan are for the stand-in only.'); process.exit(2); }
const sessionStart = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - sessionStart) / 1000).toFixed(1).padStart(6)} s] ${s}`);

// ------------------------------------------------------------------------------------------------ scrubbing

const USER = os.userInfo().username, HOST = os.hostname();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function scrub(s: string): string {
  let out = s.replace(/(?:[A-Za-z]:|\\\\[^\\\s]+)\\(?:[^\\\r\n"'<>|]*\\)*([^\\\r\n"'<>|]+?)(?=["'\s,;)]|$)/g, (_m, base: string) => `…\\${base}`);
  out = out.replace(/\/(?:c|d|e|f)\/(?:[^/\s"']*\/)+([^/\s"']+)/gi, (_m, base: string) => `…/${base}`);
  if (USER.length >= 2) out = out.replace(new RegExp(`\\b${escapeRe(USER)}\\b`, 'gi'), '<user>');
  if (HOST.length >= 2) out = out.replace(new RegExp(`\\b${escapeRe(HOST)}\\b`, 'gi'), '<host>');
  return out;
}

// ------------------------------------------------------------------------------------------------ the stand-in's tools

const SI = standIn ? path.resolve(standIn) : null;
const siFile = (n: string) => path.join(SI!, n);
const readJson = <T,>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) as T; } catch { return d; } };
const STAND_IN_SCRIPT = path.join(HERE, 'measure-estimator-stand-in.mjs');

// ------------------------------------------------------------------------------------------------ processes we start

const ours = new Map<number, { role: 'test' | 'occupant' | 'helper'; child: ChildProcess; exited: boolean; code: number | null }>();
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } }
function forceEnd(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15_000, windowsHide: true });
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}
function politeEnd(pid: number): void {
  // a windowless console program cannot be asked to close on Windows (taskkill without /F answers that it can only be
  // ended forcefully); it is asked anyway, and the forced end follows after 5 s if it is still there
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
  else { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
}
async function endServer(pid: number): Promise<{ method: string; endedMs: number }> {
  const t0 = Date.now();
  if (!pidAlive(pid)) return { method: 'already ended', endedMs: 0 };
  politeEnd(pid);
  while (Date.now() - t0 < 5000) { if (!pidAlive(pid)) return { method: 'polite', endedMs: Date.now() - t0 }; await sleep(200); }
  forceEnd(pid);
  while (Date.now() - t0 < 20_000) { if (!pidAlive(pid)) return { method: 'forced after 5 s', endedMs: Date.now() - t0 }; await sleep(200); }
  throw new Error(`PID ${pid} is still there 20 s after it was ended`);
}
function endAllSync(): void { for (const [pid, p] of ours) if (!p.exited && pidAlive(pid)) forceEnd(pid); }
process.on('exit', endAllSync);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) process.on(sig, () => { endAllSync(); process.exit(130); });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const liveServers = () => [...ours.entries()].filter(([pid, p]) => p.role !== 'helper' && !p.exited && pidAlive(pid));

/** llama-server processes on this PC that this runner did not start (by image name, read-only; nothing is ended). */
function foreignServers(): number[] {
  if (SI) return readJson<number[]>(siFile('foreign.json'), []).filter((p) => pidAlive(p) && !ours.has(p));
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq llama-server.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return [...(r.stdout ?? '').matchAll(/^"llama-server\.exe","(\d+)"/gim)].map((m) => Number(m[1])).filter((p) => !ours.has(p));
}

// ------------------------------------------------------------------------------------------------ sampling

interface Sample { t: number; at: number; adapters: Record<string, [number, number]>; procs: Array<[number, string, number, number]>; error?: string }
let lastSample: Sample | null = null, sampleCount = 0, lastSampleAt = 0;
let nvUsedMiB: number | null = null, nvTotalMiB: number | null = null, nvReservedMiB: number | null = null, nvFreeMiB: number | null = null, lastNvAt = 0, nvLines = 0;
const sampleListeners = new Set<(s: Sample) => void>();
let halted: string | null = null;
let haltResolve: (() => void) | null = null;
const haltPromise = new Promise<void>((r) => { haltResolve = r; });
function halt(reason: string): void { if (halted) return; halted = reason; log(`HALT: ${reason}`); haltResolve?.(); }

function startHelper(cmd: string, args: string[], onLine: (l: string) => void): ChildProcess {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const rec = { role: 'helper' as const, child, exited: false, code: null as number | null };
  ours.set(child.pid!, rec);
  child.on('exit', (code) => { rec.exited = true; rec.code = code; });
  readline.createInterface({ input: child.stdout! }).on('line', onLine);
  child.stderr!.on('data', () => undefined);
  return child;
}
function startSampler(): void {
  const args = SI ? [STAND_IN_SCRIPT, 'sampler', SI, String(process.pid)] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'measure-gpu-sampler.ps1'), '-Seconds', String(Math.ceil(minutes * 60) + 120), '-ParentPid', String(process.pid)];
  startHelper(SI ? process.execPath : 'powershell.exe', args, (line) => {
    let s: Sample;
    try { s = { ...(JSON.parse(line) as Omit<Sample, 'at'>), at: Date.now() }; } catch { return; }
    const gap = lastSampleAt ? s.at - lastSampleAt : 0;
    lastSampleAt = s.at; lastSample = s; sampleCount++;
    // the first two lines include the counters' own start-up; after them a line more than 1 s + the limit apart is late
    if (sampleCount > 2 && gap > 1000 + limits.lateSampleSec * 1000) halt(`a memory sample came ${(gap / 1000).toFixed(1)} s after the one before (more than ${limits.lateSampleSec} s late)`);
    for (const l of sampleListeners) l(s);
  });
}
function startNvidiaSmi(): void {
  const cmd = SI ? process.execPath : 'nvidia-smi';
  const args = SI ? [STAND_IN_SCRIPT, 'nvidia-smi', SI] : ['--query-gpu=memory.used,memory.total,memory.reserved,memory.free', '--format=csv,noheader,nounits', '-lms', '1000'];
  try {
    startHelper(cmd, args, (line) => {
      const m = /^\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+)\s*,\s*(\d+))?/.exec(line);
      if (m) {
        nvUsedMiB = Number(m[1]);
        nvTotalMiB = Number(m[2]);
        nvReservedMiB = m[3] !== undefined ? Number(m[3]) : null;
        nvFreeMiB = m[4] !== undefined ? Number(m[4]) : null;
        lastNvAt = Date.now();
        nvLines++;
      }
    });
  } catch { /* none on this PC */ }
}
// the watchdog: a sampler that stops talking, free RAM, nvidia-smi
setInterval(() => {
  if (halted) return;
  const now = Date.now();
  if (sampleCount > 2 && now - lastSampleAt > 1000 + limits.lateSampleSec * 1000) halt(`no memory sample for ${((now - lastSampleAt) / 1000).toFixed(1)} s (more than ${limits.lateSampleSec} s late)`);
  const free = freeRamBytes();
  if (free < limits.minFreeRamGiB * GIB) halt(`free system RAM fell to ${(free / GIB).toFixed(1)} GiB (below ${limits.minFreeRamGiB} GiB)`);
  if (plan.requireNvidiaSmi && nvLines > 0 && now - lastNvAt > limits.nvidiaSilentSec * 1000) halt(`nvidia-smi stopped answering (${((now - lastNvAt) / 1000).toFixed(1)} s silent)`);
}, 500).unref();
function freeRamBytes(): number {
  if (SI) { const f = readJson<{ freeRamGiB?: number }>(siFile('state.json'), {}).freeRamGiB; if (typeof f === 'number') return f * GIB; }
  return os.freemem();
}
async function waitSamples(n: number, maxMs: number): Promise<Sample> {
  const start = sampleCount, t0 = Date.now();
  while (sampleCount - start < n) { if (Date.now() - t0 > maxMs) throw new Error('the memory sampler gave no samples'); if (halted) throw new Error(halted); await sleep(100); }
  return lastSample!;
}

// ------------------------------------------------------------------------------------------------ the card and the engine

interface Display { source: string; error: string | null; activePaths: unknown; adapters: Array<{ luid: string; counterLuid: string; desc: string; vendorId: string | null; deviceId: string | null; activeOutputs: number | null; drivesDisplay: boolean | null }> }
function readDisplay(): Display {
  if (SI) return readJson<Display>(siFile('display.json'), { source: 'none', error: 'no stand-in display file', activePaths: null, adapters: [] });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'display-ownership.ps1')], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  try { return JSON.parse((r.stdout ?? '').trim()) as Display; } catch { return { source: 'none', error: `the display helper gave no answer (${scrub((r.stderr ?? '').slice(0, 200))})`, activePaths: null, adapters: [] }; }
}
const WINGET_SERVER = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages', 'ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'llama-server.exe');
function serverCommand(): { cmd: string; pre: string[] } {
  if (SI) return { cmd: process.execPath, pre: [STAND_IN_SCRIPT, 'server', SI] };
  return { cmd: plan.server ?? WINGET_SERVER, pre: [] };
}
function engineVersion(): string {
  const { cmd, pre } = serverCommand();
  const r = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return scrub(`${r.stdout ?? ''}${r.stderr ?? ''}`.split(/\r?\n/).filter((l) => /version|built with/i.test(l)).join(' | '));
}
/** The Vulkan devices this build lists, and the index of the one whose name matches the plan's card. */
function vulkanDevices(): { lines: string[]; index: number | null; name: string | null } {
  const { cmd, pre } = serverCommand();
  const r = spawnSync(cmd, [...pre, '--list-devices'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.split(/\r?\n/).filter((l) => /^\s*Vulkan\d+:/.test(l)).map((l) => l.trim());
  const hit = lines.map((l) => /^Vulkan(\d+):\s*(.*?)\s*\(/.exec(l)).find((m) => m && m[2]!.toLowerCase().includes(plan.card.match.toLowerCase()));
  return { lines, index: hit ? Number(hit[1]) : null, name: hit ? hit[2]! : null };
}
function displayEventsSince(since: number): Array<{ at: string; provider: string; id: number; message: string }> {
  if (SI) return readJson<Array<{ at: string; provider: string; id: number; message: string }>>(siFile('events.json'), []).filter((e) => Date.parse(e.at) >= since);
  const ps = `$s=[DateTime]::Parse('${new Date(since).toISOString()}').ToLocalTime(); try { Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=$s} -ErrorAction Stop | Where-Object { $_.ProviderName -in @('Display','nvlddmkm','amdkmdag','amdwddmg') -and ($_.ProviderName -ne 'Display' -or $_.Id -eq 4101) } | Select-Object -First 20 @{n='at';e={$_.TimeCreated.ToUniversalTime().ToString('o')}}, @{n='provider';e={$_.ProviderName}}, Id, @{n='message';e={($_.Message -split [Environment]::NewLine)[0]}} | ConvertTo-Json -Compress } catch { if ($_.Exception.Message -notmatch 'No events') { Write-Output ('ERR ' + $_.Exception.Message) } }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const out = (r.stdout ?? '').trim();
  if (!out) return [];
  if (out.startsWith('ERR ')) return [{ at: new Date().toISOString(), provider: 'runner', id: -1, message: `the System event log could not be read: ${scrub(out.slice(4, 200))}` }];
  const v = JSON.parse(out) as unknown;
  return (Array.isArray(v) ? v : [v]).map((e) => { const x = e as Record<string, unknown>; return { at: String(x.at), provider: String(x.provider), id: Number(x.Id), message: scrub(String(x.message ?? '')) }; });
}

// ------------------------------------------------------------------------------------------------ the model file

interface ModelFacts { file: string; bytes: number; architecture: string | null; layers: number | null; kvHeads: number | null; keyLength: number | null; valueLength: number | null; contextLength: number | null; extra: Record<string, unknown>; headerState: string }
const factsCache = new Map<string, ModelFacts>();
/** GGUF metadata keys the app's header reader does not keep: hybrid and sliding-window layout, recurrent state sizes. */
function extraMeta(file: string): Record<string, unknown> {
  const fd = fs.openSync(file, 'r');
  try {
    const cap = 48 * MIB, buf = Buffer.alloc(cap);
    const n = fs.readSync(fd, buf, 0, cap, 0);
    let o = 0;
    const u32 = () => { const v = buf.readUInt32LE(o); o += 4; return v; }, u64 = () => { const v = Number(buf.readBigUInt64LE(o)); o += 8; return v; };
    const str = () => { const len = u64(); const s = buf.toString('utf8', o, o + len); o += len; return s; };
    if (buf.toString('latin1', 0, 4) !== 'GGUF') return { error: 'not GGUF' };
    o = 4; u32(); u64(); const kvCount = u64();
    const out: Record<string, unknown> = {};
    const want = /\.(full_attention_interval|attention\.sliding_window(_pattern)?|attention\.head_count(_kv)?|attention\.key_length(_swa)?|attention\.value_length(_swa)?|ssm\.[a-z_]+|context_length|block_count|embedding_length|shared_kv_layers|expert_count|expert_used_count|nextn_predict_layers|rope\.scaling\.type)$/;
    const scalar = (t: number): unknown => {
      switch (t) {
        case 0: return buf.readUInt8(o++); case 1: return buf.readInt8(o++);
        case 2: { const v = buf.readUInt16LE(o); o += 2; return v; } case 3: { const v = buf.readInt16LE(o); o += 2; return v; }
        case 4: return u32(); case 5: { const v = buf.readInt32LE(o); o += 4; return v; } case 6: { const v = buf.readFloatLE(o); o += 4; return v; }
        case 7: return buf.readUInt8(o++) !== 0; case 8: return str(); case 10: return u64(); case 11: { const v = Number(buf.readBigInt64LE(o)); o += 8; return v; }
        case 12: { const v = buf.readDoubleLE(o); o += 8; return v; }
        default: throw new Error(`type ${t}`);
      }
    };
    for (let i = 0; i < kvCount && o < n - 16; i++) {
      const key = str(), t = u32();
      if (t === 9) {
        const et = u32(), len = u64();
        if (want.test(key) && et !== 8 && len <= 4096) { const arr: unknown[] = []; for (let j = 0; j < len; j++) arr.push(scalar(et)); out[key] = arr; }
        else if (et === 8) { for (let j = 0; j < len; j++) str(); }
        else { const size = ({ 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 } as Record<number, number>)[et] ?? 0; o += size * len; }
      } else { const v = scalar(t); if (want.test(key) || key === 'general.architecture') out[key] = v; }
    }
    return out;
  } catch (e) { return { error: (e as Error).message }; } finally { fs.closeSync(fd); }
}
async function modelFacts(file: string): Promise<ModelFacts> {
  const hit = factsCache.get(file); if (hit) return hit;
  if (SI) { const f: ModelFacts = { file: path.basename(file), bytes: 2 * GIB, architecture: 'stand-in', layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, contextLength: 262144, extra: {}, headerState: 'stand-in' }; factsCache.set(file, f); return f; }
  const st = fs.statSync(file), h = await readGgufHeader(file);
  const f: ModelFacts = { file: path.basename(file), bytes: st.size, architecture: h.facts?.architecture ?? null, layers: h.facts?.layers ?? null, kvHeads: h.facts?.kvHeads ?? null, keyLength: h.facts?.keyLength ?? null, valueLength: h.facts?.valueLength ?? null, contextLength: h.facts?.contextLength ?? null, extra: extraMeta(file), headerState: h.state };
  factsCache.set(file, f); return f;
}
/** The KV bytes the estimator charges today (shared/local-hardware.ts estimateFit: every layer, the header's KV heads). */
function estimatorKv(f: ModelFacts, ctx: number, ctk = 'f16', ctv = 'f16'): number | null {
  if (!f.layers || !f.kvHeads || !f.keyLength || !f.valueLength) return null;
  return ctx * f.layers * f.kvHeads * (f.keyLength * (KV_BYTES[ctk] ?? 2) + f.valueLength * (KV_BYTES[ctv] ?? 2));
}

// ------------------------------------------------------------------------------------------------ the prompts

const WORDS = 'harbor lantern quartz meadow signal copper river orchard falcon glacier ember canyon willow beacon thunder marble saddle ribbon prism tundra velvet anchor cobalt mosaic ferry summit lattice nectar pebble'.split(' ');
function filler(words: number): string {
  let x = 12345, out = 'Read the following notes carefully and then summarise them.\n';
  for (let i = 0; i < words; i++) { x = (x * 1103515245 + 12345) % 2147483648; out += WORDS[x % WORDS.length] + ((i % 17 === 16) ? '.\n' : ' '); }
  return out;
}
async function postJson(url: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
}

// ------------------------------------------------------------------------------------------------ one server

interface Started { pid: number; port: number; child: ChildProcess; lines: string[]; memLines: string[]; exit: Promise<number | null>; deviceLost: boolean }
const MEM_LINE = /buffer size|offload|n_ctx|memory_breakdown|MiB|KV self|llama_kv_cache|llama_memory|RS buffer|compute buffer|out of memory|ErrorOutOfDeviceMemory|failed to allocate|device lost|ErrorDeviceLost/i;
const DEVICE_LOST = /ErrorDeviceLost|VK_ERROR_DEVICE_LOST|device lost|DXGI_ERROR_DEVICE|TDR|ErrorInitializationFailed/i;
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}
function argsFor(spec: { model: string; ctx: number; ctk?: string; ctv?: string; fa?: string; ub?: number; b?: number; extra?: string[] }, port: number): string[] {
  const a = ['-m', spec.model, '--host', '127.0.0.1', '--port', String(port), '-c', String(spec.ctx), '-ngl', '999', '--device', 'Vulkan0', '-np', '1',
    '-ctk', spec.ctk ?? 'f16', '-ctv', spec.ctv ?? 'f16', '-fa', spec.fa ?? 'on', '--alias', 'measure',
    // logging only: build 12395 prints its model, KV, recurrent-state and compute buffer sizes at trace level (4), not at
    // its default; session A3 (the first) ran without it
    ...(plan.logVerbosity ? ['-lv', String(plan.logVerbosity)] : [])];
  if (spec.ub) a.push('-ub', String(spec.ub));
  if (spec.b) a.push('-b', String(spec.b));
  return [...a, ...(spec.extra ?? [])];
}
let deviceIndex: number | null = null;
async function startServer(role: 'test' | 'occupant', spec: RunSpec | OccupantSpec): Promise<Started> {
  const servers = liveServers(), allowed = plan.occupant ? 2 : 1;
  if (role === 'test' && servers.some(([, p]) => p.role === 'test')) throw new Error('a test server of ours is still alive: refusing to start another');
  if (servers.length >= allowed) throw new Error(`${servers.length} server(s) of ours alive, the most this session allows is ${allowed}: refusing to start another`);
  const foreign = foreignServers();
  if (foreign.length) { halt(`a llama-server this runner did not start is running (PID ${foreign.join(', ')}): it is left alone`); throw new Error(halted!); }
  const port = await freePort(), { cmd, pre } = serverCommand();
  const env = { ...process.env, GGML_VK_VISIBLE_DEVICES: String(deviceIndex), ...(SI ? { STAND_IN_SPEC: JSON.stringify((spec as RunSpec).standIn ?? {}), STAND_IN_ROLE: role } : {}) };
  const child = spawn(cmd, [...pre, ...argsFor(spec, port)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  if (!child.pid) throw new Error('the server did not start');
  const rec = { role, child, exited: false, code: null as number | null };
  ours.set(child.pid, rec);
  const started: Started = { pid: child.pid, port, child, lines: [], memLines: [], deviceLost: false, exit: new Promise((r) => child.on('exit', (code) => { rec.exited = true; rec.code = code; r(code); })) };
  for (const stream of [child.stdout!, child.stderr!]) readline.createInterface({ input: stream }).on('line', (l) => {
    const s = scrub(l);
    if (started.lines.length < 600) started.lines.push(s); else { started.lines.splice(100, 1); started.lines.push(s); }
    if (MEM_LINE.test(s) && started.memLines.length < 400) started.memLines.push(s);
    if (DEVICE_LOST.test(s)) { started.deviceLost = true; if (plan.requireNvidiaSmi) halt(`the server reported a device or driver error: ${s.slice(0, 200)}`); }
  });
  log(`started ${role} server PID ${child.pid} on port ${port}: ${path.basename(spec.model)} -c ${spec.ctx} -ctk ${spec.ctk ?? 'f16'} -ctv ${spec.ctv ?? 'f16'} -fa ${spec.fa ?? 'on'}${(spec as RunSpec).ub ? ` -ub ${(spec as RunSpec).ub}` : ''}`);
  return started;
}
async function waitReady(s: Started, budgetMs: number): Promise<{ ok: true; ms: number; props: Record<string, unknown> } | { ok: false; outcome: 'oom' | 'error' | 'timeout' | 'halted'; ms: number; why: string }> {
  const t0 = Date.now(); let exited = false; void s.exit.then(() => { exited = true; });
  while (Date.now() - t0 < budgetMs) {
    if (halted) return { ok: false, outcome: 'halted', ms: Date.now() - t0, why: halted };
    if (exited) {
      const text = s.lines.join('\n');
      return { ok: false, outcome: /out of memory|ErrorOutOfDeviceMemory|failed to allocate|unable to allocate/i.test(text) ? 'oom' : 'error', ms: Date.now() - t0, why: `the server exited (code ${ours.get(s.pid)?.code}) before it was ready` };
    }
    try {
      const r = await fetch(`http://127.0.0.1:${s.port}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const props = (await (await fetch(`http://127.0.0.1:${s.port}/props`, { signal: AbortSignal.timeout(5000) })).json()) as Record<string, unknown>;
        return { ok: true, ms: Date.now() - t0, props };
      }
    } catch { /* not yet */ }
    await sleep(500);
  }
  return { ok: false, outcome: 'timeout', ms: Date.now() - t0, why: `not ready within ${budgetMs / 1000} s` };
}
async function prompts(s: Started, servedWindow: number, budgetMs: number): Promise<{ results: unknown[]; timedOut: boolean; error?: string }> {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(new Error('prompt time limit')), budgetMs);
  const stopOnHalt = () => ac.abort(new Error(halted ?? 'halted'));
  void haltPromise.then(stopOnHalt);
  const results: unknown[] = [];
  try {
    const tok = await postJson(`http://127.0.0.1:${s.port}/tokenize`, { content: filler(14000) }, ac.signal);
    const tokens = (tok.tokens as number[]) ?? [];
    for (const depth of [1600, 9600]) {
      if (depth + 64 + 16 > servedWindow) { results.push({ depth, skipped: `does not fit the ${servedWindow}-token window` }); continue; }
      if (tokens.length < depth) { results.push({ depth, skipped: `only ${tokens.length} filler tokens` }); continue; }
      const t0 = Date.now();
      const r = await postJson(`http://127.0.0.1:${s.port}/completion`, { prompt: tokens.slice(0, depth), n_predict: 64, cache_prompt: false, temperature: 0, ignore_eos: true, stream: false }, ac.signal);
      const t = (r.timings ?? {}) as Record<string, number>;
      results.push({ depth, wallMs: Date.now() - t0, promptN: t.prompt_n ?? null, promptMs: t.prompt_ms ?? null, prefillTokPerSec: t.prompt_per_second ?? null, decodeN: t.predicted_n ?? null, decodeTokPerSec: t.predicted_per_second ?? null, ttftMs: t.prompt_ms ?? null });
    }
    return { results, timedOut: false };
  } catch (e) {
    return { results, timedOut: ac.signal.aborted && String((ac.signal.reason as Error)?.message).includes('time limit'), error: scrub((e as Error).message) };
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------------------------------------------ records

fs.mkdirSync(outDir, { recursive: true });
const runsFile = path.join(outDir, SI ? 'stand-in-runs.jsonl' : 'runs.jsonl');
const append = (rec: unknown) => fs.appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
const specKey = (s: { model: string; ctx: number; ctk?: string; ctv?: string; fa?: string; ub?: number }) => `${path.basename(s.model)}|${s.ctx}|${s.ctk ?? 'f16'}|${s.ctv ?? 'f16'}|${s.fa ?? 'on'}|${s.ub ?? ''}`;
const spillRef = new Map<string, { proc: number; card: number }>();
if (plan.spillReference) {
  const lines = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean) : [];
  for (const l of lines) {
    const r = JSON.parse(l) as { kind: string; session: string; outcome: string; model: { file: string }; flags: { ctx: number; ctk: string; ctv: string; fa: string; ub: number | null }; procSharedDeltaBytes: number; cardSharedDeltaBytes: number };
    if (r.kind === 'run' && ([] as string[]).concat(plan.spillReference).includes(r.session) && r.outcome === 'loaded') spillRef.set(`${r.model.file}|${r.flags.ctx}|${r.flags.ctk}|${r.flags.ctv}|${r.flags.fa}|${r.flags.ub ?? ''}`, { proc: r.procSharedDeltaBytes, card: r.cardSharedDeltaBytes });
  }
  if (!spillRef.size) { console.error(`No loaded runs of session ${plan.spillReference} in ${runsFile} to judge spills against.`); process.exit(2); }
}
function writeEnvironment(env: Record<string, unknown>): void {
  const f = path.join(outDir, SI ? 'stand-in-environment.json' : 'environment.json');
  const cur = readJson<{ about?: string; sessions: Record<string, unknown> }>(f, { sessions: {} });
  cur.about = 'One entry per measurement session (scripts/measure-estimator.mts): OS build, drivers, cards and their PCI ids, the display-ownership read, the engine build and the Vulkan devices it listed. Scrubbed of user and host names and user paths.';
  cur.sessions[plan.session] = env;
  fs.writeFileSync(f, `${JSON.stringify(cur, null, 1)}\n`);
}
function osBuild(): string {
  if (SI) return 'stand-in';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$v=Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'; \"$($v.ProductName) $($v.DisplayVersion) build $($v.CurrentBuild).$($v.UBR)\""], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  return scrub((r.stdout ?? '').trim());
}
function videoDrivers(): unknown {
  if (SI) return [];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_VideoController | ForEach-Object { [ordered]@{ name = $_.Name; driverVersion = $_.DriverVersion; driverDate = $(if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { $null }); pci = $(if ($_.PNPDeviceID -match 'VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})&SUBSYS_([0-9A-F]{8})') { \"$($Matches[1]):$($Matches[2]) subsys $($Matches[3])\" } else { $null }); adapterRamNote = 'AdapterRAM is a 32-bit field and is not recorded' } } | ConvertTo-Json -Compress"], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  try { const v = JSON.parse((r.stdout ?? '').trim()); return Array.isArray(v) ? v : [v]; } catch { return []; }
}
function nvidiaInfo(): string | null {
  if (SI) return 'stand-in';
  const r = spawnSync('nvidia-smi', ['--query-gpu=name,pci.device_id,driver_version,memory.total', '--format=csv,noheader'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  return r.status === 0 ? scrub((r.stdout ?? '').trim()) : null;
}

// ------------------------------------------------------------------------------------------------ the session

const cardOf = (s: Sample | null, luid: string): [number, number] | null => (s?.adapters?.[luid] as [number, number] | undefined) ?? null;
const procOf = (s: Sample | null, pid: number, luid: string): [number, number] => { const p = s?.procs?.find((x) => x[0] === pid && x[1] === luid); return p ? [p[2], p[3]] : [0, 0]; };

async function main(): Promise<number> {
  const deadline = setTimeout(() => { halt(`the session's ${minutes}-minute limit passed`); setTimeout(() => { endAllSync(); process.exit(3); }, 25_000).unref(); }, minutes * 60_000);
  deadline.unref();
  log(`session ${plan.session}: ${plan.runs.length} run(s) on "${plan.card.match}", cap ${minutes} min, per run ${limits.readySec}/${limits.promptSec}/${limits.runSec} s${SI ? ' (stand-in)' : ''}`);

  const foreignAtStart = foreignServers();
  if (foreignAtStart.length) { append({ kind: 'session', session: plan.session, at: new Date().toISOString(), halted: `a llama-server this runner did not start is running (PID ${foreignAtStart.join(', ')}); nothing was started` }); log('HALT: foreign llama-server at start'); return 4; }

  const display = readDisplay();
  const card = display.adapters.find((a) => a.desc.toLowerCase().includes(plan.card.match.toLowerCase()));
  if (!card) { log(`no adapter matches "${plan.card.match}"`); return 2; }
  const devices = vulkanDevices();
  if (devices.index === null) { log(`the engine lists no Vulkan device matching "${plan.card.match}": ${devices.lines.join(' / ')}`); return 2; }
  deviceIndex = devices.index;
  // with GGML_VK_VISIBLE_DEVICES the build sees only that card, as Vulkan0: confirmed before anything loads
  const { cmd, pre } = serverCommand();
  const only = spawnSync(cmd, [...pre, '--list-devices'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, GGML_VK_VISIBLE_DEVICES: String(deviceIndex) } });
  const onlyLines = `${only.stdout ?? ''}${only.stderr ?? ''}`.split(/\r?\n/).filter((l) => /^\s*Vulkan\d+:/.test(l)).map((l) => l.trim());
  if (onlyLines.length !== 1 || !onlyLines[0]!.toLowerCase().includes(plan.card.match.toLowerCase())) { log(`GGML_VK_VISIBLE_DEVICES=${deviceIndex} did not leave exactly the card: ${onlyLines.join(' / ')}`); return 2; }
  const engine = engineVersion();
  const totalMatch = /\((\d+) MiB/.exec(onlyLines[0]!), cardTotal = totalMatch ? Number(totalMatch[1]) * MIB : null;
  writeEnvironment({ at: new Date().toISOString(), os: osBuild(), node: process.version, totalRamGiB: +(os.totalmem() / GIB).toFixed(1), cpus: os.cpus()[0]?.model ?? null, videoControllers: videoDrivers(), nvidia: nvidiaInfo(), displayOwnership: display, engine, engineProgram: path.basename(cmd), vulkanDevices: devices.lines, selected: { visibleDevices: deviceIndex, as: onlyLines[0] } });
  log(`card ${card.desc} (${card.vendorId}:${card.deviceId}, LUID ${card.luid}): drives a display ${card.drivesDisplay} (${card.activeOutputs} active output(s), from ${display.source}); engine ${engine}; Vulkan device ${deviceIndex}`);

  startSampler();
  if (plan.requireNvidiaSmi || !SI) startNvidiaSmi();
  try { await waitSamples(3, 20_000); } catch (e) { halt((e as Error).message); }
  if (plan.requireNvidiaSmi) { const t0 = Date.now(); while (!nvLines && Date.now() - t0 < 10_000) await sleep(200); if (!nvLines) { halt('nvidia-smi gave no reading at the start'); } }
  if (argv.includes('--probe')) {
    // a pre-flight: every reading the session takes, and no server started
    const c = cardOf(lastSample, card.luid);
    log(`probe: card dedicated ${c ? (c[0] / GIB).toFixed(2) : '?'} GiB, shared ${c ? (c[1] / GIB).toFixed(2) : '?'} GiB; nvidia-smi ${nvUsedMiB}/${nvTotalMiB} MiB (reserved ${nvReservedMiB ?? '?'}, free ${nvFreeMiB ?? '?'}); free RAM ${(freeRamBytes() / GIB).toFixed(1)} GiB; foreign servers ${JSON.stringify(foreignServers())}; display events in the last 3 days ${JSON.stringify(displayEventsSince(Date.now() - 3 * 86_400_000))}; halted ${halted}`);
    clearTimeout(deadline);
    return halted ? 5 : 0;
  }

  let occupant: Started | null = null, occupantRecord: Record<string, unknown> | null = null, stopping = false;
  const cleanup = async () => {
    for (const [pid, p] of [...ours.entries()].filter(([, p]) => p.role === 'test' && !p.exited)) { try { await endServer(pid); } catch (e) { log((e as Error).message); } void p; }
    if (occupant && !ours.get(occupant.pid)?.exited) { try { await endServer(occupant.pid); log(`occupant PID ${occupant.pid} ended`); } catch (e) { log((e as Error).message); } }
  };

  if (plan.occupant && !halted) {
    const base = cardOf(lastSample, card.luid);
    occupant = await startServer('occupant', plan.occupant);
    const ready = await waitReady(occupant, limits.readySec * 1000);
    await waitSamples(2, 10_000).catch(() => null);
    const held = cardOf(lastSample, card.luid);
    occupantRecord = { model: path.basename(plan.occupant.model), ctx: plan.occupant.ctx, ctk: plan.occupant.ctk ?? 'f16', ctv: plan.occupant.ctv ?? 'f16', ready: ready.ok, readyMs: ready.ms, cardBefore: base, cardWithOccupant: held, freeAfterBytes: held && cardTotal ? cardTotal - held[0] : null, memLines: occupant.memLines };
    if (!ready.ok) { halt(`the occupant did not become ready: ${ready.why}`); }
    else {
      log(`occupant PID ${occupant.pid} ready, card dedicated ${(held![0] / GIB).toFixed(2)} GiB`);
      void occupant.exit.then((code) => { if (!halted && !stopping) halt(`the occupant (PID ${occupant!.pid}) ended by itself (code ${code})`); });
    }
  }
  let failuresInRow = 0;
  const spilledLadders = new Set<string>();
  for (const spec of plan.runs) {
    if (halted) break;
    const at = new Date().toISOString(), facts = await modelFacts(spec.model);
    const rec: Record<string, unknown> = { kind: 'run', session: plan.session, group: plan.group, condition: plan.condition ?? null, id: spec.id, ladder: spec.ladder ?? null, at,
      card: { name: card.desc, pci: `${card.vendorId}:${card.deviceId}`, luid: card.luid, drivesDisplay: card.drivesDisplay, activeOutputs: card.activeOutputs, displaySource: display.source },
      backend: plan.backend, engine, model: { file: facts.file, bytes: facts.bytes, architecture: facts.architecture, layers: facts.layers, kvHeads: facts.kvHeads, keyLength: facts.keyLength, valueLength: facts.valueLength, contextLength: facts.contextLength, extra: facts.extra },
      flags: { ctx: spec.ctx, ngl: 999, np: 1, ctk: spec.ctk ?? 'f16', ctv: spec.ctv ?? 'f16', fa: spec.fa ?? 'on', ub: spec.ub ?? null, b: spec.b ?? null, mmap: 'default', fit: 'default (on)', logVerbosity: plan.logVerbosity ?? null, extra: spec.extra ?? [] },
      estimatorKvBytes: estimatorKv(facts, spec.ctx, spec.ctk, spec.ctv), occupant: occupantRecord ? { model: occupantRecord.model, ctx: occupantRecord.ctx } : null };
    if (spec.ladder && spilledLadders.has(spec.ladder)) { append({ ...rec, outcome: 'skipped', why: `its ladder (${spec.ladder}) spilled at a shorter window` }); log(`${spec.id}: skipped, ladder spilled`); continue; }

    // baseline: two fresh samples, our servers' count checked again
    if (liveServers().some(([, p]) => p.role === 'test')) { halt('a test server of ours is still alive before the next run'); break; }
    let baseSample: Sample;
    try { baseSample = await waitSamples(2, 10_000); } catch (e) { halt((e as Error).message); break; }
    const base = cardOf(baseSample, card.luid) ?? [0, 0];
    const freeRam = freeRamBytes();
    const ownDisplay = readDisplay().adapters.find((a) => a.luid === card.luid);
    rec.concurrentLoad = concurrentLoad();
    Object.assign(rec, { baseline: { cardDedicated: base[0], cardShared: base[1], freeRamBytes: freeRam, nvidiaUsedMiB: nvUsedMiB, nvidiaTotalMiB: nvTotalMiB, nvidiaReservedMiB: nvReservedMiB, nvidiaFreeMiB: nvFreeMiB, drivesDisplay: ownDisplay?.drivesDisplay ?? null, activeOutputs: ownDisplay?.activeOutputs ?? null } });
    const totalCard = cardTotal;
    rec.cardTotalBytes = totalCard;
    if (spec.guardOvercommit && plan.maxOvercommitGiB != null && totalCard && rec.estimatorKvBytes != null) {
      const need = facts.bytes + (rec.estimatorKvBytes as number), free = totalCard - base[0];
      if (need - free > plan.maxOvercommitGiB * GIB) { append({ ...rec, outcome: 'skipped', why: `file bytes plus the estimator's KV (${(need / GIB).toFixed(1)} GiB) exceed the card's free memory (${(free / GIB).toFixed(1)} GiB) by more than ${plan.maxOvercommitGiB} GiB` }); log(`${spec.id}: skipped (overcommit guard)`); continue; }
    }

    const runT0 = Date.now();
    let s: Started;
    try { s = await startServer('test', spec); } catch (e) { if (!halted) halt((e as Error).message); append({ ...rec, outcome: 'refused', why: scrub((e as Error).message) }); break; }
    const samples: Array<[number, number, number, number, number, number | null, number]> = [];
    let peak = { cardDed: 0, cardShr: 0, procDed: 0, procShr: 0, nv: 0 }, firstProcShr: number | null = null;
    const runTimer = setTimeout(() => { if (!ours.get(s.pid)?.exited) { log(`${spec.id}: the ${limits.runSec}-s run limit passed; ending it`); forceEnd(s.pid); } }, limits.runSec * 1000);
    const onSample = (smp: Sample) => {
      const c = cardOf(smp, card.luid) ?? [0, 0], p = procOf(smp, s.pid, card.luid);
      samples.push([smp.at - runT0, c[0], c[1], p[0], p[1], nvUsedMiB, Math.round(freeRamBytes() / MIB)]);
      if (p[0] || p[1]) firstProcShr ??= p[1];
      peak = { cardDed: Math.max(peak.cardDed, c[0]), cardShr: Math.max(peak.cardShr, c[1]), procDed: Math.max(peak.procDed, p[0]), procShr: Math.max(peak.procShr, p[1]), nv: Math.max(peak.nv, nvUsedMiB ?? 0) };
      if (p[1] > limits.maxProcSharedGiB * GIB) halt(`the server's own shared GPU memory reached ${(p[1] / GIB).toFixed(2)} GiB (above ${limits.maxProcSharedGiB} GiB)`);
      if (occupant) { const o = procOf(smp, occupant.pid, card.luid); if (o[1] > limits.maxProcSharedGiB * GIB) halt(`the occupant's own shared GPU memory reached ${(o[1] / GIB).toFixed(2)} GiB (above ${limits.maxProcSharedGiB} GiB)`); }
    };
    sampleListeners.add(onSample);
    const ready = await waitReady(s, limits.readySec * 1000);
    let servedWindow: number | null = null, prompt: Awaited<ReturnType<typeof prompts>> | null = null;
    if (ready.ok) {
      const dgs = (ready.props.default_generation_settings ?? {}) as Record<string, unknown>;
      servedWindow = Number(dgs.n_ctx ?? ready.props.n_ctx ?? NaN) || null;
      log(`${spec.id}: ready in ${(ready.ms / 1000).toFixed(1)} s, served window ${servedWindow}`);
      const left = Math.max(1000, Math.min(limits.promptSec * 1000, limits.runSec * 1000 - (Date.now() - runT0) - 10_000));
      if (!halted) prompt = await prompts(s, servedWindow ?? spec.ctx, left);
      await sleep(1200); // one more sample after the prompts
    }
    sampleListeners.delete(onSample);
    clearTimeout(runTimer);
    const ended = await endServer(s.pid).catch((e) => ({ method: `not confirmed: ${(e as Error).message}`, endedMs: -1 }));
    if (ended.endedMs < 0) halt(`the server PID ${s.pid} could not be confirmed ended`);
    // the card's memory back within the slack of its baseline
    const t0 = Date.now(); let back: [number, number] | null = null, returned = false;
    while (Date.now() - t0 < limits.baselineWaitSec * 1000) { await sleep(1000); back = cardOf(lastSample, card.luid); if (back && Math.abs(back[0] - base[0]) <= limits.baselineSlackMiB * MIB) { returned = true; break; } }
    const events = displayEventsSince(sessionStart);
    const offload = s.memLines.map((l) => /offloaded (\d+)\/(\d+) layers to GPU/i.exec(l)).find(Boolean);
    const layersOff = offload ? Number(offload[1]) < Number(offload[2]) : null;
    const procShrDelta = peak.procShr - (firstProcShr ?? 0), cardShrDelta = peak.cardShr - base[1];
    // the shared memory a run uses grows with its window even on an empty headless card (host-visible buffers: about
    // 100 MiB at 32K to 291 MiB at 192K, ~1,024 B/token in A1 & A3c on Windows + Vulkan), so with a reference session
    // the rise is judged against the same model, window and flags there; without one, against spillMiB + ctx * slope
    // on Windows + Vulkan (and spillMiB alone outside that measured scope).
    const ref = spillRef.get(specKey(spec));
    const overRef = ref ? Math.max(procShrDelta - ref.proc, cardShrDelta - ref.card) : null;
    const useWindowSlope = process.platform === 'win32' && plan.backend === 'vulkan';
    const slopeBytesPerToken = useWindowSlope ? SPILL_SHARED_BYTES_PER_TOKEN : 0;
    const spillThresholdBytes = limits.spillMiB * MIB + spec.ctx * slopeBytesPerToken;
    const literalSpill = procShrDelta > spillThresholdBytes || cardShrDelta > spillThresholdBytes;
    const spilled = (ref ? overRef! > limits.spillMiB * MIB : literalSpill) || layersOff === true;
    const slopeScope = 'windows-vulkan';
    rec.spillBasis = ref
      ? { reference: plan.spillReference, refProcSharedDelta: ref.proc, refCardSharedDelta: ref.card, overReferenceBytes: overRef, spillThresholdBytes, slopeBytesPerToken, slopeScope, literalOverThreshold: literalSpill }
      : { reference: null, spillThresholdBytes, slopeBytesPerToken, slopeScope, literalOverThreshold: literalSpill };
    const outcome = ready.ok ? (prompt?.timedOut ? 'timeout' : prompt?.error ? 'error' : 'loaded') : ready.outcome;
    Object.assign(rec, {
      outcome, why: ready.ok ? (prompt?.error ?? null) : ready.why, loadSeconds: +(ready.ms / 1000).toFixed(1), servedWindow, prompts: prompt?.results ?? [],
      peak: { cardDedicated: peak.cardDed, cardShared: peak.cardShr, procDedicated: peak.procDed, procShared: peak.procShr, nvidiaUsedMiB: peak.nv || null },
      modelDedicatedBytes: peak.cardDed - base[0], cardSharedDeltaBytes: cardShrDelta, procSharedDeltaBytes: procShrDelta,
      offloadedLayers: offload ? `${offload[1]}/${offload[2]}` : null, spilled, deviceLost: s.deviceLost,
      residualBytes: rec.estimatorKvBytes != null ? peak.cardDed - base[0] - facts.bytes - (rec.estimatorKvBytes as number) : null,
      ended, memoryReturned: returned, cardAfter: back, displayEvents: events, samples, sampleColumns: ['msSinceRunStart', 'cardDedicated', 'cardShared', 'procDedicated', 'procShared', 'nvidiaUsedMiB', 'freeRamMiB'],
      serverMemoryLines: s.memLines, serverTail: s.lines.slice(-40), seconds: +((Date.now() - runT0) / 1000).toFixed(1),
    });
    append(rec);
    log(`${spec.id}: ${outcome}, model dedicated ${((peak.cardDed - base[0]) / GIB).toFixed(2)} GiB (card peak ${(peak.cardDed / GIB).toFixed(2)}), shared +${(Math.max(procShrDelta, cardShrDelta) / MIB).toFixed(0)} MiB, spilled ${spilled}, ${ended.method}, back to baseline ${returned}, ${rec.seconds} s`);
    if (!returned) halt(`the card's memory was ${back ? ((back[0] - base[0]) / MIB).toFixed(0) : '?'} MiB from its baseline ${limits.baselineWaitSec} s after the server ended (more than ${limits.baselineSlackMiB} MiB)`);
    if (plan.haltOnDisplayEvent && events.length) halt(`a display-driver event was logged during the session: ${events[0]!.provider} ${events[0]!.id} ${events[0]!.message.slice(0, 120)}`);
    if (s.deviceLost && plan.requireNvidiaSmi) halt('the server reported a device or driver error');
    if (outcome === 'loaded') failuresInRow = 0;
    else if (['oom', 'error', 'timeout'].includes(outcome)) { failuresInRow++; if (failuresInRow >= limits.consecutiveFailures) halt(`${failuresInRow} runs in a row failed to load or timed out`); }
    if (spilled && plan.stopLadderOnSpill && spec.ladder) { spilledLadders.add(spec.ladder); log(`${spec.ladder}: spilled at ${spec.ctx}; the rest of its ladder is skipped`); }
  }
  stopping = true;
  await cleanup();
  await sleep(500);
  const left = liveServers();
  append({ kind: 'session', session: plan.session, at: new Date().toISOString(), seconds: +((Date.now() - sessionStart) / 1000).toFixed(1), halted, occupant: occupantRecord, serversLeftAlive: left.map(([pid]) => pid), foreignServersAtEnd: foreignServers() });
  log(`session done in ${((Date.now() - sessionStart) / 1000).toFixed(0)} s${halted ? `, HALTED: ${halted}` : ''}; servers of ours left alive: ${left.length}`);
  clearTimeout(deadline);
  return halted ? 5 : 0;
}

const code = await main().catch((e) => { log(`failed: ${(e as Error).stack ?? e}`); return 1; });
endAllSync();
process.exit(code);

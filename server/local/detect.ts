import fs from 'node:fs';
import path from 'node:path';
import { quantFromName, parseParameterCount } from '../../shared/local-hardware.js';
import type { BackendKind, BackendOrigin, BackendPort, BackendRow, DetectedModel, DetectionReport, DockerContainer, WslDistro } from '../../shared/local-backends.js';
import { BACKENDS, DEFAULT_PORTS, expandPlace, type BackendSpec } from './backends.js';
import { findTool, runOffThread, type RunCommand } from './hardware.js';
import { pipeExists as realPipeExists } from './servers.js';
import type { LocalEndpointConfig } from './endpoints.js';
import type { ManagedProgram } from '../../shared/local-engines.js';

/**
 * Backend detection (upgrade plan 4.2, 2026-11-10; docs/research/local-backends-windows.md §5, Stage A). For each
 * backend in the catalog: installed or not and where, running or not and on which port, native, in WSL or in Docker
 * when that can be told read-only, and the models it lists when it runs.
 *
 * What it does, and nothing more:
 * - Files: PATH and the catalog's usual install places, checked for existence. Nothing is opened.
 * - Commands, one at a time, each on a worker thread with a time limit: `tasklist` (process names and PIDs),
 *   `netstat -ano` (which PID holds a port, and on which address), `wsl.exe -l -v` when wsl.exe exists (it lists; it
 *   does not start a distribution, and nothing is ever run inside one), `docker ps` only when Docker's engine pipe
 *   already exists (Docker Desktop is never started to look). A tool that is not there is "not present".
 * - HTTP: GET only, to loopback addresses only (127.0.0.1), 3 seconds each, one request at a time, redirects never
 *   followed. The only other hosts it may ask are those already in the user's configured endpoints (data/config.json,
 *   which today accepts loopback only). No key is sent: a server that asks for one is shown as asking.
 * - Runs only when asked (the System panel opening, or Check again), one pass at a time, kept five minutes.
 * - The builds Agentic OS installed (cockpit plan C4, engines.ts) are added to their backend's row each time a report is
 *   given (withManaged), from engines.json as it is then: offered to the profile form as programs, labelled as installed by
 *   Agentic OS. The profiles' own program check takes them by its usual rule (the backend's own binary name).
 */

export const DETECT_KEEP_MS = 5 * 60_000;
const PROBE_MS = 3_000, PASS_MS = 45_000, CMD_MS = 10_000, BODY_MAX = 1_000_000;
const DOCKER_PIPES = ['docker_engine', 'dockerDesktopLinuxEngine'];

export interface DetectDeps {
  run: RunCommand;
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (file: string) => boolean;
  listDir: (dir: string) => string[];
  pipeExists: (name: string) => boolean;
  endpoints: () => readonly LocalEndpointConfig[];
  now: () => number;
  probeMs: number;
  passMs: number;
  /** cockpit plan C4: the builds Agentic OS installed (engines.json), read each time a report is given, never cached. */
  managed: () => readonly ManagedProgram[];
}

const defaults = (): DetectDeps => ({
  run: runOffThread, fetch: (input, init) => fetch(input, init), platform: process.platform, env: process.env,
  exists: (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } },
  listDir: (d) => { try { return fs.readdirSync(d); } catch { return []; } },
  pipeExists: realPipeExists, endpoints: () => [], now: Date.now, probeMs: PROBE_MS, passMs: PASS_MS, managed: () => [],
});

/** A report with the builds Agentic OS installed (cockpit plan C4) added to their backend's row: offered as programs, and
 * the row counts as installed. Read fresh each time, so an install or a Remove shows without a new detection. */
export function withManaged(report: DetectionReport, managed: readonly ManagedProgram[]): DetectionReport {
  if (!managed.length) return report;
  return { ...report, backends: report.backends.map(b => {
    const mine = managed.filter(m => m.kind === b.kind).map(m => ({ path: m.path, label: m.label }));
    return mine.length ? { ...b, managed: mine, installed: true } : b;
  }) };
}

// ------------------------------------------------------------------------------------------------------------ parsers

/** tasklist /FO CSV /NH: "Image Name","PID",… per line. */
export function parseTasklist(stdout: string): Array<{ name: string; pid: number }> {
  const out: Array<{ name: string; pid: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m) out.push({ name: m[1] ?? '', pid: Number(m[2]) });
  }
  return out;
}

/** netstat -ano: TCP listeners (foreign address 0.0.0.0:0 or [::]:0; the state word is translated, so it is not read). */
export function parseNetstat(stdout: string): Array<{ address: string; port: number; pid: number }> {
  const out: Array<{ address: string; port: number; pid: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || f[0] !== 'TCP' || !/^(0\.0\.0\.0|\[::\]):0$/.test(f[2] ?? '')) continue;
    const local = f[1] ?? '', i = local.lastIndexOf(':'), pid = Number(f[f.length - 1]);
    if (i < 0 || !Number.isInteger(pid)) continue;
    out.push({ address: local.slice(0, i), port: Number(local.slice(i + 1)), pid });
  }
  return out;
}

/** wsl.exe -l -v (which prints UTF-16, read here as UTF-8 with NULs between letters): name, state, version, default. */
export function parseWslList(stdout: string): WslDistro[] {
  const out: WslDistro[] = [];
  for (const line of stdout.replace(/\0/g, '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*(\*)?\s*(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (m) out.push({ name: (m[2] ?? '').slice(0, 80), state: (m[3] ?? '').slice(0, 40), version: Number(m[4]), isDefault: !!m[1] });
  }
  return out;
}

/** docker ps --format "{{json .}}": one JSON object per line; Ports like "0.0.0.0:8080->8080/tcp, [::]:8080->8080/tcp". */
export function parseDockerPs(stdout: string): DockerContainer[] {
  const out: DockerContainer[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    let v: Record<string, unknown>;
    try { v = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!v || typeof v !== 'object') continue;
    const ports: DockerContainer['ports'] = [];
    for (const seg of String(v.Ports ?? '').split(/,\s*/)) {
      const m = /^(.*):(\d+)(?:-\d+)?->(\d+)(?:-\d+)?\/tcp$/.exec(seg.trim());
      if (m) ports.push({ hostIp: (m[1] ?? '').replace(/^\[|\]$/g, ''), hostPort: Number(m[2]), containerPort: Number(m[3]) });
    }
    out.push({ name: String(v.Names ?? '').slice(0, 120), image: String(v.Image ?? '').slice(0, 200), state: String(v.State ?? v.Status ?? '').slice(0, 60), ports });
  }
  return out;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const isLoopback = (host: string): boolean => LOOPBACK.has(host.toLowerCase());

/** Loopback only, unless the host is already in the user's configured endpoints. */
export function probeAllowed(host: string, configuredHosts: ReadonlySet<string>): boolean {
  return isLoopback(host) || configuredHosts.has(host.toLowerCase());
}

const cleanId = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 200 && ![...v].some(ch => ch.charCodeAt(0) < 32) ? v : undefined);
const posNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 64) : []);

/** An OpenAI model list (llama.cpp meta.size, n_params, n_ctx_train; Strata meta.n_ctx and status; vLLM max_model_len). */
export function modelsFromOpenAI(json: unknown, kind: BackendKind, servedWindow?: number): DetectedModel[] {
  const out: DetectedModel[] = [];
  for (const raw of list(rec(json).data)) {
    const m = rec(raw), id = cleanId(m.id), meta = rec(m.meta);
    if (!id) continue;
    const model: DetectedModel = { id };
    const quant = quantFromName(id); if (quant) model.quantization = quant;
    if (kind === 'llama-cpp') {
      const size = posNum(meta.size), params = posNum(meta.n_params), train = posNum(meta.n_ctx_train);
      if (size) model.sizeBytes = size; if (params) model.parameters = params; if (train) model.contextMax = train;
      if (servedWindow) model.contextServed = servedWindow;
      model.loaded = true;
    } else if (kind === 'strata') {
      const ctx = posNum(meta.n_ctx); if (ctx) model.contextServed = ctx;
      const status = rec(m.status).value; if (typeof status === 'string') model.loaded = status === 'loaded';
    } else if (kind === 'vllm') {
      const len = posNum(m.max_model_len); if (len) model.contextServed = len;
      model.loaded = true;
    }
    out.push(model);
  }
  return out;
}

/** Ollama: GET /api/tags (name, size on disk, quantisation, parameter size, remote_host) and GET /api/ps (what is loaded). */
export function modelsFromOllama(tags: unknown, ps: unknown): DetectedModel[] {
  const loaded = new Map<string, number | undefined>();
  for (const raw of list(rec(ps).models)) { const m = rec(raw), name = cleanId(m.name) ?? cleanId(m.model); if (name) loaded.set(name, posNum(m.context_length)); }
  const out: DetectedModel[] = [];
  for (const raw of list(rec(tags).models)) {
    const m = rec(raw), id = cleanId(m.name) ?? cleanId(m.model), d = rec(m.details);
    if (!id) continue;
    const model: DetectedModel = { id, loaded: loaded.has(id) };
    const size = posNum(m.size); if (size) model.sizeBytes = size;
    const quant = typeof d.quantization_level === 'string' ? d.quantization_level.toUpperCase().slice(0, 20) : quantFromName(id); if (quant) model.quantization = quant;
    const params = parseParameterCount(d.parameter_size); if (params) model.parameters = params;
    const served = loaded.get(id); if (served) model.contextServed = served;
    if (m.remote_host || m.remote_model) model.remote = true;
    out.push(model);
  }
  return out;
}

/** LM Studio 0.4+: GET /api/v1/models (key, size_bytes, quantization as text or { name }, max_context_length, loaded_instances). */
export function modelsFromLmStudio(json: unknown): DetectedModel[] {
  const out: DetectedModel[] = [];
  for (const raw of list(rec(json).models)) {
    const m = rec(raw), id = cleanId(m.key) ?? cleanId(m.id);
    if (!id || (typeof m.type === 'string' && m.type !== 'llm' && m.type !== 'vlm')) continue;
    const model: DetectedModel = { id };
    const size = posNum(m.size_bytes); if (size) model.sizeBytes = size;
    const q = typeof m.quantization === 'string' ? m.quantization : rec(m.quantization).name;
    const quant = typeof q === 'string' && q ? q.toUpperCase().slice(0, 20) : quantFromName(id); if (quant) model.quantization = quant;
    const max = posNum(m.max_context_length); if (max) model.contextMax = max;
    const instances = list(m.loaded_instances);
    model.loaded = instances.length > 0;
    const served = posNum(rec(rec(instances[0]).config).context_length); if (served) model.contextServed = served;
    out.push(model);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------ probing

export type Answer = { kind: 'refused' } | { kind: 'timeout' } | { kind: 'redirect'; status: number } | { kind: 'http'; status: number; json?: unknown };

/** One GET with a time limit, never following a redirect (a local server could point it at another host). */
export async function getOnce(f: typeof fetch, url: string, ms: number): Promise<Answer> {
  const signal = AbortSignal.timeout(ms);
  let r: Response;
  try { r = await f(url, { method: 'GET', redirect: 'manual', signal, headers: { accept: 'application/json' } }); }
  catch { return signal.aborted ? { kind: 'timeout' } : { kind: 'refused' }; }
  if (r.status >= 300 && r.status < 400) { await r.body?.cancel().catch(() => undefined); return { kind: 'redirect', status: r.status }; }
  let text = '';
  try { text = await r.text(); } catch { /* a body that broke off counts as none */ }
  let json: unknown;
  if (text && text.length <= BODY_MAX) { try { json = JSON.parse(text); } catch { /* not JSON */ } }
  return { kind: 'http', status: r.status, ...(json !== undefined ? { json } : {}) };
}

const okJson = (a: Answer | undefined): Record<string, unknown> | undefined => (a?.kind === 'http' && a.status >= 200 && a.status < 300 && a.json && typeof a.json === 'object' ? a.json as Record<string, unknown> : undefined);

export interface Identified { answering: boolean; kind: BackendKind | 'hermes' | null; asksForKey: boolean; result: string; models: DetectedModel[]; modelsError?: string }

/**
 * Which backend answers on a port, by what it says (research §5's fingerprints): Strata's /health names it; llama.cpp's
 * model list says owned_by "llamacpp"; vLLM gives max_model_len or /version; Ollama answers /api/tags; LM Studio
 * /api/v1/models; anything else with an OpenAI model list is "any OpenAI-compatible server". Hermes Agent is an agent,
 * not a model server, and is left out. The process holding the port settles a server that says nothing about itself.
 */
export async function identify(get: (route: string) => Promise<Answer>, ownerKind?: BackendKind): Promise<Identified> {
  const v1 = await get('/v1/models');
  if (v1.kind === 'refused') return { answering: false, kind: null, asksForKey: false, result: 'nothing listening', models: [] };
  if (v1.kind === 'timeout') return { answering: false, kind: null, asksForKey: false, result: 'listening, but no answer within the time limit', models: [] };
  const asksForKey = v1.kind === 'http' && (v1.status === 401 || v1.status === 403);
  const health = okJson(await get('/health')), models = okJson(v1), data = list(models?.data).map(rec);
  let kind: Identified['kind'] = null, tags: Record<string, unknown> | undefined, lms: Record<string, unknown> | undefined;
  if (health?.service === 'strata') kind = 'strata';
  else if (health?.platform === 'hermes-agent') kind = 'hermes';
  else if (data.some(m => m.owned_by === 'llamacpp')) kind = 'llama-cpp';
  else if (data.some(m => m.owned_by === 'vllm' || posNum(m.max_model_len))) kind = 'vllm';
  else if ((tags = okJson(await get('/api/tags'))) && Array.isArray(tags.models)) kind = 'ollama';
  else if ((lms = okJson(await get('/api/v1/models'))) && Array.isArray(lms.models)) kind = 'lm-studio';
  else if (typeof okJson(await get('/version'))?.version === 'string' && !asksForKey) kind = 'vllm';
  else if (Array.isArray(models?.data) || asksForKey) kind = ownerKind ?? 'openai';
  if (kind === 'openai' && ownerKind) kind = ownerKind;
  if (kind === null) return { answering: true, kind: null, asksForKey, result: v1.kind === 'redirect' ? `answered with a redirect (${v1.status}), not followed` : 'answers, but not as a model server', models: [] };
  if (kind === 'hermes') return { answering: true, kind, asksForKey, result: 'Hermes Agent: an agent, not a model server', models: [] };
  // the models, from what was already read plus at most two more GETs
  let list2: DetectedModel[] = [], modelsError: string | undefined;
  try {
    if (kind === 'ollama') list2 = modelsFromOllama(tags, okJson(await get('/api/ps')));
    else if (kind === 'lm-studio') list2 = modelsFromLmStudio(lms);
    else if (models) list2 = modelsFromOpenAI(models, kind, kind === 'llama-cpp' ? posNum(rec(okJson(await get('/props'))?.default_generation_settings).n_ctx) : undefined);
  } catch (error) { modelsError = (error as Error).message.slice(0, 200); }
  if (asksForKey && !list2.length) modelsError = 'It asks for its key, which Lattice Aspect does not send here, so its models are not listed.';
  return { answering: true, kind, asksForKey, result: `answers as ${kind}${asksForKey ? ', asks for its key' : ''}`, models: list2, ...(modelsError ? { modelsError } : {}) };
}

/** Where the server on a port runs: the container that publishes it, the process that holds it, or an inference. */
export function originOf(port: number, inputs: { listeners: Array<{ address: string; port: number; pid: number }> | null; processes: Array<{ name: string; pid: number }>; containers: DockerContainer[]; distros: WslDistro[] }): { origin: BackendOrigin; detail: string; reachable?: boolean } {
  const any = (a: string) => a === '0.0.0.0' || a === '[::]' || a === '::' || a === '';
  const c = inputs.containers.find(x => x.ports.some(p => p.hostPort === port));
  if (c) return { origin: 'docker', detail: `container ${c.name} (${c.image})`, reachable: c.ports.some(p => p.hostPort === port && any(p.hostIp)) };
  if (!inputs.listeners) return { origin: 'unknown', detail: 'netstat could not be read, so the process holding the port is unknown' };
  const held = inputs.listeners.filter(l => l.port === port), reachable = held.some(l => any(l.address));
  const owner = held.length ? inputs.processes.find(p => p.pid === held[0]!.pid) : undefined;
  if (owner && /^com\.docker\.|^docker|vpnkit/i.test(owner.name)) return { origin: 'docker', detail: `held by ${owner.name} (Docker Desktop)`, reachable };
  if (owner && /^wslrelay\.exe$/i.test(owner.name)) return { origin: 'wsl', detail: 'held by wslrelay.exe (WSL\'s port forwarding)', reachable };
  if (owner) return { origin: 'native', detail: `${owner.name} (PID ${owner.pid})`, reachable };
  if (held.length) return { origin: 'unknown', detail: `held by PID ${held[0]!.pid}, whose name was not listed`, reachable };
  if (inputs.distros.some(d => /running/i.test(d.state))) return { origin: 'wsl', detail: 'inferred: no Windows process holds the port and a WSL distribution is running' };
  return { origin: 'unknown', detail: 'no Windows process was seen holding the port' };
}

// ------------------------------------------------------------------------------------------------------------ the pass

/** Where a backend is installed: its binaries on PATH, its usual places, and its versioned folders. Existence only. */
export function findInstalls(spec: BackendSpec, deps: Pick<DetectDeps, 'env' | 'exists' | 'listDir'>): string[] {
  const found = new Set<string>();
  for (const b of spec.binaries) for (const dir of (deps.env.PATH ?? deps.env.Path ?? '').split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    const f = path.win32.join(dir, b);
    if (deps.exists(f)) found.add(f);
  }
  for (const p of spec.places) { const f = expandPlace(p, deps.env); if (f && deps.exists(f)) found.add(f); }
  for (const n of spec.nested) {
    const dir = expandPlace(n.dir, deps.env);
    if (!dir) continue;
    for (const sub of deps.listDir(dir).filter(s => s.toLowerCase().startsWith(n.prefix.toLowerCase())).slice(0, 20)) {
      const f = path.win32.join(dir, sub, n.file);
      if (deps.exists(f)) found.add(f);
    }
  }
  return [...found].slice(0, 6);
}

const portOf = (u: URL) => Number(u.port || (u.protocol === 'https:' ? 443 : 80));

/** One detection pass. Every command and request runs in turn; the whole pass stops asking after passMs. */
export async function detectBackends(partial: Partial<DetectDeps> = {}): Promise<DetectionReport> {
  const deps = { ...defaults(), ...partial }, started = deps.now(), notes: string[] = [], windows = deps.platform === 'win32';
  const sys32 = path.win32.join(deps.env.SystemRoot ?? deps.env.windir ?? 'C:\\Windows', 'System32');
  const cmd = async (file: string, args: string[]) => deps.run(file, args, CMD_MS);

  // processes and listeners
  let processes: Array<{ name: string; pid: number }> = [], listeners: Array<{ address: string; port: number; pid: number }> | null = null;
  if (windows) {
    const tl = deps.exists(path.win32.join(sys32, 'tasklist.exe')) ? await cmd(path.win32.join(sys32, 'tasklist.exe'), ['/FO', 'CSV', '/NH']) : undefined;
    if (tl?.ok) processes = parseTasklist(tl.stdout); else notes.push('tasklist could not be read, so running programs are known only by their ports.');
    const ns = deps.exists(path.win32.join(sys32, 'NETSTAT.EXE')) || deps.exists(path.win32.join(sys32, 'netstat.exe')) ? await cmd(path.win32.join(sys32, 'netstat.exe'), ['-ano']) : undefined;
    if (ns?.ok) listeners = parseNetstat(ns.stdout); else notes.push('netstat could not be read, so where a server runs may be unknown.');
  }
  // WSL: listed, never entered
  const wsl: DetectionReport['wsl'] = { present: false, distros: [] };
  const wslExe = path.win32.join(sys32, 'wsl.exe');
  if (windows && deps.exists(wslExe)) {
    const r = await cmd(wslExe, ['-l', '-v']);
    wsl.distros = parseWslList(r.stdout);
    wsl.present = wsl.distros.length > 0;
    if (!wsl.present) wsl.note = r.timedOut ? 'wsl.exe did not answer in time.' : 'WSL has no distributions installed.';
  } else wsl.note = 'WSL is not present.';
  // Docker: only when its engine is already up
  const docker: DetectionReport['docker'] = { present: false, engineRunning: false, containers: [] };
  const dockerCli = windows ? findTool('docker.exe', deps) ?? [expandPlace('%ProgramFiles%\\Docker\\Docker\\resources\\bin\\docker.exe', deps.env), expandPlace('%LOCALAPPDATA%\\Programs\\DockerDesktop\\resources\\bin\\docker.exe', deps.env)].find(f => f && deps.exists(f)) : undefined;
  docker.present = !!dockerCli;
  docker.engineRunning = windows && DOCKER_PIPES.some(p => deps.pipeExists(p));
  if (dockerCli && docker.engineRunning) {
    const r = await cmd(dockerCli, ['ps', '--no-trunc', '--format', '{{json .}}']);
    if (r.ok) docker.containers = parseDockerPs(r.stdout); else docker.note = r.timedOut ? 'docker ps did not answer in time.' : 'docker ps failed.';
  } else docker.note = !dockerCli ? 'Docker is not present.' : 'Docker\'s engine is not running; it was not started to look.';

  // the addresses to ask: the catalog's default ports on 127.0.0.1, and the configured endpoints
  const configured = deps.endpoints(), configuredHosts = new Set<string>();
  const targets: Array<{ host: string; port: number; from: string; endpoint?: { id: string; label: string } }> = [];
  for (const e of configured) {
    let u: URL; try { u = new URL(e.baseUrl); } catch { continue; }
    configuredHosts.add(u.hostname.toLowerCase());
    if (!targets.some(t => t.host === u.hostname && t.port === portOf(u))) targets.push({ host: u.hostname, port: portOf(u), from: `configured: ${e.label}`, endpoint: { id: e.id, label: e.label } });
  }
  for (const port of DEFAULT_PORTS) if (!targets.some(t => isLoopback(t.host) && t.port === port)) targets.push({ host: '127.0.0.1', port, from: `default port of ${BACKENDS.filter(b => b.ports.includes(port)).map(b => b.label).join(', ')}` });

  const probed: DetectionReport['probed'] = [], found = new Map<BackendKind, BackendPort[]>(), seenConfigured: DetectionReport['configured'] = [];
  for (const t of targets) {
    if (!probeAllowed(t.host, configuredHosts)) { probed.push({ host: t.host, port: t.port, from: t.from, result: 'not asked: not a loopback address' }); continue; }
    if (deps.now() - started > deps.passMs) { probed.push({ host: t.host, port: t.port, from: t.from, result: 'not asked: the check ran out of time' }); continue; }
    const host = t.host.includes(':') && !t.host.startsWith('[') ? `[${t.host}]` : t.host, base = `http://${host}:${t.port}`;
    const holder = listeners?.find(l => l.port === t.port), owner = holder ? processes.find(p => p.pid === holder.pid) : undefined;
    const ownerKind = owner ? BACKENDS.find(b => b.processes.some(n => n.toLowerCase() === owner.name.toLowerCase()))?.kind : undefined;
    const id = await identify(route => getOnce(deps.fetch, `${base}${route}`, deps.probeMs), ownerKind);
    probed.push({ host: t.host, port: t.port, from: t.from, result: id.result });
    if (id.kind === 'hermes') notes.push(`${t.host}:${t.port} is Hermes Agent, an agent rather than a model server; it is left out.`);
    if (!id.answering || !id.kind || id.kind === 'hermes') { if (t.endpoint) seenConfigured.push({ ...t.endpoint, host: `${t.host}:${t.port}`, answering: id.answering }); continue; }
    const where = originOf(t.port, { listeners, processes, containers: docker.containers, distros: wsl.distros });
    const port: BackendPort = { host: t.host, port: t.port, origin: where.origin, originDetail: where.detail, ...(where.reachable ? { reachableFromNetwork: true } : {}), ...(id.asksForKey ? { asksForKey: true } : {}), ...(t.endpoint ? { endpoint: t.endpoint } : {}), models: id.models, ...(id.modelsError ? { modelsError: id.modelsError } : {}) };
    found.set(id.kind, [...(found.get(id.kind) ?? []), port]);
  }

  const backends: BackendRow[] = BACKENDS.map(spec => {
    const where = windows ? findInstalls(spec, deps) : [];
    if (spec.image) for (const c of docker.containers.filter(x => spec.image!.test(x.image))) where.push(`Docker container ${c.name} (${c.image}, ${c.state || 'state unknown'})`);
    const procs = processes.filter(p => spec.processes.some(n => n.toLowerCase() === p.name.toLowerCase())).slice(0, 8);
    const ports = found.get(spec.kind) ?? [];
    const installed = where.length || procs.length || ports.length ? true : spec.kind === 'vllm' || spec.kind === 'openai' ? null : false;
    const note = spec.note ?? (procs.length && !where.length ? 'Running from a folder not among the usual places.' : undefined);
    return { kind: spec.kind, label: spec.label, role: spec.role, installed, where, running: procs.length > 0 || ports.length > 0, processes: procs, ports, install: spec.install, ...(note ? { note } : {}) };
  });
  if (!windows) notes.push('Installs, processes, WSL and Docker are looked for on Windows only; ports were still asked.');
  return { at: new Date(deps.now()).toISOString(), tookMs: deps.now() - started, backends, wsl, docker, configured: seenConfigured, probed, notes };
}

/** Detection on demand: kept five minutes, one pass at a time (a second caller joins the pass under way). */
export class BackendDetector {
  private cached?: { at: number; report: DetectionReport };
  private running?: Promise<DetectionReport>;
  private readonly deps: Partial<DetectDeps>;
  private readonly keepMs: number;
  constructor(deps: Partial<DetectDeps> = {}, keepMs = DETECT_KEEP_MS) { this.deps = deps; this.keepMs = keepMs; }
  private now() { return (this.deps.now ?? Date.now)(); }
  private managed(report: DetectionReport): DetectionReport { try { return withManaged(report, this.deps.managed?.() ?? []); } catch { return report; } }
  latest(): DetectionReport | null { return this.cached ? this.managed(this.cached.report) : null; }
  busy(): boolean { return !!this.running; }
  check(fresh = false): Promise<DetectionReport> {
    if (this.running) return this.running.then(r => this.managed(r));
    if (!fresh && this.cached && this.now() - this.cached.at < this.keepMs) return Promise.resolve(this.managed(this.cached.report));
    const run = detectBackends(this.deps).then(report => { this.cached = { at: this.now(), report }; return report; }).finally(() => { if (this.running === run) this.running = undefined; });
    this.running = run;
    return run.then(r => this.managed(r));
  }
}

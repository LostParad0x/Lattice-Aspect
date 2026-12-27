import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { coded } from '../lib/http.js';
import { listModels, localEndpoint, readStatus, type LocalModelInfo, type LocalStatus } from '../agents/managed/local-client.js';
import type { LocalCommand, LocalEndpointConfig, LocalRequirement } from './endpoints.js';
import type { LocalServerState } from '../../shared/local-runtimes.js';
import { cardHeldText, sameCard, type CardCheck, type CardHolder } from '../../shared/local-cards.js';
import { isSharedEndpoint } from '../../shared/compute.js';
import { profileEndpointId, type ProfileView, type ProfilesReport } from '../../shared/local-profiles.js';

/**
 * Starting the owner’s local model servers from the app (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8). "Start <server>" runs
 * the endpoint's configured launcher, nothing else: spawned directly (no shell) with a hidden console, its output written
 * to data/local-servers/<id>-<stamp>.log and its PID recorded in data/local-servers/<id>.json. Then the health path is
 * polled until it answers (running) or the start timeout passes (failed). A launcher that exits with an error before the
 * server answers is a failure, shown with its last lines. The app never stops a server on its own: not on a timeout, not
 * when it exits. "Stop <server>" exists only where the install has a clean stop.
 *
 * Not `detached` (found on the owner’s first real click, 2026-11-04): Windows PowerShell 5.1 started without a console
 * (DETACHED_PROCESS) exits 0 at once without running its script, so the app waited its whole timeout for a launcher
 * that had done nothing. Spawned with a console of its own (CREATE_NO_WINDOW, `windowsHide`), the launcher runs; it is
 * then in the service's job, so it ends with the service, but what it starts is not: Strata's engine comes from
 * Start-Process and the 27B's from Docker, and both outlive the app as before (measured on the PC the same night).
 *
 * `staleFiles`: files the launcher refuses to run over when an earlier server left them (Strata's --ready-file, left by a
 * server that was killed rather than stopped). Before launching, while the server does not answer, each that exists is
 * set aside as <file>.stale-<stamp>, never deleted, and the log says so.
 */

const POLL_MS = 2_000, PROBE_MS = 3_000, STOP_TIMEOUT_MS = 120_000, TAIL_LINES = 12, LOG_TAIL_BYTES = 16 * 1024;
/** How long a reading of an endpoint that was not starting is reused (the usage bar and panels ask often). */
const KEEP_MS = 4_000;

type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
/** What a launch profile's server is to this list (2026-11-23): the profiles, and their own Start and Stop
 * (server/local/profiles.ts LaunchProfiles). */
/** The model servers on other computers (2026-12-22, server/machines): each is a server here whether or not its computer is
 * connected, with its own Start and Stop there. */
export interface MachineServers { has(id: string): boolean; serverState(id: string): LocalServerState | undefined; states(): LocalServerState[]; startEndpoint(id: string): Promise<void>; stopEndpoint(id: string): Promise<void> }
export interface ProfileServers { report(): ProfilesReport; start(id: string): Promise<ProfileView>; stop(id: string): Promise<ProfileView> }
/** An owned run or the last successful Health check of a linked profile. The instance changes when that evidence changes. */
export interface ProfileObservation { instance: object; served?: { model: string; tokens: number } }
/** cardCheck (cockpit plan M1, shared/local-cards.ts): before an endpoint with a gpu starts, whether a ComfyUI profile or a
 * launch profile holds that card; the endpoints among themselves are checked here as before. profiles (2026-11-23): a
 * launch profile's endpoint is a server here whether or not it runs, so an agent bound to it says its model is not running
 * and offers the profile's own Start (and a running one of ours its Stop). */
export interface LocalServersOptions { dataDir: string; endpoints: () => readonly LocalEndpointConfig[]; env?: NodeJS.ProcessEnv; spawn?: Spawn; pollMs?: number; now?: () => number; cardCheck?: CardCheck; machines?: () => MachineServers | undefined; profiles?: () => ProfileServers | undefined; /** A profile's name as the one-press card says it (its catalog display name). */ profileLabel?: (v: ProfileView) => string;
  /** Undefined for a configured endpoint, null for a profile without current evidence. */
  profileObservation?: (endpoint: LocalEndpointConfig) => ProfileObservation | null | undefined;
}

/** How long a requirement (Docker Desktop) may take to come up when the endpoint does not say. */
const REQUIREMENT_TIMEOUT_SEC = 180;

interface Run { phase: 'starting' | 'failed' | 'stopping' | 'running'; startedAt: number; launchedAt?: number; pid?: number; log: string; detail?: string; exit?: number | null; endedAt?: number }
interface Reading {
  at: number;
  state: LocalServerState;
  checkedAt: number;
  endpoint: Pick<LocalEndpointConfig, 'baseUrl' | 'keyEnv' | 'healthPath'>;
  instance?: object | null;
  models?: LocalModelInfo[];
  status?: LocalStatus;
}

/** The launcher's environment: the app's own, less anything named like a credential (Strata's own scripts set theirs). */
export function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(k) && !k.startsWith('AGENTIC_OS_')));
}

/** The last lines of a log, read from its end only. */
export function tailLines(file: string, lines = TAIL_LINES): string[] {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, len = Math.min(size, LOG_TAIL_BYTES), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').replace(/\0/g, '').split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean).slice(-lines).map(l => l.slice(0, 400));
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

const cmdline = (c: LocalCommand) => [c.command, ...c.args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');

/**
 * Whether `\\.\pipe\<name>` exists, by access, not by stat: a stat of Docker Desktop's engine pipe returns EBUSY, so
 * `fs.existsSync` said false for three minutes while the engine had been up for seven seconds (the owner’s first click through
 * the Docker Desktop start, 2026-11-04). `accessSync` (and a connect) see it.
 */
export function pipeExists(name: string): boolean {
  try { fs.accessSync(`\\\\.\\pipe\\${name}`); return true; } catch { return false; }
}

/** The endpoint's requirements that are not running now: a named pipe that does not exist (Docker Desktop's engine pipe). */
export function missing(e: Pick<LocalEndpointConfig, 'requires'>): LocalRequirement[] {
  return (e.requires ?? []).filter(r => !pipeExists(r.pipe));
}

/** Set each stale file that exists aside as <file>.stale-<stamp> (never deleted); one line per file for the log. */
export function setAside(files: readonly string[], stamp: string): string[] {
  const lines: string[] = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const aside = `${file}.stale-${stamp}`;
    try { fs.renameSync(file, aside); lines.push(`set aside ${file} (left by an earlier server) as ${path.basename(aside)}`); }
    catch (error) { lines.push(`could not set aside ${file}: ${(error as Error).message}`); }
  }
  return lines;
}

export class LocalServers {
  private runs = new Map<string, Run>();
  private readings = new Map<string, Reading>();
  private readonly spawn: Spawn;
  constructor(private readonly opts: LocalServersOptions) { this.spawn = opts.spawn ?? (nodeSpawn as Spawn); }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private dir() { return path.join(this.opts.dataDir, 'local-servers'); }
  private find(id: string): LocalEndpointConfig {
    const e = this.opts.endpoints().find(x => x.id === id);
    if (!e) throw coded('There is no Local endpoint with that id in data/config.json.', 'NOT_FOUND');
    return e;
  }
  list(): LocalEndpointConfig[] { return [...this.opts.endpoints()]; }

  /** Whether the server answers its health path (2xx), within a few seconds. */
  async answers(e: LocalEndpointConfig): Promise<boolean> {
    const origin = localEndpoint(e.baseUrl, e.keyEnv ?? 'STRATA_API_KEY', this.opts.env ?? process.env).origin;
    try { const r = await fetch(`${origin}${e.healthPath}`, { signal: AbortSignal.timeout(PROBE_MS) }); await r.arrayBuffer().catch(() => undefined); return r.ok; } catch { return false; }
  }

  /** A launch profile's view by its endpoint id ("profile-<id>"), whether or not its server runs. */
  private profileOf(id: string): ProfileView | undefined {
    if (!id.startsWith('profile-')) return undefined;
    try { return this.opts.profiles?.()?.report().profiles.find((v) => profileEndpointId(v.profile.id) === id); } catch { return undefined; }
  }
  private profileLabel(v: ProfileView): string { try { return (this.opts.profileLabel?.(v) ?? v.profile.name).slice(0, 60); } catch { return v.profile.name.slice(0, 60); } }
  /** A launch profile whose server is not answering, as an endpoint's state (2026-11-23): starting, stopping, failed with its
   * log's last lines, or not running with its own Start when it can be started. A running one is read like any endpoint. */
  private profileState(v: ProfileView): LocalServerState {
    const p = v.profile, startable = v.startable && !!v.command;
    const base = { id: profileEndpointId(p.id), label: this.profileLabel(v), host: `127.0.0.1:${p.port}`, canStart: startable, canStop: false, timeoutSec: p.startTimeoutSec, profile: true as const, ...(p.contextTokens && p.contextTokens >= 1024 ? { contextTokens: p.contextTokens } : {}) };
    const lines = v.lines?.length ? { lines: v.lines.slice(-TAIL_LINES) } : {};
    if (v.state === 'starting') return { ...base, state: 'starting', ...(v.since ? { startedAt: v.since, elapsedSec: Math.max(0, Math.round((this.now() - Date.parse(v.since)) / 1000)) } : {}), ...lines };
    if (v.state === 'stopping') return { ...base, state: 'stopping', ...lines };
    if (v.state === 'failed') return { ...base, state: 'failed', detail: v.detail ?? `${p.name} did not start.`, ...lines };
    return { ...base, state: 'not-running', detail: `${p.name} is not running.${startable ? '' : ' Start it yourself: Lattice Aspect does not start this kind of server.'}` };
  }
  /** Every endpoint as list(), then (2026-11-23) each launch profile whose server is not answering now, so an agent bound to
   * one finds it and its Start (GET /api/local/endpoints). */
  async allWithProfiles(fresh = false): Promise<LocalServerState[]> {
    const listed = await this.all(fresh);
    const idle = (() => { try { return this.opts.profiles?.()?.report().profiles ?? []; } catch { return []; } })()
      .filter((v) => (v.startable || v.state === 'failed') && !listed.some((s) => s.id === profileEndpointId(v.profile.id)))
      .map((v) => this.profileState(v));
    const away = (this.opts.machines?.()?.states() ?? []).filter((m) => !listed.some((s) => s.id === m.id));
    return [...listed, ...idle, ...away];
  }

  /** Model-specific evidence already held by Cockpit. A turn neither refreshes it nor uses the endpoint's summary window. */
  observedContext(endpoint: LocalEndpointConfig, model: string): number | undefined {
    const profile = this.opts.profileObservation?.(endpoint), run = this.runs.get(endpoint.id);
    if (profile === null || run?.phase === 'starting' || run?.phase === 'stopping') return undefined;
    const kept = this.readings.get(endpoint.id);
    const age = kept ? this.now() - kept.checkedAt : KEEP_MS;
    const current = kept && age >= 0 && age < KEEP_MS && kept.endpoint.baseUrl === endpoint.baseUrl
      && kept.endpoint.keyEnv === endpoint.keyEnv && kept.endpoint.healthPath === endpoint.healthPath && kept.instance === profile?.instance;
    const props = profile?.served?.model === model ? profile.served.tokens : undefined;
    if (!current) return props;
    if (kept.state.state !== 'running') return undefined;
    const listed = kept.models?.find(m => m.id === model);
    if (listed?.loaded === false || (kept.models && !listed)) return undefined;
    const status = kept.status?.model === model && kept.status.loaded !== false ? kept.status.context : undefined;
    const known = [listed?.context, status, props].filter((n): n is number => n !== undefined && Number.isSafeInteger(n) && n > 0);
    return known.length ? Math.min(...known) : undefined;
  }

  /** The endpoint's state: what is starting or failed here, otherwise whether it answers and what it reports. */
  async state(id: string, fresh = false): Promise<LocalServerState> {
    if (!this.opts.endpoints().some((x) => x.id === id)) { const v = this.profileOf(id); if (v) return this.profileState(v); const away = this.opts.machines?.()?.serverState(id); if (away) return away; }
    const e = this.find(id), run = this.runs.get(id), kept = this.readings.get(id);
    if (!run && !fresh && kept && this.now() - kept.at < KEEP_MS) return kept.state;
    // a launch profile's running server of ours is stopped through the profile's own Stop (2026-11-23)
    const pv = this.profileOf(id), away = this.opts.machines?.()?.serverState(id), ours = (!!away && !isSharedEndpoint(id)) || !!pv && pv.startable && pv.state === 'running';
    const base = { id: e.id, label: pv ? this.profileLabel(pv) : e.label, host: away?.host ?? new URL(e.baseUrl).host, canStart: !!e.launcher, canStop: !!e.stop || ours, timeoutSec: e.startTimeoutSec, ...(pv ? { profile: true as const } : {}), ...(e.contextTokens ? { contextTokens: e.contextTokens } : {}) };
    const lines = run ? tailLines(run.log) : undefined;
    if (run?.phase === 'starting') return { ...base, state: 'starting', startedAt: new Date(run.startedAt).toISOString(), elapsedSec: Math.round((this.now() - run.startedAt) / 1000), ...(lines?.length ? { lines } : {}) };
    if (run?.phase === 'stopping') return { ...base, state: 'stopping', startedAt: new Date(run.startedAt).toISOString(), ...(lines?.length ? { lines } : {}) };
    const checkedAt = this.now(), profile = this.opts.profileObservation?.(e);
    const instance = profile === null ? null : profile?.instance;
    const { baseUrl, keyEnv, healthPath } = e;
    let observedModels: LocalModelInfo[] | undefined, observedStatus: LocalStatus | undefined;
    let state: LocalServerState;
    if (await this.answers(e)) {
      const ep = localEndpoint(e.baseUrl, e.keyEnv ?? 'STRATA_API_KEY', this.opts.env ?? process.env);
      let modelsRedirected = false, statusRedirected = false;
      const [models, status] = await Promise.allSettled([
        listModels(ep, undefined, () => { modelsRedirected = true; }), readStatus(ep, undefined, () => { statusRedirected = true; }),
      ]);
      const list: LocalModelInfo[] = models.status === 'fulfilled' ? models.value : [];
      const st: LocalStatus | undefined = status.status === 'fulfilled' ? status.value : undefined;
      if (!ep.key) {
        if (!modelsRedirected && models.status === 'fulfilled') observedModels = list;
        if (!statusRedirected) observedStatus = st;
      }
      // the window the server serves: its model list's (Strata meta.n_ctx, vLLM max_model_len), else its status report
      const listed = list.map(m => m.context ?? 0).filter(n => n > 0), served = listed.length ? Math.max(...listed) : st?.context;
      state = { ...base, state: 'running', models: list, ...(st?.model ? { model: st.model } : list[0] ? { model: list[0].id } : {}), ...(st?.loaded !== undefined ? { loaded: st.loaded } : list[0] ? { loaded: list[0].loaded } : {}),
        ...(served ? { context: served } : {}), ...(e.contextTokens && served && served < e.contextTokens ? { contextShort: true } : {}), ...(st?.decodeTokensPerSecond !== undefined ? { decodeTokensPerSecond: st.decodeTokensPerSecond } : {}), ...(st?.vramUsedMib !== undefined && st.vramTotalMib ? { vramUsedMib: st.vramUsedMib, vramTotalMib: st.vramTotalMib } : {}), ...(models.status === 'rejected' ? { detail: String((models.reason as Error)?.message ?? models.reason).slice(0, 300) } : {}) };
    } else if (run?.phase === 'failed') state = { ...base, state: 'failed', detail: run.detail ?? 'The server did not start.', ...(lines?.length ? { lines } : {}) };
    else state = { ...base, state: 'not-running', detail: `${e.label} is not running at ${base.host}.${missing(e).map(r => ` ${r.label} is not running either; ${e.label}'s launcher needs it.`).join('')}` };
    if (this.runs.get(id) === run && (this.readings.get(id)?.checkedAt ?? -Infinity) <= checkedAt) {
      // a server that answers clears an earlier failure; the failure stays until then so its lines can be read
      if (state.state === 'running' && run?.phase === 'failed') this.runs.delete(id);
      this.readings.set(id, { at: this.now(), state, checkedAt, endpoint: { baseUrl, keyEnv, healthPath }, instance, models: observedModels, status: observedStatus });
    }
    return state;
  }

  async all(fresh = false): Promise<LocalServerState[]> { return Promise.all(this.opts.endpoints().map(e => this.state(e.id, fresh))); }

  /** Cockpit plan M1: the configured endpoints on that card (their gpu) that are starting here or answer their health path now. */
  async cardHolders(card: string): Promise<CardHolder[]> {
    const out: CardHolder[] = [];
    for (const e of this.opts.endpoints()) if (sameCard(e.gpu, card) && (this.runs.get(e.id)?.phase === 'starting' || await this.answers(e))) out.push({ kind: 'endpoint', id: e.id, label: e.label });
    return out;
  }

  /** Start the endpoint's server with its configured launcher. A second call while it starts returns the same state. */
  async start(id: string): Promise<LocalServerState> {
    const machines = this.opts.machines?.();
    if (machines?.has(id)) { await machines.startEndpoint(id); this.readings.delete(id); return this.state(id, true); }
    // a launch profile's server: its own Start (2026-11-23), which refuses while paused and checks its card and port itself
    if (!this.opts.endpoints().some((x) => x.id === id)) {
      const v = this.profileOf(id), profiles = this.opts.profiles?.();
      if (v && profiles) { await profiles.start(v.profile.id); this.readings.delete(id); return this.state(id, true); }
    }
    const e = this.find(id), run = this.runs.get(id);
    if (run?.phase === 'starting' || run?.phase === 'stopping') return this.state(id);
    if (!e.launcher) throw coded(`${e.label} has no launcher in data/config.json, so Lattice Aspect cannot start it. Start it yourself.`, 'UNSUPPORTED');
    if (await this.answers(e)) return this.state(id, true);
    if (e.gpu) for (const other of this.opts.endpoints()) {
      if (other.id === e.id || other.gpu !== e.gpu) continue;
      if (this.runs.get(other.id)?.phase === 'starting' || await this.answers(other)) throw coded(`${other.label} is using the ${e.gpu}. Stop it before starting ${e.label}: both need most of its memory.`, 'CONFLICT');
    }
    // cockpit plan M1: the same tag held by a ComfyUI profile or a launch profile
    if (e.gpu) { const holder = await this.opts.cardCheck?.(e.gpu, { kind: 'endpoint', id: e.id }); if (holder) throw coded(cardHeldText(holder, e.gpu, e.label), 'CONFLICT'); }
    const needed = missing(e);
    for (const r of needed) if (!r.start) throw coded(`${r.label} is not running (no \\\\.\\pipe\\${r.pipe}), and ${e.label}'s launcher needs it. Start ${r.label}, then Start ${e.label}.`, 'CONFLICT');
    if (this.runs.get(id)?.phase === 'starting') return this.state(id);
    fs.mkdirSync(this.dir(), { recursive: true });
    const started = this.now(), stamp = new Date(started).toISOString().replace(/[:.]/g, '-'), log = path.join(this.dir(), `${e.id}-${stamp}.log`);
    const current: Run = { phase: 'starting', startedAt: started, log };
    this.runs.set(id, current); this.readings.delete(id);
    fs.writeFileSync(log, '');
    this.record(e, current);
    void this.launch(e, current, needed, stamp);
    return this.state(id);
  }

  /**
   * First what the launcher needs and is not running (the owner, 2026-11-04): each is started with its own configured command, detached (a desktop app, which outlives the service), and
   * waited for until its pipe exists or its own timeout passes; then the launcher runs and the server is watched for.
   */
  private async launch(e: LocalEndpointConfig, run: Run, needed: readonly LocalRequirement[], stamp: string): Promise<void> {
    const live = () => run.phase === 'starting' && this.runs.get(e.id) === run;
    const fail = (detail: string) => { if (!live()) return; Object.assign(run, { phase: 'failed', detail, endedAt: this.now() }); this.readings.delete(e.id); this.record(e, run); };
    const note = (line: string) => { try { fs.appendFileSync(run.log, `[agentic-os] ${line}\n`); } catch { /* the state is still kept */ } };
    const env = launcherEnv(this.opts.env ?? process.env), poll = this.opts.pollMs ?? POLL_MS;
    for (const r of needed) {
      const start = r.start!, from = this.now(), limit = from + (r.startTimeoutSec ?? REQUIREMENT_TIMEOUT_SEC) * 1000;
      note(`${new Date(from).toISOString()} starting ${r.label} (${e.label}'s launcher needs it): ${cmdline(start)}`);
      try {
        const c = this.spawn(start.command, start.args, { cwd: start.cwd, detached: true, shell: false, stdio: 'ignore', env });
        c.once('error', (error) => fail(`${r.label} could not be started: ${error.message}`));
        c.unref();
      } catch (error) { return fail(`${r.label} could not be started: ${(error as Error).message}`); }
      while (!pipeExists(r.pipe)) {
        if (!live()) return;
        if (this.now() >= limit) return fail(`${r.label} did not come up within ${Math.round((limit - from) / 1000)} seconds (no \\\\.\\pipe\\${r.pipe}), so ${e.label} was not started.`);
        await new Promise(res => setTimeout(res, poll));
      }
      note(`${r.label} is up after ${Math.round((this.now() - from) / 1000)} s.`);
    }
    if (!live()) return;
    const fd = fs.openSync(run.log, 'a');
    let child: ChildProcess;
    try {
      for (const line of setAside(e.staleFiles ?? [], stamp)) fs.writeSync(fd, `[agentic-os] ${line}\n`);
      fs.writeSync(fd, `[agentic-os] ${new Date(this.now()).toISOString()} starting ${e.label}: ${cmdline(e.launcher!)}${e.launcher!.cwd ? ` (in ${e.launcher!.cwd})` : ''}\n`);
      child = this.spawn(e.launcher!.command, e.launcher!.args, { cwd: e.launcher!.cwd, windowsHide: true, shell: false, stdio: ['ignore', fd, fd], env });
    } catch (error) {
      fs.closeSync(fd);
      return fail(`The launcher could not be run: ${(error as Error).message}`);
    }
    fs.closeSync(fd);
    run.pid = child.pid; run.launchedAt = this.now();
    child.unref();
    this.readings.delete(e.id); this.record(e, run);
    child.once('error', (error) => fail(`The launcher could not be run: ${error.message}`));
    child.once('exit', (code, signal) => { run.exit = code; if (code !== 0) fail(`The launcher ended with ${code === null ? `signal ${signal}` : `exit code ${code}`} before ${e.label} answered.`); });
    await this.watch(e, run);
  }

  private async watch(e: LocalEndpointConfig, run: Run): Promise<void> {
    const deadline = (run.launchedAt ?? run.startedAt) + e.startTimeoutSec * 1000, poll = this.opts.pollMs ?? POLL_MS;
    while (run.phase === 'starting' && this.runs.get(e.id) === run) {
      if (await this.answers(e)) { if (run.phase === 'starting') { this.runs.delete(e.id); this.readings.delete(e.id); this.record(e, { ...run, phase: 'running', detail: `${e.label} answered after ${Math.round((this.now() - run.startedAt) / 1000)} s.` }); } return; }
      if (this.now() >= deadline) {
        if (run.phase !== 'starting') return;
        Object.assign(run, { phase: 'failed', endedAt: this.now(), detail: `${e.label} did not answer at ${new URL(e.baseUrl).host}${e.healthPath} within ${e.startTimeoutSec} seconds.${run.exit === undefined && run.pid ? ` Its launcher (PID ${run.pid}) is still running; Lattice Aspect does not stop it.` : ''}` });
        this.readings.delete(e.id); this.record(e, run); return;
      }
      await new Promise(r => setTimeout(r, poll));
    }
  }

  private record(e: LocalEndpointConfig, run: Run) {
    try { fs.writeFileSync(path.join(this.dir(), `${e.id}.json`), JSON.stringify({ id: e.id, label: e.label, command: e.launcher ? cmdline(e.launcher) : undefined, pid: run.pid, startedAt: new Date(run.startedAt).toISOString(), log: run.log, phase: run.phase, detail: run.detail, exit: run.exit, at: new Date(this.now()).toISOString() }, null, 2)); } catch { /* the state in memory is still reported */ }
  }

  /** Run the endpoint's configured clean stop and wait for it (at most two minutes). */
  async stop(id: string): Promise<LocalServerState> {
    const machines = this.opts.machines?.();
    if (machines?.has(id)) { await machines.stopEndpoint(id); this.readings.delete(id); return this.state(id, true); }
    // a launch profile's server of ours: its own Stop (2026-11-23), which ends only the server this service started
    const pv = this.profileOf(id), profiles = this.opts.profiles?.();
    if (pv && profiles && pv.startable && (pv.state === 'running' || pv.state === 'starting')) { await profiles.stop(pv.profile.id); this.readings.delete(id); return this.state(id, true); }
    const e = this.find(id), run = this.runs.get(id);
    if (!e.stop) throw coded(`${e.label} has no clean stop in data/config.json; Lattice Aspect does not stop it.`, 'UNSUPPORTED');
    if (run?.phase === 'starting') throw coded(`${e.label} is still starting; stop it once it answers or its start has failed.`, 'CONFLICT');
    if (run?.phase === 'stopping') return this.state(id);
    fs.mkdirSync(this.dir(), { recursive: true });
    const started = this.now(), log = path.join(this.dir(), `${e.id}-stop-${new Date(started).toISOString().replace(/[:.]/g, '-')}.log`);
    const current: Run = { phase: 'stopping', startedAt: started, log };
    this.runs.set(id, current); this.readings.delete(id);
    const fd = fs.openSync(log, 'a');
    let child: ChildProcess;
    try {
      fs.writeSync(fd, `[agentic-os] ${new Date(started).toISOString()} stopping ${e.label}: ${cmdline(e.stop)}\n`);
      child = this.spawn(e.stop.command, e.stop.args, { cwd: e.stop.cwd, windowsHide: true, shell: false, stdio: ['ignore', fd, fd], env: launcherEnv(this.opts.env ?? process.env) });
    } finally { fs.closeSync(fd); }
    const code = await new Promise<number | null>(resolve => {
      const timer = setTimeout(() => resolve(-1), STOP_TIMEOUT_MS);
      child.once('error', () => { clearTimeout(timer); resolve(-2); });
      child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    if (code === 0) this.runs.delete(id);
    else Object.assign(current, { phase: 'failed', endedAt: this.now(), detail: code === -1 ? `The stop command did not finish within ${STOP_TIMEOUT_MS / 1000} seconds.` : `The stop command ended with ${code === -2 ? 'an error' : `exit code ${code}`}.` });
    return this.state(id, true);
  }
}

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LOCAL_ENDPOINT_ID, type LocalServerState } from '../../shared/local-runtimes.js';
import {
  ENGINE_ID, ENGINE_PORT, ENGINE_UNIT, MACHINES_MAX, MACHINE_ID, MACHINE_SERVERS_MAX, MACHINE_SSH, MACHINE_UNIT, isMachineEndpoint, isModelServer, machineSlug, startDoubts,
  type EngineFile, type EngineView, type FoundServer, type Machine, type MachinePhase, type MachineReading, type MachineServer, type MachineServerView, type MachineView, type MachinesReport, type RunningServer, type ServerKind, type StartAnswers, type StartQuestion, type UnitState,
} from '../../shared/machines.js';
import { coded } from '../lib/http.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';
import { MachineLink, itsOwn, type LinkEnd, type ServerLook } from './link.js';
import { helperFile, installCommand, knownHosts, once, removeCommand, resolveTarget, spawnSsh, sshProblem, type SshSpawn, type SshTarget } from './ssh.js';

/**
 * Other computers (2026-12-22, docs/LOCAL-MODELS.md "Other computers"): the saved list (data/machines.json), a connection
 * for each that is turned on, their readings, and Start and Stop of the model servers the person chose there.
 *
 * - A server becomes an endpoint agents can use only while its connection is open, its service runs, the port there is
 *   that service's own and it answers through it. Every conversation with it is checked again as it opens (gate.ts).
 * - One change at a time on a computer, whichever window or agent asks: a second one is refused, not queued.
 * - Start refuses while the app is paused. It asks the person first when it would stop servers (Switch), when the graphics
 *   card is or may be in use, and when it could not be read. A yes covers what was shown: when that has changed, nothing
 *   is done and it asks again. The computer itself compares the servers agreed to just before it stops them.
 * - Nothing there is stopped by itself: not at Quit, not when a connection ends, not when a computer is removed.
 * - Pictures and video (docs/SHARED-COMPUTE.md): ComfyUI, once the person sets it up there, is one more service with the
 *   same Start, Stop, Switch and questions. It is never an endpoint of an agent; Creative Studio reaches it (pictures()).
 */
const FILE = 'machines.json';
/** A lost connection is tried again after these, the last one repeating: one ssh process a try, never two at once. */
export const RETRY_MS = [3_000, 10_000, 30_000, 60_000, 300_000];
const BEAT_MS = 20_000, KEEP_MS = 4_000, PROBE_MS = 4_000, START_LIMIT_MS = 300_000, SETTLE_MS = 1_500, HELD_MIB = 1_024;
const KINDS: readonly ServerKind[] = ['strata', 'llama.cpp', 'vllm', 'ollama', 'sglang', 'comfyui'];

export interface MachinesOptions {
  dataDir: string; home: string;
  pause?: { holding(): string | undefined };
  /** Called whenever the list of usable endpoints may have changed. */
  changed?: () => void;
  spawn?: SshSpawn; resolve?: (ssh: string, home: string) => Promise<SshTarget>; helper?: () => { source: string; hash: string };
  now?: () => number; retryMs?: readonly number[]; beatMs?: number;
  /** Between the two readings a start rests on, so a model that is loading is seen to grow. */
  settleMs?: number;
}
interface Live {
  link?: MachineLink; phase: MachinePhase; detail?: string; since: number; outdated?: boolean; tries: number; timer?: NodeJS.Timeout; beat?: NodeJS.Timeout; turn: number;
  reading?: MachineReading; readAt: number; unread?: true; beating?: Promise<void>; engine?: EngineView;
  /** The connection being opened, and the change being made there, in words ("starting Qwen"). */
  opening?: Promise<void>; changing?: string;
  servers: Map<string, { state: UnitState | 'unknown'; reach: 'yes' | 'no' | 'blocked'; run?: string; taken?: boolean; other?: boolean; detail?: string; startedAt?: number }>;
}
/** A ComfyUI on another computer as Creative Studio uses it (server/local-media/away.ts). `port` is its checked port here while it answers. */
export interface PictureServer { machine: string; label: string; ssh: string; phase: MachinePhase; detail?: string; server: MachineServerView; port?: number; /** Set up by Lattice Aspect, so it can add models there and tidy up after itself. */ ours: boolean; engine?: EngineView; card?: { name: string; memoryMib: number } }
/** What the helper answers to a start: the server as it is, or why nothing was done. */
type StartAnswer = Partial<ServerLook> & { changed?: true; running?: Array<{ unit: string; run: string }>; limit?: true; stopped?: string[] };

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() && v.length <= max && !/[\0\r\n]/.test(v) ? v.trim() : undefined);

/**
 * What an agent is bound to: this service on this computer. Made from the two names themselves, so no other pair ever has
 * it, whatever either is called here, and the same pair has it again after it was removed and added back.
 */
export const endpointIdOf = (ssh: string, unit: string, server: string): string => `machine-${server}-${createHash('sha256').update(`${ssh}\n${unit}`).digest('hex').slice(0, 10)}`;

/** The saved list as this build trusts it: anything it does not understand is left out. */
export function readMachines(raw: unknown): Machine[] {
  const out: Machine[] = [];
  for (const v of Array.isArray((raw as { machines?: unknown })?.machines) ? (raw as { machines: unknown[] }).machines.slice(0, MACHINES_MAX) : []) {
    const m = (v ?? {}) as Partial<Machine>, label = text(m.label, 40);
    if (typeof m.id !== 'string' || !MACHINE_ID.test(m.id) || out.some((o) => o.id === m.id) || !label || typeof m.ssh !== 'string' || !MACHINE_SSH.test(m.ssh)) continue;
    const servers: MachineServer[] = [];
    for (const s of Array.isArray(m.servers) ? m.servers.slice(0, MACHINE_SERVERS_MAX) : []) {
      const name = text(s?.label, 60);
      if (!s || !name || typeof s.id !== 'string' || !MACHINE_ID.test(s.id) || servers.some((o) => o.id === s.id) || !KINDS.includes(s.kind) || typeof s.unit !== 'string' || !MACHINE_UNIT.test(s.unit)) continue;
      if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535 || typeof s.healthPath !== 'string' || !/^\/[\w./-]{0,100}$/.test(s.healthPath)) continue;
      const card = text(s.card, 40);
      servers.push({
        id: s.id, label: name, kind: s.kind, unit: s.unit, port: s.port, healthPath: s.healthPath,
        // before 2026-12-22 an id was the two short names joined, which two pairs could share ("lab" + "west-qwen", "lab-west" + "qwen")
        endpointId: typeof s.endpointId === 'string' && isMachineEndpoint(s.endpointId) && LOCAL_ENDPOINT_ID.test(s.endpointId) ? s.endpointId : `machine-${m.id}-${s.id}`,
        ...(card ? { card } : {}), ...(Number.isInteger(s.memoryMib) && s.memoryMib! > 0 ? { memoryMib: s.memoryMib } : {}),
      });
    }
    const e = m.engine, card = text(e?.card, 40), mib = Number.isInteger(e?.memoryMib) && e!.memoryMib! > 0 ? e!.memoryMib : undefined;
    out.push({ id: m.id, label, ssh: m.ssh, connect: m.connect !== false, servers, addedAt: typeof m.addedAt === 'string' ? m.addedAt : '', ...(card || mib || e?.ready === true ? { engine: { ...(e?.ready === true ? { ready: true as const } : {}), ...(card ? { card } : {}), ...(mib ? { memoryMib: mib } : {}) } } : {}) });
  }
  // an id that two servers share says nothing about which was meant: both get their own, and an agent on it is asked to choose again
  const uses = new Map<string, number>();
  for (const s of out.flatMap((m) => m.servers)) uses.set(s.endpointId, (uses.get(s.endpointId) ?? 0) + 1);
  return out.map((m) => ({ ...m, servers: m.servers.map((s) => (uses.get(s.endpointId)! > 1 ? { ...s, endpointId: endpointIdOf(m.ssh, s.unit, s.id) } : s)) }));
}

/** ComfyUI as Lattice Aspect sets it up there. Every connection carries its port, so setting it up needs no new one. */
const engineOf = (m: Machine): MachineServer => ({ id: ENGINE_ID, label: 'Pictures and video', kind: 'comfyui', unit: ENGINE_UNIT, port: ENGINE_PORT, healthPath: '/system_stats', endpointId: endpointIdOf(m.ssh, ENGINE_UNIT, ENGINE_ID), ...(m.engine?.card ? { card: m.engine.card } : {}), ...(m.engine?.memoryMib ? { memoryMib: m.engine.memoryMib } : {}) });

export class Machines {
  private machines: Machine[];
  private readonly live = new Map<string, Live>();
  private readonly spawn: SshSpawn;
  private closed = false;
  constructor(private readonly opts: MachinesOptions) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(path.join(opts.dataDir, FILE), 'utf8')); } catch { /* none yet */ }
    this.machines = readMachines(raw);
    // kept from now on, so a later change to the list can't give an id another meaning
    if (this.machines.length && JSON.stringify((raw as { machines: unknown }).machines) !== JSON.stringify(this.machines)) try { this.save(); } catch { /* the next change saves it */ }
    this.spawn = opts.spawn ?? spawnSsh();
  }
  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private save(): void {
    const file = path.join(this.opts.dataDir, FILE), tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.mkdirSync(this.opts.dataDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, machines: this.machines }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }
  private find(id: string): Machine { const m = this.machines.find((x) => x.id === id); if (!m) throw coded('That computer is not in the list any more.', 'NOT_FOUND'); return m; }
  /** Everything there this app may start and stop: the chosen servers, and ComfyUI once it is set up. */
  private all(m: Machine): MachineServer[] { return this.live.get(m.id)?.engine?.state === 'ready' ? [...m.servers, engineOf(m)] : m.servers; }
  private serverOf(m: Machine, id: string): MachineServer { const s = this.all(m).find((x) => x.id === id); if (!s) throw coded('That model server is not in the list any more.', 'NOT_FOUND'); return s; }
  private of(id: string): Live { let l = this.live.get(id); if (!l) { l = { phase: 'off', since: this.now(), tries: 0, turn: 0, readAt: 0, servers: new Map() }; this.live.set(id, l); } return l; }
  private hash(): { source: string; hash: string } { return (this.opts.helper ?? helperFile)(); }
  private changed(): void { try { this.opts.changed?.(); } catch { /* the list is still right here */ } }
  private set(l: Live, phase: MachinePhase, detail?: string): void { if (l.phase !== phase) l.since = this.now(); l.phase = phase; l.detail = detail; }

  /** Open the connections that are turned on, in the background. */
  start(): void { for (const m of this.machines) if (m.connect) void this.connect(m.id).catch(() => undefined); }

  // ---- the connection ----

  /** `starting`: servers started on the connection this one replaces, and when, so they still show as starting. */
  connect(id: string, starting: Array<[string, number]> = []): Promise<void> {
    const l = this.of(id), run = this.open(id, starting).finally(() => { if (l.opening === run) l.opening = undefined; });
    return (l.opening = run);
  }
  private async open(id: string, starting: Array<[string, number]>): Promise<void> {
    const m = this.find(id), l = this.of(id);
    if (this.closed) return;
    clearTimeout(l.timer); clearInterval(l.beat);
    const turn = ++l.turn, old = l.link; l.link = undefined; l.servers.clear();
    this.set(l, l.phase === 'lost' ? 'lost' : 'connecting', l.phase === 'lost' ? l.detail : undefined);
    this.changed();
    await old?.close();
    if (l.turn !== turn || this.closed) return;
    const link = new MachineLink(m.label, (end) => { if (l.link === link) this.ended(id, l, end); });
    l.link = link;
    try {
      const target = await (this.opts.resolve ?? resolveTarget)(m.ssh, this.opts.home);
      if (l.turn !== turn) return;
      await link.start(this.spawn, target, this.hash().hash, [...m.servers, engineOf(m)]);
      if (l.turn !== turn) { await link.close(); return; }
      l.tries = 0; l.outdated = undefined; this.set(l, 'connected');
      for (const [s, startedAt] of starting) l.servers.set(s, { state: 'running', reach: 'no', startedAt });
      await this.beat(m, l, true);
      if (l.turn !== turn || !link.isOpen) return;
      l.beat = setInterval(() => void this.beat(m, l, false), this.opts.beatMs ?? BEAT_MS); l.beat.unref();
      for (const [s] of starting) void this.follow(m, l, s);
    } catch (error) {
      if (l.turn !== turn) return;
      // an end the link reported is already handled (ended); this is a refusal before it had a process
      if (!(error as { end?: LinkEnd }).end) { l.link = undefined; this.set(l, 'failed', (error as Error).message); this.changed(); }
    }
  }
  private ended(id: string, l: Live, end: LinkEnd): void {
    clearInterval(l.beat); l.link = undefined; l.servers.clear(); l.reading = undefined; l.engine = undefined; l.readAt = 0;
    if (end.kind === 'no-helper' || end.kind === 'old-helper') { l.outdated = end.kind === 'old-helper'; this.set(l, 'no-helper', end.detail); }
    else {
      // a computer that was connected, or was being tried again, is tried again; a first try that failed is the person's to repeat
      const again = !this.closed && (end.kind === 'lost' || l.phase === 'lost') && this.machines.some((m) => m.id === id && m.connect);
      this.set(l, again ? 'lost' : 'failed', end.detail);
      if (again) { const waits = this.opts.retryMs ?? RETRY_MS; l.timer = setTimeout(() => void this.connect(id).catch(() => undefined), waits[Math.min(l.tries++, waits.length - 1)]!); l.timer.unref(); }
    }
    this.changed();
  }
  async disconnect(id: string): Promise<void> {
    const l = this.of(id); l.turn++; clearTimeout(l.timer); clearInterval(l.beat);
    const link = l.link; l.link = undefined; l.servers.clear(); l.reading = undefined; l.engine = undefined; l.readAt = 0; l.tries = 0;
    this.set(l, 'off'); this.changed();
    await link?.close();
  }

  // ---- what it is doing ----

  private beat(m: Machine, l: Live, readings: boolean): Promise<void> {
    if (l.beating && !readings) return l.beating;
    const link = l.link; if (!link?.isOpen) return Promise.resolve();
    const run = (async () => {
      const before = this.usable(l);
      if (readings) { const e = await link.ask<EngineView>({ do: 'engine' }).catch(() => undefined); if (l.link !== link || !link.isOpen) return; if (e) { l.engine = e; const now = this.find(m.id); if ((e.state === 'ready') !== !!now.engine?.ready) { const { ready: _was, ...rest } = now.engine ?? {}; m = this.replace({ ...now, engine: { ...(e.state === 'ready' ? { ready: true as const } : {}), ...rest } }); } } }
      const list = this.all(m), units = list.map((s) => s.unit);
      const [reading, looks] = await Promise.all([
        readings ? link.ask<MachineReading>({ do: 'status', units }).catch(() => undefined) : undefined,
        Promise.all(list.map((s) => link.look(s).catch((e: Error) => ({ detail: e.message })))),
      ]);
      if (l.link !== link || !link.isOpen) return;
      // a running server listens somewhere else than its command said: keep that port, and connect again to carry it
      const seen = (i: number): ServerLook | undefined => { const v = looks[i]!; return 'state' in v ? v : undefined; };
      const servers = m.servers.map((s, i) => { const v = seen(i); return v?.state === 'running' && v.kind === s.kind && v.port && v.port !== s.port && v.port < 65536 ? { ...s, port: v.port } : s; });
      if (servers.some((s, i) => s !== m.servers[i])) {
        this.replace({ ...this.find(m.id), servers });
        void this.connect(m.id, [...l.servers].flatMap(([k, v]) => (v.startedAt ? [[k, v.startedAt] as [string, number]] : []))).catch(() => undefined);
        return;
      }
      // one at a time, so a refusal is known to be this server's. An answer counts only from the service itself: on a port
      // that two services share, the one that runs would answer for the other
      const answers: Array<'yes' | 'no' | 'blocked'> = [];
      for (const s of list) answers.push(await this.answers(link, s));
      if (l.link !== link || !link.isOpen) return;
      const own = list.map((s, i) => { const v = seen(i); return answers[i] === 'yes' && !!v && itsOwn(v, s); });
      for (const k of [...l.servers.keys()]) if (!list.some((s) => s.id === k)) l.servers.delete(k);
      list.forEach((s, i) => {
        const v = seen(i), alone = !list.some((o, k) => k !== i && own[k] && o.port === s.port), reach = answers[i] === 'blocked' ? 'blocked' : own[i] && alone ? 'yes' : 'no';
        const was = l.servers.get(s.id), state = v?.state ?? 'unknown', started = reach === 'yes' || state === 'failed' || state === 'stopped' ? undefined : was?.startedAt, detail = (looks[i] as { detail?: string }).detail;
        l.servers.set(s.id, { state, reach, ...(v?.run ? { run: v.run } : {}), ...(v?.taken ? { taken: true } : {}), ...(v && v.kind !== s.kind ? { other: true } : {}), ...(detail ? { detail } : {}), ...(started ? { startedAt: started } : {}) });
      });
      if (readings) { l.reading = reading; l.readAt = this.now(); l.unread = reading ? undefined : true; if (reading) this.remember(m, reading); }
      if (this.usable(l) !== before) this.changed();
    })().finally(() => { if (l.beating === run) l.beating = undefined; });
    l.beating = run;
    return run;
  }
  private usable(l: Live): string { return JSON.stringify([...l.servers].map(([k, v]) => [k, v.state === 'running' && v.reach === 'yes'])); }
  /** Which card a loaded server is on and what it takes there, for the next start of it. */
  private remember(m: Machine, reading: MachineReading): void {
    const now = this.find(m.id), servers = now.servers.map((s) => {
      const h = [...(reading.held ?? [])].filter((x) => x.unit === s.unit && x.card).sort((a, b) => b.memoryMib - a.memoryMib)[0];
      return h && h.memoryMib >= HELD_MIB && (h.card !== s.card || Math.abs(h.memoryMib - (s.memoryMib ?? 0)) >= 512) ? { ...s, card: h.card, memoryMib: h.memoryMib } : s;
    });
    const h = (reading.held ?? []).filter((x) => x.unit === ENGINE_UNIT && x.card).sort((a, b) => b.memoryMib - a.memoryMib)[0];
    const engine = h && h.memoryMib >= HELD_MIB && (h.card !== now.engine?.card || Math.abs(h.memoryMib - (now.engine?.memoryMib ?? 0)) >= 512) ? { ...now.engine, card: h.card, memoryMib: h.memoryMib } : now.engine;
    if (engine !== now.engine || servers.some((s, i) => s !== now.servers[i])) this.replace({ ...now, servers, ...(engine ? { engine } : {}) });
  }
  private async answers(link: MachineLink, s: MachineServer): Promise<'yes' | 'no' | 'blocked'> {
    const port = link.carried.get(s.id); if (!port) return 'no';
    const refused = link.refused;
    try { const r = await fetch(`http://127.0.0.1:${port}${s.healthPath}`, { signal: AbortSignal.timeout(PROBE_MS), redirect: 'error' }); await r.arrayBuffer().catch(() => undefined); if (r.ok) return 'yes'; } catch { /* not answering */ }
    if (link.refused === refused) await new Promise((r) => setTimeout(r, 60)); // ssh's own word for it comes a moment later
    return link.refused > refused ? 'blocked' : 'no';
  }

  /** Every computer as it is now; a reading older than four seconds is taken again first. */
  async report(fresh = false): Promise<MachinesReport> {
    await Promise.all(this.machines.map(async (m) => { const l = this.of(m.id); if (l.phase === 'connected' && (fresh || this.now() - l.readAt >= KEEP_MS)) await Promise.race([this.beat(m, l, true), new Promise((r) => setTimeout(r, 6_000).unref())]); }));
    return { machines: this.machines.map((m) => this.view(m)), known: knownHosts(this.opts.home) };
  }
  private view(m: Machine): MachineView {
    const l = this.of(m.id);
    return { machine: m, phase: l.phase, ...(l.detail ? { detail: l.detail } : {}), ...(l.phase === 'no-helper' ? { helperOutdated: !!l.outdated } : {}), since: new Date(l.since).toISOString(), ...(l.link?.facts ? { facts: l.link.facts } : {}), ...(l.reading ? { reading: l.reading } : {}), ...(l.unread && l.phase === 'connected' ? { unread: true as const } : {}), servers: m.servers.map((s) => this.serverView(m, l, s)), ...(l.engine ? { engine: { ...l.engine, ...(l.engine.state === 'ready' ? { server: this.serverView(m, l, engineOf(m)) } : {}) } } : {}) };
  }
  private serverView(m: Machine, l: Live, s: MachineServer): MachineServerView {
    const v = l.servers.get(s.id);
    // a service that runs and does not answer yet is starting, for as long as a start may take
    const waiting = v?.state === 'running' && v.reach === 'no' && v.startedAt !== undefined && this.now() - v.startedAt < START_LIMIT_MS;
    const detail = v?.reach === 'blocked' ? `${m.label}’s SSH settings don’t let Lattice Aspect reach port ${s.port}. Allow 127.0.0.1:${s.port} in PermitOpen there, then connect again.`
      : v?.other ? `${s.unit} runs another kind of model server than the one you chose. Choose the model servers again to use it.`
        : v?.state === 'running' && v.taken ? `Another program on ${m.label} uses port ${s.port}, so ${s.label} can’t be reached there.`
          : v?.state === 'running' && v.reach === 'no' && !waiting ? `${s.label} is running there but doesn’t answer on port ${s.port}.` : v?.detail;
    return { ...s, state: waiting ? 'starting' : v?.state ?? 'unknown', reach: v?.reach ?? 'no', ...(v?.run ? { run: v.run } : {}), ...(detail ? { detail } : {}) };
  }

  /** The servers agents can use now, each at its port on this PC. */
  endpoints(): LocalEndpointConfig[] {
    return this.machines.flatMap((m) => { const l = this.of(m.id); return m.servers.filter(isModelServer).flatMap((s) => { const port = l.link?.isOpen ? l.link.ports.get(s.id) : undefined; const v = l.servers.get(s.id); return port && v?.state === 'running' && v.reach === 'yes' ? [{ id: s.endpointId, label: this.label(m, s), baseUrl: `http://127.0.0.1:${port}`, healthPath: s.healthPath, startTimeoutSec: START_LIMIT_MS / 1000 }] : []; }); });
  }
  private label(m: Machine, s: MachineServer): string { const on = ` on ${m.label}`; return `${s.label.slice(0, Math.max(12, 60 - on.length)).trim()}${on}`.slice(0, 60); }
  private byEndpoint(id: string): { m: Machine; s: MachineServer } | undefined {
    if (!isMachineEndpoint(id)) return undefined;
    for (const m of this.machines) for (const s of m.servers) if (s.endpointId === id && isModelServer(s)) return { m, s };
    return undefined;
  }
  has(id: string): boolean { return !!this.byEndpoint(id); }
  /** The computers in the list, by name. */
  names(): Array<{ id: string; label: string; card?: string }> { return this.machines.map((m) => { const card = this.of(m.id).engine?.card ?? m.engine?.card; const name = typeof card === 'string' ? card : card?.name; return { id: m.id, label: m.label, ...(name ? { card: name } : {}) }; }); }
  /** Which of them a model server is on. */
  computerOf(id: string): string | undefined { return this.byEndpoint(id)?.m.id; }
  /** An endpoint of ours that agents cannot use now, as the list of servers says it. */
  serverState(id: string): LocalServerState | undefined {
    const f = this.byEndpoint(id); if (!f) return undefined;
    const l = this.of(f.m.id), v = this.serverView(f.m, l, f.s), on = l.phase === 'connected';
    const base = { id, label: this.label(f.m, f.s), host: f.m.label, canStart: on && (v.state === 'stopped' || v.state === 'failed'), canStop: false, timeoutSec: START_LIMIT_MS / 1000 };
    if (!on) return { ...base, state: 'not-running', detail: l.detail ?? (l.phase === 'connecting' ? `Lattice Aspect is connecting to ${f.m.label}.` : `${f.m.label} isn’t connected. Connect it in Local models, Other computers.`) };
    if (v.state === 'starting' || v.state === 'stopping') return { ...base, state: v.state, ...(v.detail ? { detail: v.detail } : {}) };
    return { ...base, state: v.state === 'failed' ? 'failed' : 'not-running', detail: v.detail ?? `${f.s.label} is not running on ${f.m.label}.` };
  }
  states(): LocalServerState[] { return this.machines.flatMap((m) => m.servers.flatMap((s) => this.serverState(s.endpointId) ?? [])); }

  // ---- pictures and video ----

  /** Every ComfyUI there that Creative Studio can use or start, one set up by Lattice Aspect first. */
  pictures(): PictureServer[] {
    return this.machines.flatMap((m) => {
      const l = this.of(m.id), e = l.engine, card = e?.card;
      return [...((e ? e.state === 'ready' : m.engine?.ready) ? [engineOf(m)] : []), ...m.servers.filter((s) => !isModelServer(s))].map((s): PictureServer => {
        const v = this.serverView(m, l, s), port = l.link?.isOpen && v.state === 'running' && v.reach === 'yes' ? l.link.ports.get(s.id) : undefined;
        return { machine: m.id, label: m.label, ssh: m.ssh, phase: l.phase, ...(l.detail ? { detail: l.detail } : {}), server: v, ...(port ? { port } : {}), ours: s.unit === ENGINE_UNIT, ...(e ? { engine: e } : {}), ...(card ? { card } : {}) };
      });
    });
  }
  /** A look at one computer that is at most four seconds old. */
  async look(id: string, fresh = false): Promise<MachineView> {
    const m = this.find(id), l = this.of(id);
    if (l.phase === 'connected' && (fresh || this.now() - l.readAt >= KEEP_MS)) await Promise.race([this.beat(m, l, true), new Promise((r) => setTimeout(r, 6_000).unref())]);
    return this.view(this.find(id));
  }
  private async askEngine(id: string, what: string, q: Record<string, unknown> & { do: string }, timeoutMs = 30_000): Promise<MachineView> {
    return this.change(id, what, async (m, l) => {
      if (!l.link?.isOpen) throw coded(`${m.label} isn’t connected.`, 'UNAVAILABLE');
      try { await l.link.ask<EngineView>(q, timeoutMs); } finally { await this.beat(m, l, true); this.changed(); }
      return this.view(this.find(id));
    });
  }
  /** Set ComfyUI up there (the person's own click). It goes on by itself there; look() says how far it is. */
  setUpEngine(id: string): Promise<MachineView> { this.go(); return this.askEngine(id, 'setting up pictures and video', { do: 'engine-setup' }); }
  /** Download model files there: only ones a recipe lists, each at one commit and with its SHA-256. */
  addModels(id: string, files: readonly EngineFile[]): Promise<MachineView> { this.go(); return this.askEngine(id, 'starting a download', { do: 'engine-models', files }); }
  cancelEngine(id: string): Promise<MachineView> { return this.askEngine(id, 'stopping that', { do: 'engine-cancel' }, 45_000); }
  /** Take ComfyUI, its models and what it made away again. */
  removeEngine(id: string): Promise<MachineView> { return this.askEngine(id, 'removing pictures and video', { do: 'engine-remove' }, 150_000); }
  /** Delete what a run made there once it is here. */
  async tidy(id: string, files: ReadonlyArray<{ filename: string; subfolder: string; type: string }>, inputs: readonly string[]): Promise<void> {
    const link = this.of(id).link; if (link?.isOpen) await link.ask({ do: 'engine-clean', files, inputs });
  }
  private go(): void { const held = this.opts.pause?.holding(); if (held) throw coded(held, 'PAUSED'); }

  // ---- changes ----

  async add(body: { ssh?: unknown; label?: unknown }): Promise<MachineView> {
    if (typeof body.ssh !== 'string' || !MACHINE_SSH.test(body.ssh.trim())) throw coded('Enter a name from your SSH settings, or name@address.', 'BAD_REQUEST');
    const ssh = body.ssh.trim();
    if (this.machines.some((m) => m.ssh === ssh)) throw coded('That computer is already in the list.', 'CONFLICT');
    if (this.machines.length >= MACHINES_MAX) throw coded(`The list holds at most ${MACHINES_MAX} computers. Remove one first.`, 'CONFLICT');
    const label = text(body.label, 40) ?? ssh.replace(/^.*@/, '').slice(0, 40);
    const m: Machine = { id: machineSlug(label, this.machines.map((x) => x.id)), label, ssh, connect: true, servers: [], addedAt: new Date(this.now()).toISOString() };
    this.machines = [...this.machines, m]; this.save();
    await this.connect(m.id);
    return this.view(m);
  }
  /** One change at a time on a computer. A second is refused, whichever window, agent or list it comes from. */
  private async change<T>(id: string, what: string, fn: (m: Machine, l: Live) => Promise<T>): Promise<T> {
    const m = this.find(id), l = this.of(id);
    if (l.changing) throw coded(`Lattice Aspect is ${l.changing} on ${m.label}. Try again when that is done.`, 'CONFLICT');
    l.changing = what;
    try { return await fn(m, l); } finally { l.changing = undefined; }
  }
  private replace(m: Machine): Machine { this.machines = this.machines.map((x) => (x.id === m.id ? m : x)); this.save(); return m; }
  setConnect(id: string, on: boolean): Promise<MachineView> {
    return this.change(id, on ? 'connecting' : 'disconnecting', async (_, l) => {
      const m = this.replace({ ...this.find(id), connect: on });
      if (on) { l.tries = 0; if (l.phase === 'lost') this.set(l, 'connecting'); await this.connect(id); } else await this.disconnect(id);
      return this.view(m);
    });
  }
  /** Put this version's helper there (the person's own click), then connect. */
  installHelper(id: string): Promise<MachineView> { return this.change(id, 'setting up its helper', (m) => this.putHelper(m)); }
  private async putHelper(m: Machine): Promise<MachineView> {
    const id = m.id, { source, hash } = this.hash(), target = await (this.opts.resolve ?? resolveTarget)(m.ssh, this.opts.home);
    const r = await once(this.spawn, target, installCommand(hash, Buffer.byteLength(source)), source);
    if (!r.out.includes('LATTICE-INSTALLED')) throw coded(r.out.includes('LATTICE-NOT-INSTALLED') ? `The helper couldn’t be saved on ${m.label}. Check that its disk has room.` : sshProblem(r.err, m.label), 'UNAVAILABLE');
    await this.connect(id);
    return this.view(m);
  }
  /** The model servers set up there, to choose from. */
  async discover(id: string): Promise<{ found: FoundServer[] }> {
    const m = this.find(id), link = this.of(id).link;
    if (!link?.isOpen) throw coded(`${m.label} isn’t connected.`, 'UNAVAILABLE');
    return { found: (await link.ask<FoundServer[]>({ do: 'discover' }, 20_000)).filter((f) => f.unit !== ENGINE_UNIT) };
  }
  /** Use these of the servers it has. Each is looked up there, so a port or a path never comes from the page. */
  choose(id: string, body: { units?: unknown; labels?: unknown }): Promise<MachineView> { return this.change(id, 'changing the model servers', () => this.use(id, body)); }
  private async use(id: string, body: { units?: unknown; labels?: unknown }): Promise<MachineView> {
    const units = Array.isArray(body.units) ? [...new Set(body.units.filter((u): u is string => typeof u === 'string' && MACHINE_UNIT.test(u)))] : undefined;
    if (!units) throw coded('Choose the model servers to use.', 'BAD_REQUEST');
    if (units.length > MACHINE_SERVERS_MAX) throw coded(`Choose at most ${MACHINE_SERVERS_MAX} model servers on one computer.`, 'BAD_REQUEST');
    const labels = (body.labels && typeof body.labels === 'object' ? body.labels : {}) as Record<string, unknown>, { found } = await this.discover(id), m = this.find(id);
    const servers: MachineServer[] = [];
    for (const unit of units) {
      const f = found.find((x) => x.unit === unit), was = m.servers.find((x) => x.unit === unit);
      if (!f) throw coded(`${unit} is not a model server on ${m.label} any more.`, 'NOT_FOUND');
      const label = text(labels[unit], 60) ?? was?.label ?? f.label;
      const sid = was?.id ?? machineSlug(unit.replace(/\.service$/, ''), [...m.servers, ...servers].map((x) => x.id));
      servers.push({ id: sid, label, kind: f.kind, unit, port: f.port, healthPath: f.healthPath, endpointId: was?.endpointId ?? endpointIdOf(m.ssh, unit, sid), ...(was?.card ? { card: was.card } : {}), ...(was?.memoryMib ? { memoryMib: was.memoryMib } : {}) });
    }
    const next = this.replace({ ...m, servers });
    await this.connect(id); // the ports a connection carries are set when it opens
    return this.view(next);
  }

  /** What runs there now, on a connection that carries the right ports: looking can move a port, which connects again. */
  private async fresh(id: string, l: Live): Promise<{ m: Machine; link: MachineLink }> {
    for (let i = 0; i < 3; i++) {
      const m = this.find(id), link = l.link;
      if (!link?.isOpen) throw coded(`${m.label} isn’t connected.`, 'UNAVAILABLE');
      await this.beat(m, l, true);
      if (l.link === link && link.isOpen && !l.opening) return { m: this.find(id), link };
      await l.opening?.catch(() => undefined);
    }
    throw coded(`The connection to ${this.find(id).label} changed while Lattice Aspect looked at it. Try again.`, 'UNAVAILABLE');
  }
  /** Start a chosen server, once every question it raises has the person's answer (StartAnswers). */
  startServer(id: string, serverId: string, how: StartAnswers = {}): Promise<MachineView> {
    const name = this.serverOf(this.find(id), serverId).label;
    return this.change(id, `starting ${name}`, (_, l) => this.startNow(id, serverId, l, how));
  }
  private async startNow(id: string, serverId: string, l: Live, how: StartAnswers): Promise<MachineView> {
    const held = this.opts.pause?.holding(); if (held) throw coded(held, 'PAUSED');
    const ask = (message: string, current: StartQuestion) => coded(message, 'CONFIRM_REQUIRED', { current });
    const { m, link } = await this.fresh(id, l), s = this.serverOf(m, serverId), all = this.all(m), others = all.filter((x) => x.id !== s.id), at = (x: MachineServer) => l.servers.get(x.id), up = (x: MachineServer) => ['running', 'starting', 'stopping'].includes(at(x)?.state ?? '');
    if (at(s)?.other) throw coded(this.serverView(m, l, s).detail!, 'CONFLICT');
    if (up(s)) throw coded(`${s.label} is already ${at(s)!.state} on ${m.label}.`, 'CONFLICT');
    const unseen = all.filter((x) => (at(x)?.state ?? 'unknown') === 'unknown');
    if (unseen.length) throw coded(`Lattice Aspect couldn’t check ${unseen.map((x) => x.label).join(' and ')} on ${m.label}, so nothing was changed. Try again.`, 'UNAVAILABLE');
    const list = (now: Array<{ unit: string; run: string }>): RunningServer[] => now.flatMap((x) => { const o = others.find((y) => y.unit === x.unit); return o ? [{ id: o.id, label: o.label, run: x.run }] : []; });
    const said = how.switch ?? [], switching = (now: RunningServer[]) => {
      const many = now.length > 1, names = now.map((x) => x.label).join(' and ');
      return ask(!now.length ? `What runs on ${m.label} has changed, and nothing has to stop now. Nothing was changed.` : `${names} ${many ? 'are' : 'is'} running on ${m.label}. ${said.length ? 'That has changed since you were asked, so nothing was stopped. ' : ''}Choose Switch to stop ${many ? 'them' : 'it'} and start ${s.label}.`, { running: now });
    };
    const now = list(others.filter(up).map((x) => ({ unit: x.unit, run: at(x)!.run ?? '' })));
    if (now.length !== said.length || now.some((x) => !said.some((y) => y.id === x.id && y.run === x.run))) throw switching(now);
    // the card, read twice now: an earlier reading says nothing about a job that has begun since
    const look = () => link.ask<MachineReading>({ do: 'status', units: all.map((x) => x.unit) }).catch(() => undefined);
    const first = await look(); await new Promise((r) => setTimeout(r, this.opts.settleMs ?? SETTLE_MS));
    const doubts = startDoubts(m.label, s, first, await look());
    if (doubts.some((d) => !how.anyway?.includes(d.key))) throw ask(doubts.map((d) => d.text).filter(Boolean).join(' '), { doubts: doubts.map((d) => d.key) });
    const paused = this.opts.pause?.holding(); if (paused) throw coded(paused, 'PAUSED');
    // nobody is sent to a server that is about to stop
    for (const x of now) { const v = at(this.serverOf(m, x.id))!; l.servers.set(x.id, { ...v, state: 'stopping', reach: 'no' }); }
    if (now.length) this.changed();
    let r: StartAnswer;
    try { r = await link.ask<StartAnswer>({ do: 'start', unit: s.unit, among: others.map((x) => x.unit), stop: Object.fromEntries(now.map((x) => [this.serverOf(m, x.id).unit, x.run])), ...(how.recover ? { recover: true } : {}) }, 110_000); }
    catch (e) { await this.beat(m, l, true); this.changed(); throw e; }
    if (r.changed || r.limit) {
      await this.beat(m, l, true); this.changed();
      if (r.changed) throw r.state === 'running' || r.state === 'starting' ? coded(`${s.label} was just started on ${m.label} by something else.`, 'CONFLICT') : switching(list(r.running ?? []));
      throw ask(`${s.label} failed several times in a few minutes, so ${m.label} won’t start it for now. Its log says why.${r.stopped?.length ? ` ${now.map((x) => x.label).join(' and ')} had already stopped.` : ''}`, { recover: true });
    }
    l.servers.set(s.id, { state: 'running', reach: 'no', startedAt: this.now() });
    await this.beat(m, l, true); this.changed();
    void this.follow(m, l, s.id);
    return this.view(this.find(id));
  }
  /** Look every two seconds until a started server answers or its time is up. */
  private async follow(m: Machine, l: Live, serverId: string): Promise<void> {
    const link = l.link;
    while (!this.closed && link?.isOpen && l.link === link) {
      const v = l.servers.get(serverId);
      if (!v?.startedAt || v.reach !== 'no' || this.now() - v.startedAt >= START_LIMIT_MS) return;
      await new Promise((r) => setTimeout(r, 2_000).unref());
      if (l.link === link) await this.beat(m, l, false);
    }
  }
  stopServer(id: string, serverId: string): Promise<MachineView> {
    const s = this.serverOf(this.find(id), serverId);
    return this.change(id, `stopping ${s.label}`, async (m, l) => {
      if (!l.link?.isOpen) throw coded(`${m.label} isn’t connected.`, 'UNAVAILABLE');
      l.servers.set(s.id, { state: 'stopping', reach: 'no' }); this.changed();
      try { await l.link.ask({ do: 'stop', unit: s.unit }, 110_000); } finally { await this.beat(m, l, true); this.changed(); }
      return this.view(this.find(id));
    });
  }
  async log(id: string, serverId: string): Promise<{ lines: string[] }> {
    const m = this.find(id), s = this.serverOf(m, serverId), link = this.of(id).link;
    if (!link?.isOpen) throw coded(`${m.label} isn’t connected.`, 'UNAVAILABLE');
    return { lines: await link.ask<string[]>({ do: 'log', unit: s.unit }) };
  }
  /** Start and Stop as an agent's own conversation offers them: never past a card in use, never a switch. */
  async startEndpoint(id: string): Promise<void> { const f = this.byEndpoint(id); if (!f) throw coded('That model server is not in the list any more.', 'NOT_FOUND'); await this.startServer(f.m.id, f.s.id).catch((e: Error & { code?: string }) => { throw e.code === 'CONFIRM_REQUIRED' ? coded(`${e.message} That is yours to decide in Local models, Other computers.`, 'CONFLICT') : e; }); }
  async stopEndpoint(id: string): Promise<void> { const f = this.byEndpoint(id); if (!f) throw coded('That model server is not in the list any more.', 'NOT_FOUND'); await this.stopServer(f.m.id, f.s.id); }

  /** Take a computer out of the list. Its helper is removed too when it can be reached; its model servers are left as they are. */
  remove(id: string): Promise<{ removed: true; helperLeft: boolean }> { return this.change(id, 'removing its helper', (m) => this.takeOut(m)); }
  private async takeOut(m: Machine): Promise<{ removed: true; helperLeft: boolean }> {
    const id = m.id, had = this.of(id).phase;
    await this.disconnect(id);
    let gone = had === 'no-helper' && !this.of(id).outdated;
    if (!gone) try { gone = (await once(this.spawn, await (this.opts.resolve ?? resolveTarget)(m.ssh, this.opts.home), removeCommand(), '', 15_000)).out.includes('LATTICE-REMOVED'); } catch { /* it is off or away */ }
    this.machines = this.machines.filter((x) => x.id !== id); this.live.delete(id); this.save(); this.changed();
    return { removed: true, helperLeft: !gone };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.live.values()].map(async (l) => { l.turn++; clearTimeout(l.timer); clearInterval(l.beat); const link = l.link; l.link = undefined; await link?.close(); }));
  }
}

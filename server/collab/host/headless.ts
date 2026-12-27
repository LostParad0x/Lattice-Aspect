import fs from 'node:fs';
import path from 'node:path';
import { COLLAB_IPC_PROTOCOL, COLLAB_OPS, COLLAB_OP_DEADLINE_MS, type CollabBody, type CollabEvent, type CollabOp } from '../../../shared/collab/ipc.js';
import { EngineClient } from '../engine-client.js';
import { bindingService } from '../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../engine/host.js';
import { documentsService } from '../documents/entry.js';
import { lifecycleService } from '../lifecycle/engine.js';
import { roomService } from '../room/engine.js';
import { storeService } from '../store/engine-service.js';
import { answer, sweepReplies, takeRequests } from './control.js';
import { engineIdentityOf, hostDir, privilegeProblem, HostSetupError } from './device.js';

/**
 * The unattended host (Shared projects package 7B; BRIEF.md 13.5; docs/collab/HEADLESS-HOST.md): the same project engine
 * as the app's (the store, the binding, the documents, the room and the lifecycle services, in ENGINE_SERVICES' order),
 * run with no page, no service and no agents, so a project can stay available while its owner's PC is off.
 *
 * - It stores the projects it hosts and is trusted with their content; it is not a relay (it forwards nothing for others).
 * - It runs no agents and holds no provider sign-in: nothing in it starts a runtime, and its command line offers no way
 *   to submit a command, so it never offers an agent to a project.
 * - It refuses to run as root, SYSTEM or a machine account; one host per data folder (`host.lock`).
 * - Its identity is a device key and the person's delegation (host/device.ts), handed to its engine in memory.
 * - It listens only where it is told (`--listen`, or relays with `--relay-only`), and only while it hosts a project, as
 *   the app's engine does (architecture decision 12).
 * - Explicit start (this) and stop (`stop`, a file in its control folder; SIGINT and SIGTERM too), each bounded: a stop
 *   that does not finish in `stopMs` ends the process anyway.
 * - Health: `<data folder>/collab/host/status.json`, rewritten every two seconds while it runs (the `status` command reads
 *   it and checks the process is alive).
 */

export interface HeadlessOptions {
  /** The data folder (absolute): projects under `collab/projects`, the host's own files under `collab/host`. */
  dataDir: string;
  listen: string[];
  allowWildcard: boolean;
  relays: string[];
  relayOnly: boolean;
  /** How long a stop may take before the process ends anyway (10 s). */
  stopMs?: number;
  log?: (line: string) => void;
  build?: string;
}

/** What the command line may ask the running host. Changes the project for everyone only through the lifecycle's own ops. */
export const CONTROL_OPS: ReadonlySet<string> = new Set<CollabOp | 'host.stop' | 'host.health'>([
  'host.stop', 'host.health', 'status', 'net.status', 'project.list', 'project.status', 'project.create', 'project.invite', 'project.invite.cancel',
  'project.open', 'lifecycle.admin', 'lifecycle.backup.create', 'lifecycle.backup.list', 'lifecycle.retention.run', 'lifecycle.hosting.stop', 'lifecycle.hosting.resume',
]);

const statusFile = (dataDir: string) => path.join(hostDir(dataDir), 'status.json');
const lockFile = (dataDir: string) => path.join(hostDir(dataDir), 'host.lock');

export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export interface HostHealth {
  v: 1;
  pid: number;
  state: 'starting' | 'running' | 'stopping' | 'stopped';
  startedAt: number;
  at: number;
  deviceId: string | null;
  services: Array<{ name: string; state: string }>;
  net: { mode: string; listen: string[] };
  projects: Array<{ projectId: string; role: string; state: string; open: boolean }>;
  lastError: string | null;
}

export function readHealth(dataDir: string): (HostHealth & { alive: boolean; fresh: boolean }) | null {
  try {
    const h = JSON.parse(fs.readFileSync(statusFile(dataDir), 'utf8')) as HostHealth;
    return { ...h, alive: alive(h.pid), fresh: Date.now() - h.at < 10_000 };
  } catch { return null; }
}

/** Runs the host until it is stopped. Resolves with the exit code. */
export async function runHeadless(o: HeadlessOptions): Promise<number> {
  const say = (line: string) => { try { (o.log ?? ((l: string) => process.stdout.write(`${l}\n`)))(`[lattice-host] ${line}`); } catch { /* nowhere */ } };
  if (!path.isAbsolute(o.dataDir)) throw new HostSetupError('bad-data-dir', 'The data folder must be an absolute path.');
  const refused = privilegeProblem();
  if (refused) throw new HostSetupError('privileged', refused);
  if (!o.relayOnly && o.listen.length === 0) throw new HostSetupError('no-network', 'Name where the host listens (--listen, an IP address and TCP port), or relays with --relay-only.');
  if (o.relayOnly && o.relays.length === 0) throw new HostSetupError('no-network', 'Relay-only needs at least one --relay.');
  // checked before anything starts: the key file private, the delegation valid for this device
  const identity = engineIdentityOf(o.dataDir);
  fs.mkdirSync(hostDir(o.dataDir), { recursive: true, mode: 0o700 });
  // one host per data folder
  try {
    const held = Number(fs.readFileSync(lockFile(o.dataDir), 'utf8'));
    if (alive(held) && held !== process.pid) throw new HostSetupError('running', `A host already runs on this data folder (process ${held}).`);
  } catch (error) { if (error instanceof HostSetupError) throw error; }
  fs.writeFileSync(lockFile(o.dataDir), String(process.pid), { mode: 0o600 });

  const root = path.join(o.dataDir, 'collab');
  const startedAt = Date.now();
  let lastError: string | null = null;
  let state: HostHealth['state'] = 'starting';
  let exitCode = 0;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });

  // the engine, in this process, behind the same typed channel the app's service uses
  const toHost = new Set<(raw: unknown) => void>();
  const ref: { client: EngineClient | null } = { client: null };
  const channel: EngineChannel = {
    send: async (message) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => ref.client?.receive(copy)); },
    onMessage: (fn) => { toHost.add(fn); },
    onDisconnect: () => {},
    disconnect: () => {},
  };
  const client = new EngineClient({
    send: (message, callback) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); }); return true; },
  }, { onEvent: (e: CollabEvent) => { onEvent(e); } });
  ref.client = client;
  const build = o.build ?? 'headless';
  const host = new EngineHost({
    channel, build,
    services: [() => storeService({ root }), () => bindingService({ root, log: (l) => say(l) }), () => documentsService({ log: (l) => say(l) }), () => roomService({ log: (l) => say(l) }), () => lifecycleService({ log: (l) => say(l) })],
    exit: (code) => resolveExit(code), shutdownMs: Math.max(1_000, (o.stopMs ?? 10_000) - 2_000),
  });
  const request = <O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number) => client.request(op, body, ms ?? (COLLAB_OP_DEADLINE_MS as Record<string, number>)[op] ?? 15_000);
  const provide = async () => {
    try {
      const r = await request('identity.provide', engineIdentityOf(o.dataDir)) as { ok?: boolean; code?: string; message?: string };
      if (r.ok === false) { lastError = `identity: ${r.code}`; say(`The engine refused the host's identity (${r.code}).`); }
    } catch (error) { lastError = `identity: ${(error as { code?: string }).code ?? 'failed'}`; }
  };
  function onEvent(e: CollabEvent): void {
    if (e.event === 'identity-needed') void provide();
    if (e.event === 'collab-error') lastError = e.code;
  }

  host.boot();
  await request('hello', { protocol: COLLAB_IPC_PROTOCOL, build, heartbeatMs: 30_000 }, 30_000);
  const configured = await request('net.configure', {
    lan: o.relayOnly ? null : { listen: o.listen, allowWildcard: o.allowWildcard }, relays: o.relays, relayOnly: o.relayOnly, rendezvous: null, grant: null,
  }) as { ok?: boolean; code?: string; message?: string };
  if (configured.ok === false) { await host.shutdown('the network settings were refused', 1); throw new HostSetupError('bad-network', configured.message ?? 'The network settings were refused.'); }
  const provided = await request('identity.provide', identity) as { ok?: boolean; message?: string };
  if (provided.ok === false) { await host.shutdown('the identity was refused', 1); throw new HostSetupError('not-authorised', provided.message ?? 'The engine refused the host\'s identity.'); }
  state = 'running';
  say(`Running as device ${identity.deviceId} on ${o.dataDir}.`);

  const writeHealth = async () => {
    const health: HostHealth = { v: 1, pid: process.pid, state, startedAt, at: Date.now(), deviceId: identity.deviceId, services: host.serviceStates().map((s) => ({ name: s.name, state: s.state })), net: { mode: 'off', listen: [] }, projects: [], lastError };
    try {
      const net = await request('net.status', {}, 3_000) as { ok?: boolean; mode?: string; listen?: string[] };
      if (net.ok) health.net = { mode: String(net.mode), listen: (net.listen ?? []).slice(0, 16) };
      const list = await request('project.list', {}, 3_000) as { ok?: boolean; projects?: Array<{ projectId: string; role: string; state: string; open: boolean }> };
      if (list.ok) health.projects = (list.projects ?? []).map((p) => ({ projectId: p.projectId, role: p.role, state: p.state, open: p.open }));
    } catch { /* the engine is busy or stopping: the health says what it can */ }
    try { fs.writeFileSync(statusFile(o.dataDir), JSON.stringify(health), { mode: 0o600 }); } catch { /* next time */ }
  };

  let stopping: Promise<void> | null = null;
  const stop = (reason: string) => {
    stopping ??= (async () => {
      state = 'stopping';
      say(`Stopping: ${reason}.`);
      await writeHealth();
      // the hard bound: a stop that does not finish ends the process anyway
      const hard = setTimeout(() => { exitCode = 1; resolveExit(1); }, o.stopMs ?? 10_000);
      hard.unref?.();
      await host.shutdown(reason, 0);
    })();
    return stopping;
  };

  // the control folder: a few requests a pass, each body checked against its op's schema
  const serve = async () => {
    for (const r of takeRequests(o.dataDir)) {
      if (!CONTROL_OPS.has(r.op)) { answer(o.dataDir, { id: r.id, ok: false, error: { code: 'not-allowed', message: `The host does not take ${r.op} from its command line.` } }); continue; }
      if (r.op === 'host.stop') { answer(o.dataDir, { id: r.id, ok: true, result: { stopping: true } }); void stop('asked to stop'); continue; }
      if (r.op === 'host.health') { await writeHealth(); answer(o.dataDir, { id: r.id, ok: true, result: readHealth(o.dataDir) }); continue; }
      const op = r.op as CollabOp;
      const parsed = COLLAB_OPS[op].body.safeParse(r.body ?? {});
      if (!parsed.success) { answer(o.dataDir, { id: r.id, ok: false, error: { code: 'bad-request', message: `The ${op} request is not well formed.` } }); continue; }
      try { answer(o.dataDir, { id: r.id, ok: true, result: await request(op, parsed.data as never, op.startsWith('lifecycle.backup') ? 60_000 : undefined) }); }
      catch (error) { answer(o.dataDir, { id: r.id, ok: false, error: { code: String((error as { code?: string }).code ?? 'failed').slice(0, 48), message: 'The engine could not answer.' } }); }
    }
  };
  let busy = false;
  const pass = setInterval(() => {
    if (busy || stopping) return;
    busy = true;
    void serve().finally(() => { busy = false; });
  }, 200);
  const beat = setInterval(() => { if (!stopping) void writeHealth(); sweepReplies(o.dataDir); }, 2_000);
  await writeHealth();
  const onSignal = () => { void stop('a signal'); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const code = await exited;
  clearInterval(pass);
  clearInterval(beat);
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  state = 'stopped';
  try { fs.writeFileSync(statusFile(o.dataDir), JSON.stringify({ ...(readHealth(o.dataDir) ?? {}), alive: undefined, fresh: undefined, state, at: Date.now() }), { mode: 0o600 }); } catch { /* gone */ }
  try { if (Number(fs.readFileSync(lockFile(o.dataDir), 'utf8')) === process.pid) fs.rmSync(lockFile(o.dataDir), { force: true }); } catch { /* gone */ }
  say('Stopped.');
  return exitCode || code;
}

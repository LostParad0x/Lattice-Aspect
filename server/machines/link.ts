import type { ChildProcess } from 'node:child_process';
import type { MachineFacts, MachineServer, ServerKind, UnitState } from '../../shared/machines.js';
import { coded } from '../lib/http.js';
import { Gate } from './gate.js';
import { freePorts, runCommand, sshArgs, sshProblem, type SshSpawn, type SshTarget } from './ssh.js';

/**
 * One open connection to another computer (2026-12-22): one ssh process that runs the helper and carries the model
 * servers' ports. The helper ends when this process's input closes, so nothing is left there when Lattice Aspect quits,
 * is ended, or loses the network, and nothing is left listening here.
 */
export type LinkEnd = { kind: 'no-helper' | 'old-helper' | 'no-node' | 'failed' | 'lost'; detail: string };
/** One service there as the helper sees it now. `owns`: every program listening on its port is this service's; `taken`: another's is. */
export interface ServerLook { kind: ServerKind; port: number; state: UnitState; run?: string; owns?: boolean; taken?: boolean }
export const itsOwn = (look: ServerLook, s: MachineServer): boolean => look.state === 'running' && look.owns === true && look.port === s.port && look.kind === s.kind;
const HELLO_MS = 20_000, LINE_MAX = 1024 * 1024, PROTOCOL = 1;

export class MachineLink {
  facts?: MachineFacts;
  /** Each chosen server's port on this PC while the connection is open: only that service is reached through it (Gate). */
  readonly ports = new Map<string, number>();
  /** The same port as SSH carries it, whoever listens there. */
  readonly carried = new Map<string, number>();
  private readonly gates: Gate[] = [];
  private child?: ChildProcess;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private next = 1; private buffer = ''; private stderr = ''; private refusals = 0; private open = false; private ended = false;
  constructor(private readonly label: string, private readonly onEnd: (end: LinkEnd) => void) {}

  get isOpen(): boolean { return this.open; }
  /** How many times that computer's SSH refused to carry a port. */
  get refused(): number { return this.refusals; }

  async start(spawn: SshSpawn, target: SshTarget, hash: string, servers: readonly MachineServer[]): Promise<MachineFacts> {
    const local = await freePorts(servers.length);
    if (this.ended) throw coded('The connection was closed.', 'UNAVAILABLE');
    const child = spawn(sshArgs(target, servers.map((s, i) => ({ local: local[i]!, remote: s.port })), runCommand(hash)));
    this.child = child;
    const facts = await new Promise<MachineFacts>((resolve, reject) => {
      const timer = setTimeout(() => this.end({ kind: 'failed', detail: `${this.label} didn’t answer in time.` }), HELLO_MS);
      const settle = (end: LinkEnd) => { clearTimeout(timer); reject(Object.assign(coded(end.detail, 'UNAVAILABLE'), { end })); };
      this.settle = settle;
      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString('utf8');
        this.refusals += text.match(/administratively prohibited/g)?.length ?? 0;
        this.stderr = (this.stderr + text).slice(-8192);
      });
      child.stdin?.on('error', () => undefined);
      child.stdout?.on('data', (d: Buffer) => this.read(d, (facts) => {
        clearTimeout(timer); this.settle = undefined; this.open = true; this.facts = facts;
        servers.forEach((s, i) => this.carried.set(s.id, local[i]!));
        resolve(facts);
      }));
      child.once('error', () => this.end({ kind: 'failed', detail: 'This PC has no working SSH program. Install OpenSSH, then try again.' }));
      child.once('close', () => this.end(this.open ? { kind: 'lost', detail: `The connection to ${this.label} was lost.` } : { kind: 'failed', detail: sshProblem(this.stderr, this.label) }));
    });
    for (const [i, s] of servers.entries()) {
      const gate = await Gate.to(local[i]!, async () => itsOwn(await this.look(s, 5_000), s), `${s.label} is not the model server answering on ${this.label} now. See Local models, Other computers.`);
      if (!this.open) { gate.close(); const detail = `The connection to ${this.label} was lost.`; throw Object.assign(coded(detail, 'UNAVAILABLE'), { end: { kind: 'lost', detail } satisfies LinkEnd }); }
      this.gates.push(gate); this.ports.set(s.id, gate.port);
    }
    return facts;
  }
  look(s: MachineServer, timeoutMs?: number): Promise<ServerLook> { return this.ask<ServerLook>({ do: 'server', unit: s.unit }, timeoutMs); }
  private shut(): void { this.open = false; this.ports.clear(); this.carried.clear(); for (const g of this.gates.splice(0)) g.close(); }
  private settle?: (end: LinkEnd) => void;

  private read(d: Buffer, hello: (facts: MachineFacts) => void): void {
    this.buffer += d.toString('utf8');
    if (this.buffer.length > LINE_MAX) return this.end({ kind: 'failed', detail: `${this.label} sent something Lattice Aspect doesn’t understand.` });
    const lines = this.buffer.split('\n'); this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (t === 'LATTICE-NO-HELPER') return this.end({ kind: 'no-helper', detail: `${this.label} is reachable. It needs Lattice Aspect’s helper.` });
      if (t === 'LATTICE-OLD-HELPER') return this.end({ kind: 'old-helper', detail: `The helper on ${this.label} is from another version of Lattice Aspect.` });
      if (t === 'LATTICE-NO-NODE') return this.end({ kind: 'no-node', detail: `${this.label} needs Node.js 20 or later for the helper. Install it there, then connect again.` });
      let m: { hello?: { protocol?: number; problem?: string; os?: string; version?: string; node?: string }; id?: number; value?: unknown; error?: string };
      try { m = JSON.parse(t) as typeof m; } catch { continue; } // a login message
      if (!m || typeof m !== 'object') continue;
      if (m.hello) {
        if (m.hello.problem || m.hello.protocol !== PROTOCOL) return this.end({ kind: 'failed', detail: m.hello.problem ? `${this.label}: ${String(m.hello.problem).slice(0, 200)}` : `The helper on ${this.label} is from another version of Lattice Aspect.` });
        if (!this.open) hello({ os: String(m.hello.os ?? 'Linux').slice(0, 80), helper: String(m.hello.version ?? '').slice(0, 20), node: String(m.hello.node ?? '').slice(0, 20) });
        continue;
      }
      const w = typeof m.id === 'number' ? this.waiting.get(m.id) : undefined;
      if (!w) continue;
      this.waiting.delete(m.id!); clearTimeout(w.timer);
      if (m.error !== undefined) w.reject(coded(String(m.error).slice(0, 400), 'CONFLICT')); else w.resolve(m.value);
    }
  }

  /** One question to the helper. */
  ask<T>(q: Record<string, unknown> & { do: string }, timeoutMs = 10_000): Promise<T> {
    if (!this.open || !this.child?.stdin?.writable) return Promise.reject(coded(`${this.label} isn’t connected.`, 'UNAVAILABLE'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(coded(`${this.label} didn’t answer in time.`, 'UNAVAILABLE')); }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify({ ...q, id })}\n`);
    });
  }

  private end(end: LinkEnd): void {
    if (this.ended) return;
    this.ended = true; this.shut();
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(coded(end.detail, 'UNAVAILABLE')); }
    this.waiting.clear();
    this.finish();
    this.settle?.(end); this.settle = undefined;
    this.onEnd(end);
  }
  /** Closing the input ends the helper and then ssh; one that hasn't gone after two seconds is ended. Only our own child. */
  private finish(): void {
    const child = this.child; if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin?.end(); } catch { /* it is going already */ }
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); }, 2_000);
    timer.unref(); child.once('close', () => clearTimeout(timer));
  }
  /** Close on purpose: no word to onEnd. */
  async close(): Promise<void> {
    const child = this.child, was = this.ended;
    if (!was) { this.ended = true; this.shut(); for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(coded(`The connection to ${this.label} was closed.`, 'UNAVAILABLE')); } this.waiting.clear(); this.finish(); this.settle?.({ kind: 'lost', detail: 'The connection was closed.' }); this.settle = undefined; }
    if (child && child.exitCode === null && child.signalCode === null) await new Promise<void>((r) => { const t = setTimeout(r, 3_000); child.once('close', () => { clearTimeout(t); r(); }); });
  }
}

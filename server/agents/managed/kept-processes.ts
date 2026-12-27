import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Backend, KeptProcess, KeptProcessesView, RuntimeTree } from '../../../shared/unified.js';
import { writeDurable, type DurableWriter } from '../../orchestration/store.js';
import { coded } from '../../lib/http.js';
import { bounded } from '../../lib/process-scope.js';
import { jobAtExit, type RuntimeJobs } from './runtime-job.js';
import type { ProcessInspector } from './custody.js';

/**
 * Kept processes (the owner, 2026-11-20). Asked "when a Claude turn ends normally and leaves a background shell running,
 * should the app keep it as a named, stoppable process and free the folder, or end it with the turn?", he answered "Keep it,
 * free folder". So what a turn deliberately leaves running at its normal end stays running as a process the app owns:
 *
 *  - Held where the app can end its whole tree: the turn's own Windows job (runtime-job.ts holdAfterExit, claimed here), or,
 *    for a Local · Strata command, that command's job. A detached orphan is never kept: a turn whose job was not held at its
 *    exit, or whose leftovers cannot all be named by exact identity, is settled by the custody rules as before. A program
 *    a member started outside the job (Git Bash starts every native program that way, as the real turns of 2026-11-20
 *    measured: docs/research/kept-shells-proof-2026-11-20.md) is brought into it before the exit evidence is read, at each
 *    look and before each end (runtime-job.ts adoptMembers), so it is named and ended with the rest.
 *  - Separate from every later turn: each generation has its own job, so a later turn's Stop ends that turn's job only, and
 *    ending a kept process ends its job only.
 *  - Recorded (orchestration/kept-processes.json, beside custody.json, written durably): its conversation, turn, agent,
 *    folder, the commands the agent gave when its runtime says them, each process's exact identity (number, creation time,
 *    program), when it started and when it was kept.
 *  - Holding nothing: no folder, no send, no confirmation. Only an 'unproven' record holds its folder (holds()), exactly as an
 *    unidentified leftover's custody does: one whose process could not be proven ended after a restart or a lost job.
 *  - Ended by: its own Stop (stop), archiving its conversation (stopForSession), Quit (endAll). Not by a later turn's Stop,
 *    and not by Pause, which ends no owned process. Each end says what it did, or plainly that it could not.
 *  - Bounded: KEPT_PER_CONVERSATION and KEPT_IN_ALL. The next is refused before it starts where the runtime asks first
 *    (claude.ts: a background shell past the limit is refused with a sentence the agent sees); a turn that leaves one past the
 *    limit anyway is settled as before (custody), and no older one is ended to make room.
 *  - Looked at on a slow timer (KEPT_LOOK_MS) and when Runtime custody is opened, never in a loop: one whose job is empty is
 *    let go and its record dropped.
 *  - After a restart (reconcileAtBoot), or when its job is no longer held (a broker that went with a runtime Node's spawn
 *    started), each recorded process is looked at by its exact identity: gone, the record is dropped; still that process, it is
 *    ended by that identity and reported (re-adoption would need a job attach the broker allows only for this service's own
 *    fresh children); not provable, the record turns 'unproven' and holds its folder until the owner confirms. Nothing is
 *    ended by a number alone, by name or because time passed (rule 5).
 */
export const KEPT_PER_CONVERSATION = 4;
export const KEPT_IN_ALL = 12;
/** How often kept processes are looked at (their job's members): once a minute, and when Runtime custody is opened. */
export const KEPT_LOOK_MS = 60_000;
/** The longest one end of a kept process (its job's end, then a look) may take before it is reported unconfirmed. */
const STOP_MS = 15_000;
const FILE = 'kept-processes.json';
const CAP_RECORDS = KEPT_IN_ALL * 2;
export const KEPT_FULL = (conversation: boolean) => `Not started: ${conversation ? `this conversation already keeps ${KEPT_PER_CONVERSATION} processes it left running` : `Lattice Aspect already keeps ${KEPT_IN_ALL} processes agents left running`} (its limit for background processes kept after a turn). Run the command in the foreground, or ask the owner to stop one in Unfinished programs first. Nothing older was stopped to make room.`;

/** What the store needs of the job broker. adoptMembers (the kept-shells proof, real turns of 2026-11-20): a program a kept
 * Git Bash shell starts breaks away from the job, so each look brings what live members started outside it back in, and
 * Stop's end of the job does the same first (endJob's adopt). */
export type KeptJobs = Pick<RuntimeJobs, 'members' | 'endJob' | 'detach' | 'isAttached'> & Partial<Pick<RuntimeJobs, 'adoptMembers'>>;
/** One end's account, for the page and for Quit's record. */
export interface KeptStop { ended: boolean; text: string; record?: KeptProcess }

/**
 * Every runtime, the same rule (the owner's standing rule: a capability given to one runtime is swept across all eight). How
 * each can leave a process running at a normal turn end, and how that process is kept. A runtime handled otherwise fails
 * server/__tests__/kept-processes.test.ts, which checks each adapter's wiring against this table.
 */
export const KEPT_BY_RUNTIME = {
  claude: { leaves: 'its background shells (run_in_background), and anything a command starts that outlives Claude Code', kept: 'the turn\'s Windows job (claude.ts ownedTransport: ownedProcess with runtimeJobs), named by the background commands it gave; a program Git Bash started outside the job is brought into it first (runtime-job.ts adoptMembers)', measured: 'real turns of 2026-11-20 (docs/research/real-turn-proof-2026-11-20.md, check 9; docs/research/kept-shells-proof-2026-11-20.md, checks A to H): Claude Code waits for the shell, the SDK closes it about 5 s after the result, the shell is kept in the job, PowerShell and Bash alike',
    // measured by the real turns of the kept-shells proof (check C): Claude Code marks the shell's task stopped when the SDK
    // closes it, and the next turn's Claude Code emits that stored notification first; TaskStop on it was not tried
    nextTurn: 'its next turn is a new Claude Code process, which does not hold the earlier one\'s background tasks: TaskStop reaches only the turn that started it (read in Claude Code, not tried by a real turn), and a kept shell that ends later tells no Claude Code. The next turn first replays a notification that the shell\'s task "stopped" (stored when the SDK closed Claude Code, though the shell runs on; claude.ts passes over its result). Measured: the agent read the output file the shell\'s tool result named (its Read reaches the app\'s Claude temp folder) and saw the process with an ordinary command; the owner stops it in Runtime custody' },
  codex: { leaves: 'anything a shell command starts that outlives Codex (its unified exec sessions and detached programs alike)', kept: 'the turn\'s Windows job (codex.ts PinnedRpc → json-rpc.ts ownedProcess with runtimeJobs), named by its programs', measured: 'not by a real turn' },
  antigravity: { leaves: 'anything its commands start that outlives agy', kept: 'the turn\'s Windows job (antigravity.ts ownedProcess with runtimeJobs), named by its programs', measured: 'not by a real turn' },
  grok: { leaves: 'anything its commands start that outlives grok', kept: 'the turn\'s Windows job (grok.ts json-rpc.ts ownedProcess with runtimeJobs), named by its programs', measured: 'not by a real turn' },
  cursor: { leaves: 'Cursor (removed)', kept: 'Historical record', measured: 'not by a real turn' },
  opencode: { leaves: 'its private ACP server, which is ended after the wrapper exits only when the broker proves it is the same OpenCode program; tool-launched programs still running are kept', kept: 'the turn\'s Windows job is held after OpenCode\'s identity-checked root-exit cleanup (opencode.ts JsonRpcProcess endProgramAfterRootExit); Runtime custody names any non-OpenCode members it keeps', measured: 'fixture-tested: the broker ends two exact same-program private-server members, holds a distinct dev process, and forced Stop or Quit still ends the whole job' },
  'local-strata': { leaves: 'a server a finished run_command started and left in that command\'s job (local-command.ts)', kept: 'that command\'s own job (TurnCommands.closeAll with the turn\'s generation), named by the command the model gave', measured: 'stand-ins only' },
  'local-hermes': { leaves: 'its background processes and anything its commands start that outlives hermes acp', kept: 'the turn\'s Windows job (hermes.ts json-rpc.ts ownedProcess with runtimeJobs), named by its programs', measured: 'not by a real turn' },
} as const;

const now = () => new Date().toISOString();
const fileTime = (createdAt: string) => { try { return new Date(Number(BigInt(createdAt) / 10000n) - 11644473600000).toISOString(); } catch { return now(); } };
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
/** How a kept process is named in a sentence: its first command, else its programs. */
export function keptName(r: Pick<KeptProcess, 'commands' | 'processes'>): string {
  if (r.commands[0]) return `\`${r.commands[0].length > 120 ? `${r.commands[0].slice(0, 117)}...` : r.commands[0]}\``;
  const names = [...new Set(r.processes.map((p) => base(p.executable)))];
  return names.length ? names.slice(0, 3).join(', ') : 'its processes';
}
function validRecord(r: any): r is KeptProcess {
  const id = (p: any) => Number.isSafeInteger(p?.pid) && p.pid > 0 && /^\d{1,20}$/.test(p.createdAt) && typeof p.executable === 'string' && p.executable.length < 32768;
  return !!r && r.version === 1 && [r.id, r.sessionId, r.actionId, r.generation, r.agent, r.cwd, r.startedAt, r.keptAt, r.checkedAt, r.boot].every((v) => typeof v === 'string' && v.length < 2000)
    && ['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'].includes(r.provider) && path.isAbsolute(r.cwd)
    && Array.isArray(r.commands) && r.commands.length <= 8 && r.commands.every((c: unknown) => typeof c === 'string' && c.length <= 400)
    && Array.isArray(r.keys) && r.keys.length >= 1 && r.keys.length <= 8 && r.keys.every((k: unknown) => typeof k === 'string' && k.length < 200)
    && Array.isArray(r.processes) && r.processes.length <= 16 && r.processes.every(id) && Number.isSafeInteger(r.live) && r.live >= 0
    && ['kept', 'unproven'].includes(r.state) && (r.note === undefined || typeof r.note === 'string' && r.note.length <= 1000);
}

export class KeptProcesses {
  readonly file: string;
  private records: KeptProcess[] = [];
  /** Set when the ledger cannot be read: every writer is held until the owner sets the file aside (setAside). */
  unavailable?: string;
  private readonly stopping = new Map<string, Promise<KeptStop>>();
  private looking?: Promise<void>;
  private lookedAt = 0;
  /** What was ended or dropped lately, and why (in memory, the last 20): Runtime custody shows it. */
  private readonly recent: KeptProcessesView['recent'] = [];
  /** Told after every change, so the page's stream refreshes. */
  changed?: () => void;
  constructor(dir: string, private readonly boot: string, private readonly jobs: KeptJobs, private readonly inspect: ProcessInspector, private readonly writer: DurableWriter = writeDurable) {
    this.file = path.join(dir, FILE);
    if (!fs.existsSync(this.file)) return;
    try {
      if (fs.statSync(this.file).size > 1_000_000) throw new Error('it is larger than its bound');
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value?.version !== 1 || !Array.isArray(value.records) || value.records.length > CAP_RECORDS || !value.records.every(validRecord)) throw new Error('its version or a record is not one this build knows');
      this.records = value.records;
    } catch (error) { this.unavailable = `Kept processes cannot be read safely (${(error as Error).message}): ${this.file}. No agent that edits files can start until you look at what agents left running and set that file aside in Unfinished programs.`; }
  }
  private save() {
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    this.writer(this.file, JSON.stringify({ version: 1, records: this.records }));
  }
  private change(fn: () => void) {
    const before = this.records.map((r) => structuredClone(r));
    fn();
    try { this.save(); } catch (error) { this.records = before; throw error; }
    try { this.changed?.(); } catch { /* observation only */ }
  }
  private say(text: string, sessionId?: string) { this.recent.unshift({ at: now(), ...(sessionId ? { sessionId } : {}), text }); this.recent.length = Math.min(this.recent.length, 20); }
  list(): KeptProcess[] { return this.records.map((r) => structuredClone(r)); }
  forSession(sessionId: string): KeptProcess[] { return this.records.filter((r) => r.sessionId === sessionId).map((r) => structuredClone(r)); }
  has(sessionId: string) { return this.records.some((r) => r.sessionId === sessionId); }
  view(): KeptProcessesView { return { processes: this.list(), limits: { perConversation: KEPT_PER_CONVERSATION, inAll: KEPT_IN_ALL }, recent: [...this.recent], ...(this.unavailable ? { unavailable: this.unavailable } : {}) }; }
  /** How many more this conversation, and the app in all, may keep. */
  room(sessionId: string) { return this.unavailable ? { conversation: 0, all: 0 } : { conversation: Math.max(0, KEPT_PER_CONVERSATION - this.records.filter((r) => r.sessionId === sessionId).length), all: Math.max(0, KEPT_IN_ALL - this.records.length) }; }
  /** What holds a folder: an unproven record (its folder), or a ledger that cannot be read (every folder). */
  holds(): Array<{ sessionId: string; actionId: string; cwd: string; every?: true }> {
    if (this.unavailable) return [{ sessionId: '', actionId: '', cwd: '', every: true }];
    return this.records.filter((r) => r.state === 'unproven').map((r) => ({ sessionId: r.sessionId, actionId: r.actionId, cwd: r.cwd }));
  }

  /**
   * Keep what a turn left running at its normal end: the jobs the service has claimed (runtime-job.ts claimHeld), with their
   * exit evidence. Throws when the ledger cannot be read or saved, or when the room is gone; the caller then lets the jobs go
   * as before. Every survivor must be named by exact identity (the caller checks; checked again here).
   */
  keep(input: { sessionId: string; actionId: string; generation: string; provider: Backend; agent: string; cwd: string; keys: string[]; atExit: Array<NonNullable<RuntimeTree['atExit']>>; commands: string[] }): KeptProcess {
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    const room = this.room(input.sessionId);
    if (!room.conversation || !room.all) throw coded(KEPT_FULL(!room.conversation), 'CONFLICT');
    const survivors = input.atExit.flatMap((e) => e.survivors ?? []);
    const processes = survivors.filter((s): s is typeof s & { executable: string } => !!s.executable).map((s) => ({ pid: s.pid, createdAt: s.createdAt, executable: s.executable }));
    const live = input.atExit.reduce((n, e) => n + e.live, 0);
    if (!live || processes.length !== live || processes.length > 16) throw coded('What the turn left running cannot all be named by exact identity, so it is not kept.', 'CONFLICT');
    const oldest = processes.map((p) => p.createdAt).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))[0]!;
    const record: KeptProcess = { version: 1, id: randomUUID(), sessionId: input.sessionId, actionId: input.actionId, generation: input.generation, provider: input.provider, agent: input.agent.slice(0, 160), cwd: input.cwd, commands: [...new Set(input.commands.map((c) => c.slice(0, 400)))].slice(0, 8), keys: input.keys.slice(0, 8), processes, live, startedAt: fileTime(oldest), keptAt: now(), checkedAt: now(), boot: this.boot, state: 'kept' };
    this.change(() => { this.records.push(record); });
    return structuredClone(record);
  }

  /** Stop one kept process: its whole job ended, then let go; one whose job is no longer held is ended by the exact identity
   * of each recorded process. Says what it did, or plainly that it could not. Concurrent Stops of one share one end. */
  stop(id: string, why = 'you stopped it'): Promise<KeptStop> {
    const running = this.stopping.get(id); if (running) return running;
    const record = this.records.find((r) => r.id === id);
    if (!record) return Promise.resolve({ ended: true, text: 'It has already ended; nothing was left to stop.' });
    const p = bounded(this.end(record, why), STOP_MS, 'Ending it was not confirmed in time.').catch((error) => {
      const text = `${keptName(record)} could not be ended: ${(error as Error).message} It is still listed; Stop again, or quit Lattice Aspect, which ends it.`;
      try { this.change(() => { const r = this.records.find((x) => x.id === id); if (r) r.note = text.slice(0, 1000); }); } catch { /* listed as it was */ }
      return { ended: false, text, record: this.records.find((x) => x.id === id) };
    }).finally(() => this.stopping.delete(id));
    this.stopping.set(id, p);
    return p;
  }
  private async end(record: KeptProcess, why: string): Promise<KeptStop> {
    const held = record.state === 'kept' && record.keys.every((key) => this.jobs.isAttached(key));
    if (held) {
      const results = await Promise.all(record.keys.map((key) => this.jobs.endJob(key, { adopt: true })));
      const left = (await Promise.all(record.keys.map(async (key) => jobAtExit(await this.jobs.members(key))?.live ?? -1))).reduce((n, l) => (l < 0 || n < 0 ? -1 : n + l), 0);
      if (results.every((r) => r.result === 'ended') && left === 0) {
        for (const key of record.keys) this.jobs.detach(key);
        const text = `Ended ${keptName(record)} (${why}): its whole Windows job, ${record.live} process${record.live === 1 ? '' : 'es'} when last looked at.`;
        this.drop(record, text);
        return { ended: true, text };
      }
      const text = `${keptName(record)} was not confirmed ended (${results.map((r) => r.result).join(', ')}${left > 0 ? `; ${left} still running` : left < 0 ? '; its job could not be read' : ''}). It is still listed and still held in its job; Stop again, or quit Lattice Aspect, which ends it.`;
      this.change(() => { const r = this.records.find((x) => x.id === record.id); if (r) r.note = text; });
      return { ended: false, text, record: this.records.find((x) => x.id === record.id) };
    }
    return this.byIdentity(record, why);
  }
  /** Each recorded process by its exact identity: gone or reused, nothing to do; still that process, ended by that identity;
   * not provable (unreadable, or still there after the end), the record turns unproven and holds its folder. */
  private async byIdentity(record: KeptProcess, why: string): Promise<KeptStop> {
    let ended = 0, unproven = 0;
    for (const p of record.processes) {
      const look = await this.inspect(p.pid, p, false);
      if (look.state === 'gone' || look.state === 'reused') continue;
      if (look.state === 'same') { const end = await this.inspect(p.pid, p, true); if (end.state === 'gone') { ended++; continue; } }
      unproven++;
    }
    for (const key of record.keys) { try { this.jobs.detach(key); } catch { /* nothing held */ } }
    if (!unproven) {
      const text = ended ? `Ended ${keptName(record)} (${why}) by the exact identity of ${ended === 1 ? 'its process' : `each of its ${ended} processes`}: its job was no longer held, so a process it started after it was last looked at may still run.` : `${keptName(record)} had already ended (${why}).`;
      this.drop(record, text);
      return { ended: true, text };
    }
    const text = `${keptName(record)}: ${unproven} of its processes could not be proven ended (${why}), so its folder ${record.cwd} stays locked until you check and confirm it in Unfinished programs.`;
    this.change(() => { const r = this.records.find((x) => x.id === record.id); if (r) { r.state = 'unproven'; r.note = text.slice(0, 1000); r.checkedAt = now(); } });
    this.say(text, record.sessionId);
    return { ended: false, text, record: this.records.find((x) => x.id === record.id) };
  }
  private drop(record: KeptProcess, text: string) {
    this.say(text, record.sessionId);
    try { this.change(() => { this.records = this.records.filter((r) => r.id !== record.id); }); }
    catch { this.records = this.records.filter((r) => r.id !== record.id); /* ended: a record left on disk is reconciled at the next start */ }
  }
  /** Archive (its conversation's), and the end of anything else that takes a conversation away. */
  async stopForSession(sessionId: string, why: string): Promise<KeptStop[]> { return Promise.all(this.records.filter((r) => r.sessionId === sessionId && r.state === 'kept').map((r) => this.stop(r.id, why))); }
  /** Quit: every kept process ends with the app (its job would end with the broker anyway; this says so and drops the record). */
  async endAll(why: string): Promise<KeptStop[]> { return Promise.all(this.records.filter((r) => r.state === 'kept').map((r) => this.stop(r.id, why))); }

  /** The slow look (and Runtime custody's on demand, at most every few seconds): an empty job is let go and its record
   * dropped; a live one has its processes refreshed; one whose job is no longer held is settled by exact identity. */
  look(force = false): Promise<void> {
    if (this.looking) return this.looking;
    if (!force && Date.now() - this.lookedAt < 5_000) return Promise.resolve();
    this.looking = (async () => {
      for (const record of [...this.records]) {
        if (record.state !== 'kept' || this.stopping.has(record.id)) continue;
        if (!record.keys.every((key) => this.jobs.isAttached(key))) { await this.byIdentity(record, 'its job was no longer held by Lattice Aspect'); continue; }
        const exits = await Promise.all(record.keys.map(async (key) => { await this.jobs.adoptMembers?.(key); return jobAtExit(await this.jobs.members(key)); }));
        if (exits.some((e) => !e)) continue;
        const live = exits.reduce((n, e) => n + e!.live, 0);
        if (!live) { for (const key of record.keys) this.jobs.detach(key); this.drop(record, `${keptName(record)} ended by itself.`); continue; }
        const processes = exits.flatMap((e) => e!.survivors ?? []).filter((s) => !!s.executable).slice(0, 16).map((s) => ({ pid: s.pid, createdAt: s.createdAt, executable: s.executable! }));
        const same = live === record.live && processes.length === record.processes.length && processes.every((p, i) => p.pid === record.processes[i]?.pid && p.createdAt === record.processes[i]?.createdAt);
        if (same) { record.checkedAt = now(); continue; }
        try { this.change(() => { const r = this.records.find((x) => x.id === record.id); if (r) { r.live = live; r.processes = processes.length ? processes : r.processes; r.checkedAt = now(); } }); } catch { /* the earlier identities stay on record */ }
      }
    })().finally(() => { this.looking = undefined; this.lookedAt = Date.now(); });
    return this.looking;
  }
  /** At the service's start: a record from an earlier start has no job here (its broker went with that start, and with it
   * normally its processes): each is settled by the exact identity of its processes. */
  async reconcileAtBoot(): Promise<void> {
    for (const record of this.records.filter((r) => r.boot !== this.boot && r.state === 'kept')) await this.byIdentity(record, 'Lattice Aspect started again');
  }
  /** The owner's word that an unproven one has ended (Runtime custody, his note): its record is dropped and its folder freed. */
  attest(id: string, note: string): KeptStop {
    const record = this.records.find((r) => r.id === id);
    if (!record || record.state !== 'unproven') throw coded('Only a program that couldn\'t be confirmed stopped is confirmed this way. Open Unfinished programs again.', 'STALE');
    if (note.trim().length < 10 || note.length > 1000) throw coded('Say what you checked (at least 10 characters).', 'BAD_REQUEST');
    const text = `You confirmed ${keptName(record)} has ended: ${note.trim()}`;
    this.change(() => { this.records = this.records.filter((r) => r.id !== id); });
    this.say(text, record.sessionId);
    return { ended: true, text };
  }
  /** A ledger that cannot be read, set aside by the owner (renamed, never deleted), after he has looked at what was left. */
  setAside(note: string): { file: string } {
    if (!this.unavailable) throw coded('The kept processes ledger is readable; nothing was set aside.', 'CONFLICT');
    if (note.trim().length < 10 || note.length > 1000) throw coded('Say what you checked (at least 10 characters).', 'BAD_REQUEST');
    const aside = `${this.file}.unreadable-${now().replace(/[:.]/g, '-')}`;
    fs.renameSync(this.file, aside);
    this.unavailable = undefined; this.records = [];
    this.say(`You set the unreadable kept processes ledger aside as ${aside}: ${note.trim()}`);
    try { this.changed?.(); } catch { /* observation only */ }
    return { file: aside };
  }
}

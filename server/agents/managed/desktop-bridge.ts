import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { HeldBy, ManagedSession } from '../../../shared/unified.js';
import { coded } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import { resolveBinary, type ResolvedBinary } from '../../providers/common.js';
import { appSessionMap, readAppIndex } from '../app-index.js';
import { readCodexIndex } from '../codex-index.js';
import { findTranscript, type AgentDirs } from '../transcripts.js';
import { MAX_RESTORE_BYTES, restoreClaudeTranscript } from './claude.js';

/**
 * One session, two front ends: the Claude-app bridge (wave 5 P1, 2026-11-05; docs/NATIVE-AGENTS-EXPERIMENTS.md, shape C).
 *
 * A managed Claude agent can be handed to the Claude desktop app (`claude --desktop --resume <id>`, which the app adopts
 * in place under the same session id, E3) and taken back once the app has let it go (Archive, or Delete, E2/E4). One
 * writer at a time:
 *  - Custody comes from Claude Code's live-session registry, <CLAUDE_HOME>/sessions/<pid>.json. Only `pid`, `sessionId`
 *    and `name` are taken from each file; the <pid>.<hash>.key files beside them are never opened (their names do not
 *    match). An entry counts only while its process is alive. The check is made again right before a managed turn spawns,
 *    and a lock is held for the turn (until its runtime has exited), so an Open and a turn never overlap.
 *  - A session handed to the app stays the app's until it is released: archived in the app (its index says so), deleted
 *    there (the app writes <id>.desktop-released.json beside the transcript and removes the transcript, E4; the marker
 *    counts as a release), or never adopted (the app's index does not list it two minutes after the hand-over). Until
 *    then Agentic OS runs no turn in it, even when no app process holds it at that moment: the app starts one as soon as
 *    a message is sent there (E2).
 *  - Before any hand-over the transcript is copied into Agentic OS's own data, and the copy is refreshed while the app
 *    has it, because a Delete in the app erases the transcript. Take-back after a Delete restores that copy.
 *  - From the app's index only its six allowed fields are read (app-index.ts), never its credential fields.
 * Codex needs no hand-over (the Codex app and the managed app-server share one thread store, E6): a thread whose newest
 * turn ran in another Codex front end is shown as living there too, with the permissions that turn_context recorded.
 * Nothing here opens a link, sends a message or starts anything on its own: an Open is one POST from the user's click.
 */

export type BridgeDirs = Pick<AgentDirs, 'claudeProjects' | 'codexSessions' | 'claudeApp' | 'claudeSessions'>;
/** A live-session registry entry: names and pids only. */
export interface RegistryEntry { pid: number; sessionId: string; name?: string }
export interface LaunchCommand { file: string; args: string[]; cwd: string; via: 'windows-terminal' | 'console'; verbatim?: boolean; shown: string }
export type Launcher = (command: LaunchCommand, env: NodeJS.ProcessEnv) => void;

interface Handoff {
  v: 1; sessionId: string; nativeId: string; cwd: string; transcript: string; openedAt: string; openedBytes: number;
  copy: { file: string; at: string; bytes: number }; launch: { via: LaunchCommand['via']; shown: string };
  returnedAt?: string; restored?: boolean;
}

const REGISTRY_FILE = /^\d{1,10}\.json$/;
const REGISTRY_MAX = 64 * 1024;
const MARKER_MAX = 4 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long after a hand-over the app's index must list the conversation before it counts as never adopted. */
export const ADOPTION_GRACE_MS = 2 * 60_000;
/** How often the copy of a handed-over transcript is refreshed while the app has it. */
const COPY_REFRESH_MS = 60_000;
const KEEP_COPIES = 3;
const CODEX_TAIL = 256 * 1024;

/** Every live registry entry, by session id. Only names and pids are read; *.key files never are. */
export function readRegistry(dir: string | undefined, alive: (pid: number) => boolean = pidAlive): Map<string, RegistryEntry> {
  return readRegistryWith(dir, alive);
}
/** The same, leaving out the entries of the given processes (package C, 2026-11-13: Agentic OS's own runtimes of a session,
 * which Claude Code registers as it registers every live session, so they are no other front end holding it). */
export function readRegistryWith(dir: string | undefined, alive: (pid: number) => boolean = pidAlive, except: readonly number[] = []): Map<string, RegistryEntry> {
  const out = new Map<string, RegistryEntry & { mtimeMs: number }>();
  if (!dir) return new Map();
  let base: string, names: fs.Dirent[];
  try { base = fs.realpathSync.native(dir); names = fs.readdirSync(base, { withFileTypes: true }); } catch { return new Map(); }
  for (const ent of names) {
    if (!ent.isFile() || !REGISTRY_FILE.test(ent.name)) continue;
    const file = path.join(base, ent.name);
    let st: fs.Stats, raw: unknown;
    try {
      st = fs.lstatSync(file);
      if (!st.isFile() || st.size > REGISTRY_MAX || !isInside(base, fs.realpathSync.native(file))) continue;
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { continue; }
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const pid = typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 0 ? r.pid : Number(ent.name.slice(0, -5));
    if (typeof r.sessionId !== 'string' || !UUID.test(r.sessionId) || String(pid) !== ent.name.slice(0, -5) || !alive(pid) || except.includes(pid)) continue;
    const entry = { pid, sessionId: r.sessionId.toLowerCase(), ...(typeof r.name === 'string' && r.name.trim() ? { name: r.name.trim().slice(0, 120) } : {}), mtimeMs: st.mtimeMs };
    if ((out.get(entry.sessionId)?.mtimeMs ?? -1) < st.mtimeMs) out.set(entry.sessionId, entry);
  }
  return new Map([...out].map(([id, { mtimeMs: _, ...e }]) => [id, e]));
}

/** A pid is alive when signal 0 reaches it; EPERM means it exists but belongs to someone else. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The environment `claude --desktop` starts with: Agentic OS's own, without any inherited CLAUDE_* or ANTHROPIC_*
 * variable (E3: an inherited desktop-session environment made a probe record itself as the app's own). CLAUDE_CONFIG_DIR
 * stays: it says where the session's transcript is. */
export function desktopEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && (/^CLAUDE_CONFIG_DIR$/i.test(k) || !/^(CLAUDE|ANTHROPIC)|^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/i.test(k))));
}

/** `claude --desktop --resume <id>` refuses to run without a terminal (E3), so it starts in one: Windows Terminal when
 * installed (as Open in terminal does), else a console window from `start`. Only checked values reach the command. */
export function desktopLaunch(bin: ResolvedBinary, nativeId: string, cwd: string, terminal: string | undefined, platform: string = process.platform, comspec = process.env.ComSpec): LaunchCommand {
  if (!UUID.test(nativeId)) throw coded('Not a Claude session id.', 'BAD_REQUEST');
  if (platform !== 'win32') throw coded('Opening in the Claude app is set up for Windows only on this build.', 'UNSUPPORTED');
  const argv = [...(bin.prefixArgs ?? []), '--desktop', '--resume', nativeId];
  const shown = `claude --desktop --resume ${nativeId}`;
  // Windows Terminal reads `;` as the start of another command, so a value holding one goes through the console instead
  if (terminal && ![cwd, bin.path, ...argv].some(v => v.includes(';'))) return { file: terminal, args: ['-d', cwd, bin.path, ...argv], cwd, via: 'windows-terminal', shown };
  const bad = [cwd, bin.path, ...argv].find(v => /["%\r\n]/.test(v));
  if (bad !== undefined) throw coded('The Claude CLI or the working folder has a character a console command cannot carry. Nothing was opened.', 'UNSUPPORTED');
  const q = (v: string) => `"${v}"`;
  return { file: comspec || 'cmd.exe', args: ['/d', '/s', '/c', `"start "Claude" /d ${q(cwd)} ${[bin.path, ...argv].map(q).join(' ')}"`], cwd, via: 'console', verbatim: true, shown };
}

const defaultLauncher: Launcher = (c, env) => {
  const child = c.via === 'windows-terminal'
    ? spawn(c.file, c.args, { cwd: c.cwd, detached: true, stdio: 'ignore', windowsHide: false, env })
    : spawn(c.file, c.args, { cwd: c.cwd, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: !!c.verbatim, env });
  child.on('error', () => undefined);
  child.unref();
};

const SANDBOX: Record<string, string> = { 'danger-full-access': 'full access', 'workspace-write': 'workspace write', 'read-only': 'read only' };
const APPROVAL: Record<string, string> = { never: 'never asks', 'on-request': 'asks on request', 'on-failure': 'asks on failure', untrusted: 'asks for untrusted commands' };
/** turn_context's sandbox and approval, in words. */
export function codexPermissions(sandbox?: string, approval?: string): string | undefined {
  const parts = [sandbox ? SANDBOX[sandbox] ?? sandbox : undefined, approval ? APPROVAL[approval] ?? `approval ${approval}` : undefined].filter(Boolean);
  return parts.length ? parts.join(', ') : undefined;
}

/** The newest turn_context in a rollout's tail: when it was written and the policy it ran with. */
export function lastTurnContext(file: string): { at?: string; sandbox?: string; approval?: string } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd), len = Math.min(st.size, CODEX_TAIL), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.includes('"turn_context"')) continue;
      try {
        const r = JSON.parse(line) as { type?: string; timestamp?: string; payload?: { sandbox_policy?: unknown; approval_policy?: unknown } };
        if (r.type !== 'turn_context') continue;
        const sp = r.payload?.sandbox_policy, sandbox = typeof sp === 'string' ? sp : sp && typeof sp === 'object' && typeof (sp as { type?: unknown }).type === 'string' ? (sp as { type: string }).type : undefined;
        const approval = typeof r.payload?.approval_policy === 'string' ? r.payload.approval_policy : undefined;
        return { ...(typeof r.timestamp === 'string' ? { at: r.timestamp } : {}), ...(sandbox ? { sandbox: sandbox.slice(0, 40) } : {}), ...(approval ? { approval: approval.slice(0, 40) } : {}) };
      } catch { /* a partial first line of the tail */ }
    }
    return undefined;
  } catch { return undefined; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const kb = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const when = (iso?: string) => iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'earlier';

export class DesktopBridge {
  private readonly dir: string;
  private readonly launcher: Launcher;
  private readonly alive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly terminal: () => string | undefined;
  private readonly locks = new Set<string>();
  private readonly codexCache = new Map<string, { key: string; at: number; value?: HeldBy }>();
  private readonly rollouts = new Map<string, { file?: string; at: number }>();
  private registryRead?: { at: number; stamp: number; entries: Map<string, RegistryEntry> };

  constructor(private readonly opts: { dirs: BridgeDirs; dataDir: string; launch?: Launcher; alive?: (pid: number) => boolean; now?: () => number; terminal?: () => string | undefined }) {
    this.dir = path.join(opts.dataDir, 'managed-desktop');
    this.launcher = opts.launch ?? defaultLauncher;
    this.alive = opts.alive ?? pidAlive;
    this.now = opts.now ?? Date.now;
    this.terminal = opts.terminal ?? (() => process.platform === 'win32' ? resolveBinary('wt')?.path : undefined);
  }

  /** Who else holds this managed session now; undefined when only Agentic OS does. `ownTurn`: a turn of Agentic OS's own
   * is running, so registry entries naming the session are its own runtime's. `own`: the processes of Agentic OS's own
   * runtime of this session, left out as assertWritable leaves them out, so the page is told what the write gates see. */
  heldBy(s: ManagedSession, o: { ownTurn: boolean; lastOwnEnd?: string; own?: readonly number[] }): HeldBy | undefined {
    if (s.provider === 'codex') return this.codexHeld(s, o);
    if (s.provider !== 'claude' || !s.binding.nativeId) return undefined;
    return this.claudeHeld(s, o.ownTurn, false, o.own);
  }

  /** Refuses a managed turn while another front end holds the session or it has not been taken back. The registry is
   * read afresh. */
  assertWritable(s: ManagedSession, own: readonly number[] = []): void {
    // own: the processes of Agentic OS's own runtime of this session (its custody's recorded identities), whose registry
    // entries are its own and not another front end's (package C: a runtime started ahead of a send, and a turn's own
    // runtime at the check before its input, are registered by Claude Code like any session)
    const held = s.provider === 'claude' && s.binding.nativeId ? this.claudeHeld(s, false, true, own) : undefined;
    if (held?.blocksSend) throw coded(`${held.label}. ${held.detail}`, 'CONFLICT');
  }

  /** The custody check again, right before a managed Claude turn spawns, and the lock for the turn. The returned
   * function releases it; it is called when the turn's runtime has exited. */
  beginTurn(s: ManagedSession, own: readonly number[] = []): () => void {
    if (s.provider !== 'claude' || !s.binding.nativeId) return () => undefined;
    const release = this.lock(s.binding.nativeId, 'turn');
    try { this.assertWritable(s, own); } catch (error) { release(); throw error; }
    return release;
  }

  /** Open in Claude app: copy the transcript into Agentic OS's data, record the hand-over, then start
   * `claude --desktop --resume <id>` in a terminal. The caller has checked that the user asked for it. */
  open(s: ManagedSession, bin: ResolvedBinary | undefined): { heldBy?: HeldBy; command: string; via: LaunchCommand['via'] } {
    if (s.provider !== 'claude') throw coded('Only managed Claude agents open in the Claude app.', 'BAD_REQUEST');
    if (s.archivedAt) throw coded('Restore this agent before opening it in the Claude app.', 'CONFLICT');
    const nativeId = s.binding.nativeId;
    if (!nativeId || !UUID.test(nativeId)) throw coded('This agent has no Claude session yet. Send its first message here, then open it in the Claude app.', 'CONFLICT');
    if (!bin) throw coded('The Claude CLI was not found, so the Claude app cannot be asked to open this conversation.', 'UNAVAILABLE');
    const release = this.lock(nativeId, 'open');
    try {
      const held = this.claudeHeld(s, false, true);
      if (held?.state === 'holding' && held.holder === 'claude-code') throw coded(`${held.label}. ${held.detail}`, 'CONFLICT');
      const transcript = findTranscript(this.opts.dirs as AgentDirs, 'claude', nativeId);
      if (!transcript) throw coded('This agent’s Claude transcript was not found, so it was not handed to the Claude app. Nothing was opened.', 'NOT_FOUND');
      const command = desktopLaunch(bin, nativeId, s.cwd, this.terminal());
      const prior = this.record(s.id), again = prior && !prior.returnedAt && prior.nativeId === nativeId;
      const copy = this.copy(s.id, nativeId, transcript);
      const record: Handoff = again ? { ...prior, transcript, copy } : { v: 1, sessionId: s.id, nativeId, cwd: s.cwd, transcript, openedAt: new Date(this.now()).toISOString(), openedBytes: copy.bytes, copy, launch: { via: command.via, shown: command.shown } };
      // Recorded before the launch: from here on Agentic OS treats the session as the app's.
      this.write(record);
      this.launcher(command, desktopEnvironment(process.env));
      return { heldBy: this.claudeHeld(s, false, true), command: command.shown, via: command.via };
    } finally { release(); }
  }

  /** When this session was last handed to the Claude app, if ever (lean deliveries, 2026-11-13: what it was told before
   * may not be what it holds after the app had it). Read from the hand-over's own record. */
  handedAt(sessionId: string): string | undefined { return this.record(sessionId)?.openedAt; }

  /** Take-back after the app released it (Archive, Delete, or never adopted): restores Agentic OS's copy when the app
   * deleted the transcript, then lets managed turns resume it through the SDK adapter again. */
  takeBack(s: ManagedSession): { restored: boolean; heldBy?: HeldBy } {
    const nativeId = s.binding.nativeId, record = this.record(s.id);
    if (s.provider !== 'claude' || !nativeId || !record || record.returnedAt || record.nativeId !== nativeId) throw coded('This agent is not in the Claude app, so there is nothing to take back.', 'CONFLICT');
    const release = this.lock(nativeId, 'take-back');
    try {
      const held = this.claudeHeld(s, false, true);
      if (held?.state !== 'released') throw coded(`${held?.label ?? 'Still in the Claude app'}. ${held?.detail ?? ''} Archive it in the Claude app first.`.trim(), 'CONFLICT');
      let restored = false;
      if (held.released?.transcriptGone) { restoreClaudeTranscript(record.copy.file, record.transcript); restored = true; }
      this.write({ ...record, returnedAt: new Date(this.now()).toISOString(), restored });
      return { restored, heldBy: this.claudeHeld(s, false, true) };
    } finally { release(); }
  }

  // ------------------------------------------------------------------ Claude

  /** The live registry; display reads share one reading for a second, every check that gates a write reads it afresh. */
  private registry(fresh: boolean): Map<string, RegistryEntry> {
    let stamp = -1;
    try { stamp = this.opts.dirs.claudeSessions ? fs.statSync(this.opts.dirs.claudeSessions).mtimeMs : -1; } catch { /* no registry folder */ }
    if (!fresh && this.registryRead && this.registryRead.stamp === stamp && this.now() - this.registryRead.at < 1_000) return this.registryRead.entries;
    const entries = readRegistry(this.opts.dirs.claudeSessions, this.alive); this.registryRead = { at: this.now(), stamp, entries }; return entries;
  }

  private claudeHeld(s: ManagedSession, ownTurn: boolean, fresh: boolean, own: readonly number[] = []): HeldBy | undefined {
    const nativeId = s.binding.nativeId!.toLowerCase(), checkedAt = new Date(this.now()).toISOString();
    const entry = ownTurn ? undefined : own.length ? readRegistryWith(this.opts.dirs.claudeSessions, this.alive, own).get(nativeId) : this.registry(fresh).get(nativeId);
    const record = this.record(s.id), handed = record && !record.returnedAt && record.nativeId.toLowerCase() === nativeId ? record : undefined;
    const permissions = 'the Claude app’s own permission mode and tools';
    if (!handed) {
      if (!entry) return undefined;
      const inApp = this.appConversation(nativeId);
      return inApp && typeof inApp === 'object'
        ? { holder: 'claude-app', state: 'holding', blocksSend: true, pid: entry.pid, permissions, checkedAt, label: 'Lives in the Claude app · its permissions apply', detail: `The Claude app has this conversation open (process ${entry.pid}), so Lattice Aspect does not write to it. Archive it in the Claude app to bring it back.` }
        : { holder: 'claude-code', state: 'holding', blocksSend: true, pid: entry.pid, checkedAt, label: 'Open in another Claude Code process', detail: `A Claude Code process (${entry.pid}) has this session open, so Lattice Aspect does not write to it until that process ends.` };
    }
    const transcriptBytes = this.refreshCopy(handed);
    const takeBack = { transcriptBytes, addedBytes: Math.max(0, transcriptBytes - handed.openedBytes), copyBytes: handed.copy.bytes, copyAt: handed.copy.at };
    const base = { holder: 'claude-app' as const, since: handed.openedAt, permissions, checkedAt, takeBack };
    const marker = this.marker(handed);
    const gone = !fs.existsSync(handed.transcript);
    if (marker) {
      const reason = marker.reason === 'delete' ? 'delete' : 'marker';
      return { ...base, state: 'released', blocksSend: true, released: { reason, at: marker.at, transcriptGone: gone }, label: reason === 'delete' ? 'Deleted in the Claude app · ready to take back' : 'Released by the Claude app · ready to take back',
        detail: reason === 'delete' ? `Deleted in the Claude app ${when(marker.at)}, which removed its transcript. Lattice Aspect kept a copy (${kb(handed.copy.bytes)}, ${when(handed.copy.at)}) and restores it when you take it back; anything said in the app after that copy is lost.` : `The Claude app released this conversation ${when(marker.at)}. Take it back to continue here.` };
    }
    if (entry) return { ...base, state: 'holding', blocksSend: true, pid: entry.pid, label: 'Lives in the Claude app · its permissions apply', detail: `The Claude app has it open (process ${entry.pid}). Turns there run with the app’s permission mode and tools, not this agent’s. Archive it in the Claude app to take it back; Delete there erases its transcript (Lattice Aspect keeps a copy).` };
    const conv = this.appConversation(nativeId);
    if (conv && typeof conv === 'object' && conv.archived) return { ...base, state: 'released', blocksSend: true, released: { reason: 'archive', transcriptGone: gone }, label: 'Archived in the Claude app · ready to take back', detail: 'The Claude app archived it and no process holds it. Take it back to continue here.' };
    if (conv === undefined && this.now() - Date.parse(handed.openedAt) > ADOPTION_GRACE_MS) return { ...base, state: 'released', blocksSend: true, released: { reason: 'not-adopted', transcriptGone: gone }, label: 'Not in the Claude app · ready to take back', detail: `The Claude app has not listed this conversation since it was opened ${when(handed.openedAt)}, and no process holds it. Take it back to continue here.` };
    return { ...base, state: 'open', blocksSend: true, label: 'Lives in the Claude app · its permissions apply', detail: `Handed to the Claude app ${when(handed.openedAt)}. No app process holds it right now, but the app starts one as soon as you send there, so Lattice Aspect does not write to it.${conv === 'no-index' ? ' The Claude app’s list was not found here, so its Archive cannot be seen; take-back waits for a Delete or for the list.' : ' Archive it in the Claude app, then take it back here.'} Delete in the app erases its transcript (Lattice Aspect keeps a copy).` };
  }

  /** The app's record of the conversation whose current session this is: its archived flag, undefined when the index
   * does not list it, 'no-index' when no index folder exists to look in. */
  private appConversation(nativeId: string): { archived: boolean } | undefined | 'no-index' {
    const roots = this.opts.dirs.claudeApp === undefined ? [] : ([] as string[]).concat(this.opts.dirs.claudeApp);
    if (!roots.some(r => { try { return fs.statSync(r).isDirectory(); } catch { return false; } })) return 'no-index';
    const hit = appSessionMap(roots.flatMap(r => readAppIndex(r))).get(nativeId);
    return hit?.current ? { archived: hit.conversation.archived } : undefined;
  }

  /** The app's desktop-released marker beside the transcript, when written after the hand-over. Only its time and reason are read. */
  private marker(h: Handoff): { at?: string; reason?: string } | undefined {
    const file = path.join(path.dirname(h.transcript), `${h.nativeId}.desktop-released.json`);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MARKER_MAX) return undefined;
      const r = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const at = typeof r.releasedAt === 'string' && !Number.isNaN(Date.parse(r.releasedAt)) ? new Date(r.releasedAt).toISOString() : typeof r.releasedAt === 'number' ? new Date(r.releasedAt).toISOString() : new Date(st.mtimeMs).toISOString();
      if (Date.parse(at) < Date.parse(h.openedAt)) return undefined;
      return { at, ...(typeof r.reason === 'string' && /^[a-z-]{1,20}$/.test(r.reason) ? { reason: r.reason } : {}) };
    } catch { return undefined; }
  }

  // ------------------------------------------------------------------ Codex

  private codexHeld(s: ManagedSession, o: { ownTurn: boolean; lastOwnEnd?: string }): HeldBy | undefined {
    const nativeId = s.binding.nativeId?.toLowerCase();
    if (!nativeId || o.ownTurn) return undefined;
    const key = `${o.lastOwnEnd ?? ''}`, hit = this.codexCache.get(s.id);
    if (hit && hit.key === key && this.now() - hit.at < 10_000) return hit.value;
    const file = this.rollout(nativeId, s.createdAt);
    const ctx = file ? lastTurnContext(file) : undefined;
    let value: HeldBy | undefined;
    // the newest turn ran after Agentic OS's own last turn ended: another front end ran it
    if (ctx?.at && (!o.lastOwnEnd || Date.parse(ctx.at) > Date.parse(o.lastOwnEnd) + 2_000)) {
      const thread = readCodexIndex(path.dirname(this.opts.dirs.codexSessions)).get(nativeId);
      const permissions = codexPermissions(ctx.sandbox, ctx.approval), app = !!thread && !thread.archived;
      value = { holder: app ? 'codex-app' : 'codex-other', state: app ? 'open' : 'released', blocksSend: false, ...(permissions ? { permissions } : {}), checkedAt: new Date(this.now()).toISOString(),
        label: app ? 'Lives in the Codex app · its permissions apply there' : 'Last turn ran in another Codex front end',
        detail: `Its newest turn (${when(ctx.at)}) ran ${app ? 'in the Codex app' : 'outside Lattice Aspect'}${permissions ? ` with ${permissions}` : ''}, its own permissions, not this agent’s. Turns sent from here run with this agent’s permissions.` };
    }
    this.codexCache.set(s.id, { key, at: this.now(), value });
    return value;
  }

  /** The thread's rollout: Codex files it under sessions/YYYY/MM/DD of the day it started, so only the day folders from
   * the day before the agent was created to two weeks after are read (never a walk of the whole store). A miss is
   * remembered for five minutes. */
  private rollout(nativeId: string, createdAt: string): string | undefined {
    const hit = this.rollouts.get(nativeId);
    if (hit?.file && fs.existsSync(hit.file)) return hit.file;
    if (hit && !hit.file && this.now() - hit.at < 5 * 60_000) return undefined;
    const root = this.opts.dirs.codexSessions, start = Date.parse(createdAt) - 86_400_000, end = Math.min(this.now() + 86_400_000, start + 15 * 86_400_000);
    const pad = (n: number) => String(n).padStart(2, '0'), seen = new Set<string>();
    let file: string | undefined;
    for (let t = start; t <= end && !file; t += 86_400_000) {
      const d = new Date(t);
      for (const dir of [path.join(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())), path.join(root, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate()))]) {
        if (seen.has(dir)) continue; seen.add(dir);
        let names: string[] = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        const name = names.find(n => n.toLowerCase().endsWith(`-${nativeId}.jsonl`));
        if (name) { file = path.join(dir, name); break; }
      }
    }
    this.rollouts.set(nativeId, { file, at: this.now() });
    return file;
  }

  // ------------------------------------------------------------------ storage, copies and locks

  private recordFile(sessionId: string) {
    if (!/^[a-f0-9]{32}$/.test(sessionId)) throw coded('Invalid managed session.', 'BAD_REQUEST');
    return path.join(this.dir, `${sessionId}.json`);
  }
  private record(sessionId: string): Handoff | undefined {
    try {
      const r = JSON.parse(fs.readFileSync(this.recordFile(sessionId), 'utf8')) as Handoff;
      return r?.v === 1 && r.sessionId === sessionId && UUID.test(r.nativeId) ? r : undefined;
    } catch { return undefined; }
  }
  private write(r: Handoff) {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.recordFile(r.sessionId), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(r, null, 1));
    fs.renameSync(tmp, file);
  }
  private copy(sessionId: string, nativeId: string, transcript: string): Handoff['copy'] {
    const st = fs.statSync(transcript);
    if (st.size > MAX_RESTORE_BYTES) throw coded(`This transcript is ${kb(st.size)}, more than Lattice Aspect keeps a copy of, so it was not handed to the Claude app (a Delete there would erase it).`, 'TOO_LARGE');
    const folder = path.join(this.dir, sessionId);
    fs.mkdirSync(folder, { recursive: true });
    const at = new Date(this.now()).toISOString(), file = path.join(folder, `${nativeId}-${at.replace(/[:.]/g, '-')}.jsonl`);
    fs.copyFileSync(transcript, file);
    const copies = fs.readdirSync(folder).filter(n => n.startsWith(`${nativeId}-`) && n.endsWith('.jsonl')).sort();
    for (const old of copies.slice(0, Math.max(0, copies.length - KEEP_COPIES))) fs.rmSync(path.join(folder, old), { force: true });
    return { file, at, bytes: fs.statSync(file).size };
  }
  /** The transcript's size now; while the app has it and it has grown, the copy is refreshed (at most once a minute). */
  private refreshCopy(h: Handoff): number {
    let size: number;
    try { size = fs.statSync(h.transcript).size; } catch { return h.copy.bytes; }
    if (size > h.copy.bytes && this.now() - Date.parse(h.copy.at) >= COPY_REFRESH_MS && size <= MAX_RESTORE_BYTES) {
      try { this.write({ ...h, copy: this.copy(h.sessionId, h.nativeId, h.transcript) }); } catch { /* the earlier copy stays */ }
    }
    return size;
  }
  /** One holder per native session: an Open, a take-back or a managed turn. A lock file in Agentic OS's data covers a
   * second service on the same data folder; one left by a process that is gone is replaced. */
  private lock(nativeId: string, what: 'turn' | 'open' | 'take-back'): () => void {
    const id = nativeId.toLowerCase();
    if (this.locks.has(id)) throw coded(what === 'turn' ? 'This session is being opened in or taken back from the Claude app. Nothing was sent; send again in a moment.' : 'A turn of this agent is running here. Open it in the Claude app when the turn has finished.', 'CONFLICT');
    const dir = path.join(this.dir, 'locks'), file = path.join(dir, `${id}.lock`);
    fs.mkdirSync(dir, { recursive: true });
    for (let attempt = 0; ; attempt++) {
      try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what, at: new Date(this.now()).toISOString() }), { flag: 'wx' }); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw coded('Another Lattice Aspect process is using this session. Nothing was changed.', 'CONFLICT');
        let owner: number | undefined;
        try { owner = (JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number }).pid; } catch { /* unreadable: treated as left behind */ }
        if (owner && owner !== process.pid && this.alive(owner)) throw coded('Another Lattice Aspect process is using this session. Nothing was changed.', 'CONFLICT');
        fs.rmSync(file, { force: true });
      }
    }
    this.locks.add(id);
    let done = false;
    return () => { if (done) return; done = true; this.locks.delete(id); fs.rmSync(file, { force: true }); };
  }
}

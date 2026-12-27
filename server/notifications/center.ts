import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { redactSecrets } from '../agents/redact.js';
import { DEFAULT_NOTIFICATION_SETTINGS, NOTICE_LIMITS, clipLine, parseTarget, type Notice, type NoticeKind, type NoticeRecord, type NoticeTarget, type NotificationSettings, type NotificationStatus, type PendingNotices } from '../../shared/notifications.js';
import type { AttentionKind, AttentionReport } from '../../shared/orchestration.js';
import type { NetworkRequest } from '../../shared/network.js';
import type { TeamRunState } from '../../shared/teams.js';
import type { TaskList } from '../notes/store.js';
import type { ManagedSessions } from '../agents/managed/service.js';
import type { RoomService } from '../orchestration/rooms.js';
import { SeenMarks } from './seen.js';
import type { UsageAlert } from '../platform/usage-history.js';

/**
 * Windows notifications and task reminders (2026-10-27; docs/NOTIFICATIONS.md). The center decides what deserves a
 * notification and keeps it, with what a click opens, until the desktop app collects it (GET /api/notifications/pending)
 * and says it was handled. Four kinds, each with its own switch:
 * - Needs you: a new attention item that is not marked, a network or Orchestrator request, a device asking to pair.
 *   Suspected stalls and unreadable sources stay in the Needs-you list only. The first check after this is turned on
 *   only learns what is already listed, so an existing list never arrives as a burst; more than three new at once
 *   arrive as one.
 * - Replies and runs: a turn that answered a message someone sent (not a Team Run's own turn, not a handoff, which Needs
 *   you reports, not an interruption), and a Team Run or orchestration that finished, paused or reached a limit by itself.
 * - Reminders: a checklist item whose reminder time has come and that is not done; one that came while the app was
 *   closed shows at the next start.
 * - Health (upgrade plan 1.7, 2026-11-10): what the health list says before something stops working: a gateway key a
 *   week and a day before it lapses, and once it has.
 * It reads what the Needs-you list reads (the attention report lists live Claude sessions with `claude agents`, cached),
 * the app's own checklists and what the services tell it; nothing here answers, approves, sends or starts anything.
 */

const FILE_VERSION = 1;
const QUEUE_MAX = 50;
const SEEN_MAX = 5000;
const DAY = 24 * 60 * 60 * 1000;
/** How long a notification waits for the desktop app: a reminder for days, anything else only while it is news. */
const KEEP_MS: Record<NoticeKind, number> = { needs: 60 * 60 * 1000, reply: 60 * 60 * 1000, run: 60 * 60 * 1000, reminder: 3 * DAY, health: 3 * DAY, test: 2 * 60 * 1000 };
/** Needs you is checked every 30 s (it reads the attention report); reminders on every tick. */
const NEEDS_EVERY_MS = 30_000;
/** The usage readings are offered to the history every five minutes (upgrade plan 3.5), so its notices come with no page open. */
const USAGE_EVERY_MS = 5 * 60_000;
/**
 * What a reply or failure notification about an agent already said, for two minutes: a question read from that reply,
 * or the failure itself, is not announced a second time. Anything else about the agent (an approval it now waits for)
 * is announced as usual.
 */
const SAME_AGENT_MS = 2 * 60 * 1000;
const SAID_BY_REPLY: readonly AttentionKind[] = ['question'];
const SAID_BY_FAILURE: readonly AttentionKind[] = ['unexpected-stop', 'provider-limit', 'auth-failure'];
/** Inferred or about Agentic OS's own sources: the Needs-you list shows them, a notification would only be noise. */
export const NEEDS_LEFT_OUT: readonly AttentionKind[] = ['suspected-stall', 'disconnected'];

export interface NotificationSources {
  attention(): Promise<AttentionReport>;
  networkRequests(): NetworkRequest[];
  orchestratorRequests(): Array<{ id: string; teamId: string; teamName: string; title: string }>;
  pairings(): Array<{ id: string; name: string; code: string; state: string }>;
  lists(): TaskList[];
  /** Checkouts in which two or more live sessions can write (upgrade plan 1.6; system/checkouts.ts), each with the key
   * that says it once: the key changes only when a writer joins that was not yet named for that checkout. */
  sharedCheckouts(): Promise<Array<{ key: string; title: string; body: string; target: NoticeTarget }>>;
  /** Offers the providers' current usage readings to the history, which hands back what crossed 80% or 95% (usageAlerts). */
  usage(): void;
}

/** A managed turn that ended, with the conversation it answered in when it was a shared or team conversation. */
export interface TurnEnd {
  actionId: string;
  agentKey: string;
  agentTitle: string;
  state: 'done' | 'failed' | 'stopped' | 'running';
  text?: string;
  error?: string;
  room?: { id: string; title: string; handle?: string };
}

export interface RunHalt {
  teamId: string;
  teamName: string;
  runId: string;
  mode?: 'team' | 'orchestrated';
  state: Exclude<TeamRunState, 'running'>;
  reason: string;
}

interface StateFile {
  version: typeof FILE_VERSION;
  settings: NotificationSettings;
  /** Whether Needs you has learned what was already listed (false again whenever it is turned back on). */
  baselined: boolean;
  /** What was already announced (or learned), by key, with when it was first seen. */
  seen: Record<string, string>;
  /** Waiting for the desktop app, oldest first. */
  queue: Notice[];
}

/**
 * Whether a managed turn's end is worth a reply notification: an ordinary message, not a Team Run's or orchestration's
 * own turn, not a handoff or follow-up from the outbox (Needs you reports its reply), not an Orchestrator's message to
 * an agent it was attached to.
 */
export function turnNotifies(action: { kind: string; key: string; dispatchId?: string; scope?: { runId?: string } }): boolean {
  return action.kind === 'send' && !action.dispatchId && !action.scope?.runId && !action.key.startsWith('orch-msg:') && !action.key.startsWith('dispatch:');
}

/**
 * Tells the center about managed turns and Team Runs (createContext). A turn in a shared or team conversation counts
 * only when someone's own message asked for it; the Team Run's own turns are covered by the run's notification.
 */
export function connectNotifications(center: NotificationCenter | undefined, managed: Pick<ManagedSessions, 'turnEnded'>, rooms: Pick<RoomService, 'deliveryOf' | 'runHalted'>, seen: Pick<SeenMarks, 'turnEnded'> | undefined = center?.seen): void {
  managed.turnEnded = (s, a, turn) => {
    // every turn that ended is news until the owner has seen it (2026-11-06, seen.ts), whoever asked for it; kept by the core
    // while the Notifications module is off too (upgrade plan 5.2)
    if (turn.state === 'done' || turn.state === 'failed') seen?.turnEnded(s.key, turn.state);
    if (!center || !turnNotifies(a)) return;
    const room = rooms.deliveryOf(a.id);
    if (room && (room.automated || !room.fromUser)) return;
    center.turnEnded({ actionId: a.id, agentKey: s.key, agentTitle: s.title, state: turn.state, ...(turn.resultText ? { text: turn.resultText } : {}), ...(turn.error ? { error: turn.error } : {}), ...(room ? { room: { id: room.roomId, title: room.title, ...(room.handle ? { handle: room.handle } : {}) } } : {}) });
  };
  if (center) rooms.runHalted = (halt) => void center.runHalted(halt);
}

/** A Team Run that stopped by itself is news; one the owner paused or stopped, or that a restart paused, is not. */
export function haltNotifies(state: RunHalt['state'], reason: string): boolean {
  if (state === 'finished' || state === 'limit') return true;
  if (state === 'stopped') return false;
  // the reason a restart leaves, under the app's name or the one it had until 2026-11-21 (a stored run keeps its reason)
  return !/^(Paused by you|(?:Lattice Aspect|Agentic OS) restarted)/.test(reason);
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 120 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

function settingsOf(v: unknown): NotificationSettings {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const flag = (k: keyof NotificationSettings) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : DEFAULT_NOTIFICATION_SETTINGS[k]);
  return { needs: flag('needs'), replies: flag('replies'), reminders: flag('reminders'), health: flag('health'), whenFocused: flag('whenFocused') };
}

export class NotificationCenter {
  private readonly file: string;
  private state: StateFile;
  private collectedAt?: string;
  private lastNeeds = 0;
  private lastUsage = -Infinity;
  /** The last reply or failure notification about each agent: when, and whether it was a failure. */
  private readonly lastByAgent = new Map<string, { at: number; failed: boolean }>();
  private timer?: NodeJS.Timeout;
  private checking?: Promise<void>;
  /** Set as the service stops: nothing is checked or saved any more (a check reading a CLI is not waited for). */
  private stopped = false;
  private readonly now: () => number;
  /** Done until seen (2026-11-06): which sessions' ended turns the owner has seen, and which conversation he is looking at. */
  readonly seen: SeenMarks;

  /** seen: the core's own marks (upgrade plan 5.2: they stay when this module is off); a center made alone makes its own. */
  constructor(dataDir: string, private readonly sources: Partial<NotificationSources>, opts: { now?: () => number; seen?: SeenMarks } = {}) {
    this.file = path.join(dataDir, 'notifications', 'state.json');
    this.now = opts.now ?? Date.now;
    this.state = this.load();
    this.seen = opts.seen ?? new SeenMarks(dataDir, { now: this.now });
  }

  private load(): StateFile {
    const fresh: StateFile = { version: FILE_VERSION, settings: { ...DEFAULT_NOTIFICATION_SETTINGS }, baselined: false, seen: {}, queue: [] };
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (v?.version !== FILE_VERSION) return fresh;
      const seen = Object.fromEntries(Object.entries(v.seen && typeof v.seen === 'object' ? v.seen : {}).filter(([k, at]) => k.length <= 400 && typeof at === 'string'));
      const queue = (Array.isArray(v.queue) ? v.queue : []).flatMap((n: Partial<Notice>) => {
        const target = parseTarget(n?.target);
        return target && typeof n.id === 'string' && typeof n.title === 'string' && typeof n.body === 'string' && typeof n.at === 'string' && n.kind && n.kind in KEEP_MS ? [{ id: n.id, kind: n.kind, title: n.title, body: n.body, target, at: n.at }] : [];
      });
      return { version: FILE_VERSION, settings: settingsOf(v.settings), baselined: v.baselined === true, seen: seen as Record<string, string>, queue: queue.slice(-QUEUE_MAX) };
    } catch {
      // a missing or unreadable file starts fresh: Needs you learns what is listed before it announces anything
      return fresh;
    }
  }

  private save(): void {
    if (this.stopped) return;
    const keys = Object.keys(this.state.seen);
    if (keys.length > SEEN_MAX) this.state.seen = Object.fromEntries(Object.entries(this.state.seen).sort((a, b) => b[1].localeCompare(a[1])).slice(0, SEEN_MAX));
    try { writeJsonAtomic(this.file, this.state); }
    catch (err) { console.error('[agentic-os] notifications could not be saved:', (err as Error).message); }
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  // ---------------------------------------------------------------- settings and the desktop app's side

  settings(): NotificationSettings {
    return { ...this.state.settings };
  }

  /** Turning Needs you back on learns what is listed now first, so nothing that waited meanwhile arrives as a burst. */
  update(patch: Partial<NotificationSettings>): NotificationSettings {
    const next = settingsOf({ ...this.state.settings, ...patch });
    if (next.needs && !this.state.settings.needs) this.state.baselined = false;
    this.state.settings = next;
    this.save();
    return this.settings();
  }

  status(): NotificationStatus {
    this.expire();
    return { settings: this.settings(), ...(this.collectedAt ? { collectedAt: this.collectedAt } : {}), waiting: this.state.queue.length };
  }

  /** What the desktop app shows next. Collecting changes nothing: only handled() removes a notification. */
  pending(): PendingNotices {
    this.collectedAt = this.iso();
    this.expire();
    return { items: this.state.queue.map((n) => ({ ...n })), whenFocused: this.state.settings.whenFocused };
  }

  /** The desktop app showed these, or chose not to (an Agentic OS window was in front). */
  handled(ids: string[]): number {
    const drop = new Set(ids);
    const before = this.state.queue.length;
    this.state.queue = this.state.queue.filter((n) => !drop.has(n.id));
    const removed = before - this.state.queue.length;
    if (removed) this.save();
    return removed;
  }

  test(): Notice {
    return this.queue('test', 'Notifications from Lattice Aspect are on', 'This is how one looks. Clicking a notification brings Lattice Aspect forward and opens what it is about.', { kind: 'app' })!;
  }

  private expire(): void {
    const now = this.now();
    const kept = this.state.queue.filter((n) => now - Date.parse(n.at) < KEEP_MS[n.kind]);
    if (kept.length !== this.state.queue.length) {
      this.state.queue = kept;
      this.save();
    }
  }

  /**
   * Adds a notification; with a key, only the first time that key is seen. Its words are redacted before they are cut to
   * length: a toast can show on the lock screen and stays in Windows' notification history.
   */
  private queue(kind: NoticeKind, title: string, body: string, target: NoticeTarget, key?: string): Notice | undefined {
    if (key) {
      if (this.state.seen[key]) return undefined;
      this.state.seen[key] = this.iso();
    }
    const n: Notice = { id: `ntc_${randomBytes(8).toString('hex')}`, kind, title: clipLine(redactSecrets(title), NOTICE_LIMITS.title), body: clipLine(redactSecrets(body), NOTICE_LIMITS.body), target, at: this.iso() };
    this.state.queue = [...this.state.queue, n].slice(-QUEUE_MAX);
    this.save();
    return n;
  }

  // ---------------------------------------------------------------- replies and runs (told by the services)

  turnEnded(e: TurnEnd): Notice | undefined {
    if (!this.state.settings.replies || (e.state !== 'done' && e.state !== 'failed')) return undefined;
    // The owner is reading that conversation now (2026-11-06): a focused window shows it, so a notice would only repeat it
    if (!e.room && this.seen.lookingAt(e.agentKey)) return undefined;
    const who = e.room?.handle ? `@${e.room.handle}` : e.agentTitle;
    const where = e.room ? ` in ${e.room.title}` : '';
    const text = (e.state === 'done' ? e.text : e.error)?.trim();
    const body = text ? clipLine(redactSecrets(text), 180) : e.state === 'done' ? 'The reply is in its conversation.' : 'Its conversation says what happened.';
    const n = this.queue('reply', e.state === 'done' ? `${who} replied${where}` : `${who}: the reply failed${where}`, body, e.room ? { kind: 'room', roomId: e.room.id } : { kind: 'conversation', key: e.agentKey }, `turn:${e.actionId}`);
    if (n) this.lastByAgent.set(e.agentKey, { at: this.now(), failed: e.state === 'failed' });
    return n;
  }

  runHalted(e: RunHalt): Notice | undefined {
    if (!this.state.settings.replies || !haltNotifies(e.state, e.reason)) return undefined;
    const what = e.mode === 'orchestrated' ? 'Orchestration' : 'Team Run';
    const title = e.state === 'finished' ? `${e.teamName}: ${what} finished` : e.state === 'limit' ? `${e.teamName}: ${what} reached a limit` : `${e.teamName}: ${what} paused`;
    return this.queue('run', title, e.reason, { kind: 'team', teamId: e.teamId });
  }

  // ---------------------------------------------------------------- health (told by the health list's own slow timer)

  /**
   * What the health list found worth saying beforehand (upgrade plan 1.7; server/health/keys.ts): a gateway key a week
   * and a day before it lapses, and once it has. Each is said once by its key, which names the client, its expiry and
   * the stage, so a rotated key is warned about afresh; a click opens the Health list. While health warnings are turned
   * off, ones that come due are let go, not saved up. A key that is no longer due is forgotten two weeks after it was said.
   */
  health(due: ReadonlyArray<{ key: string; title: string; body: string }>): Notice[] {
    if (this.stopped) return [];
    const now = this.now(), said: Notice[] = [];
    const fresh = due.filter((d) => /^health:[A-Za-z0-9:._+-]{1,300}$/.test(d.key) && !this.state.seen[d.key]);
    if (!this.state.settings.health) for (const d of fresh) this.state.seen[d.key] = this.iso(now);
    else for (const d of fresh) { const n = this.queue('health', d.title, d.body, { kind: 'health' }, d.key); if (n) said.push(n); }
    const forgot = this.forget(/^health:/, new Set(due.map((d) => d.key)), now);
    if (forgot || (fresh.length && !said.length)) this.save();
    return said;
  }

  /**
   * Issues and Releases (package D, 2026-11-19; issues/notices.ts): a failed verification, a fix waiting for the owner's
   * review, a build that holds such a fix, a failed install or identity confirmation. Needs you's own kind and switch, so
   * the desktop app shows them with no change of its own; each said once by its key; while Needs you is off they are let go,
   * not saved up. A key is forgotten two weeks after it was said (each is one transition, never current again).
   */
  issues(due: ReadonlyArray<{ key: string; title: string; body: string; open?: NoticeRecord }>): Notice[] {
    if (this.stopped) return [];
    const now = this.now(), said: Notice[] = [];
    const fresh = due.filter((d) => /^issue:[A-Za-z0-9:._-]{1,300}$/.test(d.key) && !this.state.seen[d.key]);
    if (!this.state.settings.needs) for (const d of fresh) this.state.seen[d.key] = this.iso(now);
    else for (const d of fresh) { const n = this.queue('needs', d.title, d.body, { kind: 'app', ...(d.open ? { open: d.open } : {}) }, d.key); if (n) said.push(n); }
    const forgot = this.forget(/^issue:/, new Set(), now);
    if (forgot || (fresh.length && !said.length)) this.save();
    return said;
  }

  /**
   * Shared projects (package 2E, server/collab/projects/notices.ts): someone joined a project hosted here (an invitation
   * was used), an invitation expired unused, a project needs the owner (a host requires a newer authorisation, access was
   * removed). Needs you's kind and switch, as issues' are; each said once by its key; while Needs you is off they are let
   * go, not saved up. A click brings Lattice Aspect forward (a target under 'app', so a desktop app from before keeps
   * it) and, with the notice's `open` record (the integration pass), the page opens the project in its panel. A record
   * that does not name the notice's own project is left out, so a click never opens another project than the one named.
   */
  collab(due: ReadonlyArray<{ key: string; title: string; body: string; projectId: string; open?: NoticeRecord }>): Notice[] {
    if (this.stopped) return [];
    const now = this.now(), said: Notice[] = [];
    const fresh = due.filter((d) => /^collab:[A-Za-z0-9:._-]{1,300}$/.test(d.key) && /^sp_[0-9a-f]{32}$/.test(d.projectId) && !this.state.seen[d.key]);
    if (!this.state.settings.needs) for (const d of fresh) this.state.seen[d.key] = this.iso(now);
    else for (const d of fresh) {
      const open = d.open?.kind === 'shared-project' && d.open.projectId === d.projectId ? d.open : undefined;
      const n = this.queue('needs', d.title, d.body, { kind: 'app', ...(open ? { open } : {}) }, d.key);
      if (n) said.push(n);
    }
    const forgot = this.forget(/^collab:/, new Set(), now);
    if (forgot || (fresh.length && !said.length)) this.save();
    return said;
  }

  /**
   * Usage past 80% or 95% (upgrade plan 3.5; platform/usage-history.ts): the kind is Needs you's own ('needs', under its
   * switch), so the desktop app shows it with no change of its own; a click brings Agentic OS forward. Each alert's key is
   * its window and figure, so each shows once per window; the lower figure it stands for is marked seen with it. While
   * Needs you is off they are let go, not saved up.
   */
  usageAlerts(alerts: UsageAlert[]): Notice[] {
    const out: Notice[] = [];
    let marked = false;
    for (const a of alerts) {
      if (this.state.seen[a.key]) continue;
      const at = this.iso();
      for (const k of a.covers) if (!this.state.seen[k]) { this.state.seen[k] = at; marked = true; }
      if (!this.state.settings.needs) { this.state.seen[a.key] = at; marked = true; continue; }
      const n = this.queue('needs', a.title, a.body, { kind: 'app' }, a.key);
      if (n) out.push(n);
    }
    if (marked && !out.length) this.save();
    return out;
  }

  // ---------------------------------------------------------------- Needs you and reminders (checked on a timer)

  start(everyMs = 15_000): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.check(), everyMs);
    this.timer.unref?.();
    void this.check();
  }

  /** Stops checking and saving at once; a check still reading the attention report is dropped, not waited for. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One check: reminders always, Needs you when it is due (or now, with force). */
  check(force = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.checking ??= (async () => {
      const now = this.now();
      this.reminders(now);
      if (now - this.lastUsage >= USAGE_EVERY_MS) {
        this.lastUsage = now;
        try { this.sources.usage?.(); } catch (err) { console.error('[agentic-os] usage check failed:', (err as Error).message); }
      }
      if (force || now - this.lastNeeds >= NEEDS_EVERY_MS) {
        this.lastNeeds = now;
        await this.needs(now);
      }
    })().catch((err) => console.error('[agentic-os] notification check failed:', (err as Error).message)).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /** Forgets keys of one kind first seen more than two weeks ago that are no longer current; true when any went. */
  private forget(kind: RegExp, current: Set<string>, now: number): boolean {
    let gone = false;
    for (const [k, first] of Object.entries(this.state.seen)) {
      if (!kind.test(k) || current.has(k) || now - Date.parse(first) <= 14 * DAY) continue;
      delete this.state.seen[k];
      gone = true;
    }
    return gone;
  }

  private reminders(now: number): void {
    let lists: TaskList[] = [];
    try { lists = this.sources.lists?.() ?? []; } catch { lists = []; }
    const due: Array<{ key: string; list: TaskList; text: string; late: number }> = [];
    const set = new Set<string>();
    for (const list of lists) for (const it of list.items) {
      if (it.done || !it.remindAt) continue;
      const at = Date.parse(it.remindAt);
      const key = `reminder:${list.id}:${it.id}:${it.remindAt}`;
      set.add(key);
      if (Number.isFinite(at) && at <= now && !this.state.seen[key]) due.push({ key, list, text: it.text, late: now - at });
    }
    // a reminder whose item is done, deleted or set to another time is forgotten after two weeks
    if (!due.length) {
      if (this.forget(/^reminder:/, set, now)) this.save();
      return;
    }
    // reminders that came while they were turned off are let go, not saved up
    if (!this.state.settings.reminders) {
      for (const d of due) this.state.seen[d.key] = this.iso(now);
      this.save();
      return;
    }
    if (due.length > 3) {
      for (const d of due) this.state.seen[d.key] = this.iso(now);
      this.queue('reminder', `${due.length} reminders are due`, due.slice(0, 3).map((d) => d.text).join(' · '), { kind: 'tasks', listId: due[0]!.list.id });
      return;
    }
    for (const d of due) this.queue('reminder', d.text, `${d.list.title}${d.late > 5 * 60_000 ? ` · was due ${ago(d.late)}` : ''}`, { kind: 'tasks', listId: d.list.id }, d.key);
  }

  private async needs(now: number): Promise<void> {
    if (!this.state.settings.needs) return;
    const found: Array<{ key: string; title: string; body: string; target: NoticeTarget; agentKey?: string; kind?: AttentionKind }> = [];
    const read = <T>(fn: () => T[] | undefined): T[] => { try { return fn() ?? []; } catch { return []; } };
    let report: AttentionReport | undefined;
    try { report = await this.sources.attention?.(); } catch { report = undefined; }
    if (this.stopped) return;
    for (const it of report?.items ?? []) {
      if (it.mark || NEEDS_LEFT_OUT.includes(it.kind)) continue;
      found.push({ key: `attention:${it.key}`, title: it.title, body: it.why, kind: it.kind, target: { kind: 'agent', ...(it.agentKey ? { key: it.agentKey } : {}), ...(it.projectId ? { projectId: it.projectId } : {}) }, ...(it.agentKey ? { agentKey: it.agentKey } : {}) });
    }
    for (const r of read(() => this.sources.networkRequests?.())) found.push({ key: `network:${r.id}`, title: `Network requested${r.host ? ` for ${r.host}` : ''}`, body: r.reason, target: { kind: 'agent-context', sessionId: r.sessionId } });
    for (const r of read(() => this.sources.orchestratorRequests?.())) found.push({ key: `orchestrator:${r.id}`, title: `${r.teamName}: its Orchestrator asks you`, body: r.title, target: { kind: 'team', teamId: r.teamId } });
    // the pairing code stays in Settings: a toast can show on the lock screen
    for (const p of read(() => this.sources.pairings?.())) if (p.state === 'pending') found.push({ key: `pairing:${p.id}`, title: `“${p.name}” asks to pair`, body: 'Approve or deny it in Settings › Remote access on this PC.', target: { kind: 'remote' } });
    // two writers in one checkout (upgrade plan 1.6): said once per writer that joins; it stops nobody
    let shared: Awaited<ReturnType<NotificationSources['sharedCheckouts']>> = [];
    try { shared = (await this.sources.sharedCheckouts?.()) ?? []; } catch { shared = []; }
    if (this.stopped) return;
    for (const s of shared) found.push({ key: s.key, title: s.title, body: s.body, target: s.target });

    const at = this.iso(now);
    const fresh = found.filter((f) => !this.state.seen[f.key] && parseTarget(f.target));
    for (const f of fresh) this.state.seen[f.key] = at;
    // what was announced long ago and is no longer listed is forgotten (reminders keep theirs while their item does)
    const listed = new Set(found.map((f) => f.key));
    const changed = this.forget(/^(attention|network|orchestrator|pairing|turn|writers):/, listed, now) || fresh.length > 0;
    if (!this.state.baselined) {
      this.state.baselined = true;
      this.save();
      return;
    }
    // every fresh item is now seen: what a reply or failure notification already said is left there, the rest announced
    const said = (f: (typeof fresh)[number]) => {
      const last = f.agentKey ? this.lastByAgent.get(f.agentKey) : undefined;
      return !!last && !!f.kind && now - last.at < SAME_AGENT_MS && (last.failed ? SAID_BY_FAILURE : SAID_BY_REPLY).includes(f.kind);
    };
    const told = fresh.filter((f) => !said(f));
    if (told.length > 3) this.queue('needs', `${told.length} things need you`, told.slice(0, 3).map((f) => f.title).join(' · '), { kind: 'needs' });
    else for (const f of told) this.queue('needs', f.title, f.body, f.target);
    if (changed && !told.length) this.save();
  }
}

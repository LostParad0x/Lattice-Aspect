import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { coded } from '../lib/http.js';
import { redactSecrets } from '../agents/redact.js';
import { ROOM_LIMITS, type RoomService, type TeamEvent } from './rooms.js';
import type { StoredTeam } from './teams.js';
import { OutsideWatcher, type OutsideWatcherDeps } from './watcher-outside.js';
import { haltNotifies } from '../notifications/center.js';
import type { TeamParticipant } from '../../shared/teams.js';
import { ISSUE_STATUS_LABEL, type IssueChangeEvent, type IssueStatus } from '../../shared/issues.js';
import {
  judgedHandles, recipientsFor, watcherLabel, watcherSenderId, isWatcherSender, WATCH_FILES_MAX, WATCH_SOURCE_INFO, WATCH_SOURCES,
  type OutsideWatchMarker, type TeamWatcher, type WatcherStatus, type WatchSource,
} from '../../shared/watchers.js';

/** Only the fixed, numeric cap explanation may pass through a failed review of a saved card. */
export class WatcherWakeLimit extends Error {
  readonly code = 'CONFLICT';
  constructor(reason: string) { super('The Watcher cannot send this message because ' + reason); }
}

/**
 * The Watcher's engine (2026-11-23; shared/watchers.ts has the owner's words and the settings, docs/TEAM-WORKSPACE.md "The
 * Watcher" the whole). It listens to what the app already knows, never to a model: the rooms' team events (a turn settled, a
 * teammate waits for the owner, a Team Run halted), the issues service's change events, a look every few seconds at the
 * local model servers and Creative Studio's runs the app itself holds in memory, and at most WATCH_FILES_MAX folder watches.
 * For each team whose Watcher watches that kind of event it coalesces, checks the caps, and writes one message through the
 * owner's own send (RoomService.send) to the teammates whose roles the settings name. That is the whole of what it can do:
 * a message the owner could have typed, to teammates the owner could have ticked. It holds no runtime and starts none; the
 * Watcher agent runs only when its settings ask for its judgement, as one ordinary delivery to it.
 *
 * Worst case, worked out before it was written: one timer for the look (every POLL_MS, in-memory reads only, and only while
 * some Watcher watches a polled source), one pending timer per team and source (7 sources x 100 teams at most, each firing
 * once per coalescing window), and WATCH_FILES_MAX recursive folder watches, each holding one handle and no process. A storm of events costs a string pushed to a capped list (ITEMS_KEEP); a storm
 * of messages stops at the hourly caps, which pause the Watcher.
 */

const POLL_MS = 5_000;
/** Events kept for one coalesced message, and how many of them it lists by name. */
const ITEMS_KEEP = 200, ITEMS_SHOWN = 8;
/** Folders a folder watch never reports (build output, dependencies, version control). */
const IGNORED = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', 'target', '__pycache__', '.venv', 'venv', '.turbo', '.cache', 'coverage']);
/** What a turn's state is worth telling: failures and turns with no clear outcome; a finished turn, a pass and the owner's own cancel are not. */
const TROUBLE: Record<string, string> = { failed: 'failed', held: 'was held before it reached its agent', unknown: 'ended with an unknown outcome' };

const clip = (s: unknown, n: number) => { const one = redactSecrets(String(s ?? '')).replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };

/** What a source saw: the words of one event, which teams it concerns, and teammates it must not wake (the one it is about). */
interface WatchEvent { source: WatchSource; text: string; teamId?: string; projectId?: string; folder?: string; exclude?: string[] }
interface Pending { items: string[]; more: number; exclude: Set<string>; timer?: NodeJS.Timeout }
interface Judging { teamId: string; source: WatchSource; roomId: string; allowed: string[]; items: string[]; more: number; exclude: string[] }
interface FolderWatch { teamId: string; folder: string; handle?: { close(): void }; state: WatcherStatus['files']['state']; detail?: string }

export interface WatcherDeps {
  rooms: RoomService;
  /** The issues service while its module is on. */
  issues?: () => { onChange(l: (e: IssueChangeEvent) => void): () => void; detail(projectId: string, id: string): { key: string; issue: { title: string; status: IssueStatus }; verification: { state: string; failed: Array<{ method: string }> } } } | undefined;
  /** The local model servers' launch profiles while their module is on. */
  profiles?: () => { report(): { profiles: Array<{ profile: { id: string; name: string }; state: string; detail?: string }> } } | undefined;
  /** Creative Studio's runs while Image and video is on. */
  media?: () => { studioRuns(): Array<{ id: string; state: string; workflowName: string; studio?: { prompt?: string; recipeName?: string } ; files: Array<{ kind: string }> }> } | undefined;
  /** Whether a source's module is on now. */
  available?: (s: WatchSource) => boolean;
  /** Look at local models and Creative Studio, and watch folders (the real service; tests drive them by hand). */
  live?: boolean;
  /** How a folder is watched (tests pass a stand-in): calls back with each changed path, relative to the folder. */
  watchFolder?: (folder: string, changed: (rel: string) => void, failed: (error: Error) => void) => { close(): void };
  now?: () => number;
  outside?: OutsideWatcherDeps;
}

export class WatcherService {
  private readonly pending = new Map<string, Pending>();
  private readonly last = new Map<string, number>();
  private readonly judging = new Map<string, Judging>();
  private readonly folders = new Map<string, FolderWatch>();
  private unlisten: Array<() => void> = [];
  private poller?: NodeJS.Timeout;
  private profileStates?: Map<string, string>;
  private mediaSeen?: Set<string>;
  private started = false;
  private sendSeq = 0;
  private readonly now: () => number;

  readonly outside?: OutsideWatcher;

  constructor(private readonly deps: WatcherDeps) {
    this.now = deps.now ?? Date.now;
    if (deps.outside) {
      this.outside = new OutsideWatcher(deps.outside, {
        now: this.now,
        revoke: activation => { queueMicrotask(() => deps.rooms.cancelOutside(activation)); },
        canReconcile: () => !deps.rooms.readOnlyReason,
        binding: (teamId) => {
          try {
            const { team, watcher, me } = this.teams.watcherOf(teamId);
            if (!watcher || !me) return;
            return { id: me.id + ':' + watcher.createdAt, scope: me.sessionId + ':' + team.conversations[0],
              held: !!watcher.paused || !!team.archivedAt || this.teams.moving(team), window: watcher.caps.coalesceSec * 1000,
              roles: this.outsideRoles(team, me.id) };
          } catch { return undefined; }
        },
        deliver: (teamId, marker, roles, events) => this.deliverOutside(teamId, marker, roles, events),
      });
      deps.rooms.outsideWatcherAllows = (teamId, marker, role) => this.outside!.allows(teamId, marker, role);
      deps.rooms.outsideWatcherChanged = (teamId) => this.outside!.reconcileTeam(teamId);
    }
  }

  private get teams() { return this.deps.rooms.teams; }
  private available(s: WatchSource) { return !WATCH_SOURCE_INFO[s].module || (this.deps.available?.(s) ?? true); }

  start() {
    if (this.started) return;
    this.started = true;
    this.outside?.start();
    this.unlisten.push(this.deps.rooms.onTeamEvent((e) => this.teamEvent(e)));
    const issues = this.deps.issues?.();
    if (issues) this.unlisten.push(issues.onChange((e) => this.issueEvent(e)));
    if (this.deps.live) { this.poller = setInterval(() => this.tick(), POLL_MS); this.poller.unref?.(); }
    this.tick();
  }

  stop() {
    this.started = false;
    for (const u of this.unlisten.splice(0)) { try { u(); } catch { /* already gone */ } }
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
    for (const p of this.pending.values()) if (p.timer) clearTimeout(p.timer);
    this.pending.clear();
    for (const f of this.folders.values()) { try { f.handle?.close(); } catch { /* closed */ } }
    this.folders.clear();
    this.outside?.stop();
  }

  /** The look (every POLL_MS in the real service, and on demand): local models, Creative Studio, the folder watches. */
  tick() {
    this.outside?.reconcile();
    if (!this.started) return;
    const on = (s: WatchSource) => this.available(s) && this.teams.watching().some(({ watcher }) => !watcher.paused && watcher.sources[s]?.on);
    try { this.lookProfiles(on('local-model')); } catch { /* the next look tries again */ }
    try { this.lookMedia(on('media')); } catch { /* the next look tries again */ }
    try { this.reconcileFolders(); } catch { /* the next look tries again */ }
  }

  // ---------------------------------------------------------------- sources

  private teamEvent(e: TeamEvent) {
    const found = this.teams.watching().find((x) => x.team.id === e.teamId);
    if (!found) return;
    const { team, me } = found;
    if (e.kind === 'turn') {
      // the Watcher's own turn answers its judgement; nothing it does is an event for itself
      if (e.participantId === me.id) { this.judged(e, team, me); return; }
      const asked = this.deps.rooms.messageAt(e.roomId, e.messageSeq);
      if (isWatcherSender(asked?.sender?.id) || e.passed) return;
      const what = TROUBLE[e.state]; if (!what) return;
      this.emit({ source: 'turns', teamId: team.id, text: `${this.handle(team, e.participantId)}'s turn ${what}${e.error ? `: ${clip(e.error, 160)}` : '.'}`, exclude: [e.participantId] });
    } else if (e.kind === 'needs') {
      this.emit({ source: 'needs', teamId: team.id, text: `${this.handle(team, e.participantId)} waits for your ${e.what === 'approval' ? 'approval' : 'answer'}.`, exclude: [e.participantId] });
    } else if (e.kind === 'run') {
      // what a halt is worth telling, as the notifications decide it: a run that ended or stopped by itself, never the owner's pause, stop or a restart
      if (!haltNotifies(e.state as Parameters<typeof haltNotifies>[0], e.reason)) return;
      const word = e.state === 'finished' ? 'finished' : e.state === 'limit' ? 'reached its limit' : 'paused';
      this.emit({ source: 'run', teamId: team.id, text: `The ${e.mode === 'orchestrated' ? 'orchestration run' : 'Team Run'} ${word}: ${clip(e.reason, 200)}` });
    }
  }

  private issueEvent(e: IssueChangeEvent) {
    if (e.kind !== 'issue' || !e.refs.issueId) return;
    const watched = ['create', 'issue.transition', 'attempt.report', 'verification.record', 'verification.observed'];
    if (!watched.includes(e.op)) return;
    if (!this.teams.watching().some(({ team }) => team.projectId === e.projectId)) return;
    let d; try { d = this.deps.issues?.()?.detail(e.projectId, e.refs.issueId); } catch { return; }
    if (!d) return;
    const title = clip(d.issue.title, 100);
    let text: string | undefined;
    if (e.op === 'create') text = `${d.key} opened: ${title}`;
    else if (e.op === 'issue.transition') text = `${d.key} is now ${ISSUE_STATUS_LABEL[d.issue.status] ?? d.issue.status}: ${title}`;
    else if (e.op === 'attempt.report') text = `A fix was reported for ${d.key}: ${title}`;
    else if (d.verification.state === 'failed') text = `${d.key}: a check failed${d.verification.failed.at(-1)?.method ? ` (${clip(d.verification.failed.at(-1)!.method, 80)})` : ''}: ${title}`;
    if (text) this.emit({ source: 'issues', projectId: e.projectId, text });
  }

  private lookProfiles(on: boolean) {
    if (!on) { this.profileStates = undefined; return; }
    const report = this.deps.profiles?.()?.report(); if (!report) return;
    const next = new Map(report.profiles.map((p) => [p.profile.id, p.state]));
    const before = this.profileStates;
    this.profileStates = next;
    if (!before) return; // the first look learns what is there; nothing that was already so is news
    for (const p of report.profiles) {
      const was = before.get(p.profile.id);
      if ((was === 'running' || was === 'starting' || was === 'stopping') && (p.state === 'stopped' || p.state === 'failed')) this.emit({ source: 'local-model', text: p.state === 'failed' ? `The local model server "${clip(p.profile.name, 60)}" failed${p.detail ? `: ${clip(p.detail, 160)}` : '.'}` : `The local model server "${clip(p.profile.name, 60)}" stopped.` });
    }
  }

  private lookMedia(on: boolean) {
    if (!on) { this.mediaSeen = undefined; return; }
    const runs = this.deps.media?.()?.studioRuns(); if (!runs) return;
    const done = runs.filter((r) => r.state === 'done' && r.files.some((f) => f.kind === 'image' || f.kind === 'video'));
    const before = this.mediaSeen;
    this.mediaSeen = new Set(done.map((r) => r.id));
    if (!before) return;
    for (const r of done) if (!before.has(r.id)) this.emit({ source: 'media', text: `A ${r.files.some((f) => f.kind === 'video') ? 'video' : 'picture'} is ready in Creative Studio: ${clip(r.studio?.recipeName ?? r.workflowName, 60)}${r.studio?.prompt ? `, "${clip(r.studio.prompt, 100)}"` : ''}.` });
  }

  /** One folder watch per enabled Watcher and at most WATCH_FILES_MAX open handles in the app. */
  private reconcileFolders() {
    const want = new Map<string, StoredTeam>();
    for (const { team, watcher } of this.teams.watching()) {
      if (watcher.sources.files?.on && !watcher.paused && team.projectId && team.cwd) want.set(team.id, team);
    }
    for (const [teamId, f] of this.folders) {
      if (want.get(teamId)?.cwd !== f.folder || f.state === 'limit') this.closeFolder(teamId);
    }
    if (!this.deps.live && !this.deps.watchFolder) return;
    let opened = [...this.folders.values()].filter(x => x.handle).length;
    for (const [teamId, team] of want) {
      if (this.folders.has(teamId)) continue;
      const entry: FolderWatch = { teamId, folder: team.cwd, state: 'off' };
      this.folders.set(teamId, entry);
      if (opened >= WATCH_FILES_MAX) { entry.state = 'limit'; entry.detail = 'All four folder watches are in use.'; continue; }
      try {
        const watch = this.deps.watchFolder ?? watchFolder;
        entry.handle = watch(team.cwd, rel => { if (this.folders.get(teamId) === entry) this.fileChanged(teamId, rel); }, error => {
          try { entry.handle?.close(); } catch { /* closed */ }
          entry.handle = undefined; entry.state = 'failed'; entry.detail = clip(error.message, 200);
        });
        entry.state = 'watching';
        opened++;
      } catch (error) { entry.state = 'failed'; entry.detail = clip((error as Error).message, 200); }
    }
  }

  retryFolder(teamId: string) { if (this.folders.get(teamId)?.state === 'failed') this.closeFolder(teamId); }

  private closeFolder(teamId: string) {
    const old = this.folders.get(teamId);
    this.folders.delete(teamId);
    try { old?.handle?.close(); } catch { /* closed */ }
  }

  private fileChanged(teamId: string, rel: string) {
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some((p) => IGNORED.has(p))) return;
    const f = this.folders.get(teamId);
    if (!f?.handle) return;
    this.emit({ source: 'files', teamId, text: parts.join('/') });
  }

  // ---------------------------------------------------------------- coalescing, caps and the message

  private emit(e: WatchEvent) {
    for (const { team, watcher } of this.teams.watching()) {
      if (watcher.paused || !watcher.sources[e.source]?.on || !this.available(e.source)) continue;
      if (e.teamId && e.teamId !== team.id) continue;
      if (e.projectId && e.projectId !== team.projectId) continue;
      this.queue(team.id, e.source, e.text, e.exclude ?? [], watcher);
    }
  }

  /** At most one message of a kind per coalescing window: the first goes at once, the rest wait for the window's end and go together. */
  private queue(teamId: string, source: WatchSource, text: string, exclude: string[], watcher: TeamWatcher) {
    const key = `${teamId}:${source}`, windowMs = watcher.caps.coalesceSec * 1000, now = this.now();
    let p = this.pending.get(key);
    if (!p) { p = { items: [], more: 0, exclude: new Set() }; this.pending.set(key, p); }
    if (source === 'files' && p.items.includes(text)) return;
    if (p.items.length < ITEMS_KEEP) p.items.push(text); else p.more++;
    for (const x of exclude) p.exclude.add(x);
    const since = now - (this.last.get(key) ?? -Infinity);
    if (since >= windowMs && !p.timer) { this.flush(key); return; }
    if (!p.timer) { p.timer = setTimeout(() => this.flush(key), Math.max(0, windowMs - since)); p.timer.unref?.(); }
  }

  /** Sends what waits for one team and source now (a window's end, or the first event of a new one). */
  flush(key: string) {
    const p = this.pending.get(key); if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(key);
    if (!p.items.length) return;
    const [teamId, source] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1) as WatchSource];
    this.last.set(key, this.now());
    try { this.deliver(teamId, source, p.items, p.more, [...p.exclude]); } catch { /* a team that moved, was archived or lost its Watcher meanwhile tells nobody */ }
  }

  /** Every pending message of every team now (tests; nothing waits for its window). */
  flushAll() { for (const key of [...this.pending.keys()]) this.flush(key); }

  private deliver(teamId: string, source: WatchSource, items: string[], more: number, exclude: string[]) {
    const { team, watcher, me } = this.teams.watcherOf(teamId);
    if (!watcher || !me || watcher.paused) return;
    const roomId = team.conversations[0]; if (!roomId) return;
    const setting = watcher.sources[source];
    const allowed = recipientsFor(setting.roles, team.participants, me.id).filter((id) => !exclude.includes(id));
    const judge = watcher.judgement && !me.paused && allowed.length > 0;
    const to = judge ? [me.id] : allowed;
    if (!this.withinCaps(team, watcher, to.length)) return;
    const shown = items.slice(-ITEMS_SHOWN), hidden = items.length - shown.length + more;
    const list = `${shown.map((t) => `- ${t}`).join('\n')}${hidden ? `\n- and ${hidden} more` : ''}`;
    const heading = `${WATCH_SOURCE_INFO[source].label}${items.length + more > 1 ? ` (${items.length + more})` : ''}`;
    const concerns = setting.roles.length ? `the ${setting.roles.join(', ')} role${setting.roles.length === 1 ? '' : 's'}` : 'every teammate';
    const handles = allowed.map((id) => team.participants.find((p) => p.id === id)!.handle);
    const text = judge
      ? `${watcherLabel(me.handle)} ${heading}\n${list}\n\nYour judgement is asked for: decide who of ${handles.map((h) => `@${h}`).join(', ')} needs this. Write a short summary for them, then end with one line "Tell: @handle @handle" naming only those, or "Tell: nobody". If nobody needs it, you may instead reply with exactly (no reply).`
      : `${watcherLabel(me.handle)} ${heading}\n${list}\n\nThis concerns ${concerns}${to.length ? '' : ', and no teammate it concerns is active now'}. Read the conversation for what it means for your work.`;
    const key = `watch:${teamId}:${source}:${this.now()}:${++this.sendSeq}:${randomUUID().slice(0, 8)}`;
    this.deps.rooms.send(roomId, { idempotencyKey: key, text, sender: { id: watcherSenderId(me.id), name: `@${me.handle}`, platform: 'Watcher' }, literal: true, ...(to.length ? { recipients: to, choice: true as const } : { quiet: true }) });
    this.teams.noteWatcherSent(teamId, to.length);
    if (judge) { this.judging.set(key, { teamId, source, roomId, allowed: handles, items: shown, more: hidden, exclude }); if (this.judging.size > 200) this.judging.delete(this.judging.keys().next().value!); }
  }

  private deliverOutside(teamId: string, marker: OutsideWatchMarker, roles: string[], events: string) {
    try {
      const { team, watcher, me } = this.teams.watcherOf(teamId), roomId = team.conversations[0];
      if (!watcher || !me || !roomId || !roles.length || !this.outside?.allows(teamId, marker)) return;
      const eligible = this.outsideMembers(team, me.id);
      const to = recipientsFor(roles, eligible, me.id);
      const cap = this.capReason(watcher, to.length, true);
      if (cap) return 'Outside notice dropped because ' + cap.replace(/[.]$/, '') + '. Internal sources remain available.';
      const source = marker.source === 'webhook' ? 'Webhook' : 'MCP subscription';
      const text = watcherLabel(me.handle) + ' External event data (' + source + ')\n' + events;
      this.deps.rooms.send(roomId, { idempotencyKey: 'watch-outside:' + randomUUID(), text, sender: { id: watcherSenderId(me.id), name: '@' + me.handle, platform: 'Watcher' }, literal: true,
        outsideWatcher: marker, ...(to.length ? { recipients: to, choice: true as const } : { quiet: true }) });
      this.teams.noteWatcherSent(teamId, to.length);
    } catch { /* A Watcher delivery can be refused by the ordinary room path. Nothing is retried. */ }
  }

  private outsideMembers(team: StoredTeam, watcherId: string) {
    return team.participants.filter(p => !p.removedAt && p.id !== watcherId && !this.teams.orchestratorOf(p.sessionId));
  }

  private outsideRoles(team: StoredTeam, watcherId: string) {
    return [...new Set(this.outsideMembers(team, watcherId).map(p => p.role))];
  }

  outsideRecipients(teamId: string, roles: string[]): TeamParticipant[] {
    const { team, me } = this.teams.watcherOf(teamId);
    if (!me) return [];
    const members = this.outsideMembers(team, me.id);
    const allowed = recipientsFor(roles, members, me.id);
    return members.filter(p => allowed.includes(p.id));
  }

  /** A manual wake is one ordinary, literal Watcher message with an explicit recipient list. */
  previewWake(teamId: string, refs: string[], message: string) {
    const { team, watcher, me } = this.teams.watcherOf(teamId), roomId = team.conversations[0];
    if (!watcher || !me || !roomId) throw coded('This team needs a Watcher and a main conversation.', 'CONFLICT');
    if (watcher.paused?.by === 'cap') throw new WatcherWakeLimit(watcher.paused.why);
    if (watcher.paused) throw coded('The Watcher is paused. Resume it first.', 'CONFLICT');
    const room = this.deps.rooms.snapshot(roomId).room;
    if (room.archivedAt) throw coded('The team’s main conversation is archived.', 'CONFLICT');
    const allowed = recipientsFor([], team.participants, me.id);
    const members = refs.map(ref => {
      const p = team.participants.find(p => allowed.includes(p.id) && (p.id === ref || p.handle.toLowerCase() === ref.replace(/^@/, '').toLowerCase()));
      if (!p || !room.participants.some(x => x.id === p.id && !x.removedAt)) throw coded(`Choose an active, unpaused teammate for ${ref}.`, 'BAD_REQUEST');
      return p;
    });
    const recipients = [...new Map(members.map(p => [p.id, p])).values()];
    const cap = this.capReason(watcher, recipients.length);
    if (cap) throw new WatcherWakeLimit(cap);
    const text = watcherLabel(me.handle) + ' ' + message.trim();
    if (!message.trim() || text.length > ROOM_LIMITS.userChars) throw coded('Include a message that fits the team conversation with its Watcher label.', 'BAD_REQUEST');
    return { roomId, recipients, me, text };
  }

  wake(teamId: string, refs: string[], message: string, key: string) {
    const { roomId, recipients, me, text } = this.previewWake(teamId, refs, message);
    this.deps.rooms.send(roomId, { idempotencyKey: key, text, sender: { id: watcherSenderId(me.id), name: '@' + me.handle, platform: 'Watcher' }, recipients: recipients.map(p => p.id), literal: true, choice: true, chargeWatcher: true });
  }

  private capReason(w: TeamWatcher, wakes: number, outside = false) {
    const cut = this.now() - 3600_000, hour = w.sent.filter(x => Date.parse(x.at) > cut);
    const sent = hour.length, woke = hour.reduce((n, x) => n + x.wakes, 0);
    const messageCap = outside ? Math.min(w.caps.messagesPerHour, 12) : w.caps.messagesPerHour;
    const wakeCap = outside ? Math.min(w.caps.wakesPerHour, 24) : w.caps.wakesPerHour;
    if (sent + 1 > messageCap) return 'it reached its cap of ' + messageCap + ' message' + (messageCap === 1 ? '' : 's') + ' an hour.';
    if (woke + wakes > wakeCap) return 'its next message would wake ' + wakes + ' more teammate' + (wakes === 1 ? '' : 's') + ', past its cap of ' + wakeCap + ' wake-ups an hour (' + woke + ' so far).';
  }

  /** Internal sources still pause the Watcher at the owner's own cap. */
  private withinCaps(team: StoredTeam, w: TeamWatcher, wakes: number): boolean {
    const why = this.capReason(w, wakes);
    if (!why) return true;
    const me = team.participants.find((p) => p.id === w.participantId);
    this.teams.pauseWatcher(team.id, true, 'cap', `${why} Nothing more is told until you resume it in the team's Watcher settings.`);
    this.teams.watcherNotice(team.id, `watch-paused:${team.id}:${this.now()}`, `The Watcher${me ? ` @${me.handle}` : ''} paused itself: ${why} Nothing more is told, and nobody is woken by it, until you resume it in the team's Watcher settings.`);
    // what waited is dropped with the pause (the notice says nothing more is told), and a resume starts its windows afresh
    for (const k of [...this.pending.keys()]) if (k.startsWith(`${team.id}:`)) { const p = this.pending.get(k)!; if (p.timer) clearTimeout(p.timer); this.pending.delete(k); }
    for (const k of [...this.last.keys()]) if (k.startsWith(`${team.id}:`)) this.last.delete(k);
    return false;
  }

  /** The Watcher's own turn settled: if it answered a request for its judgement, tell whom it named (never more than allowed). */
  private judged(e: Extract<TeamEvent, { kind: 'turn' }>, team: StoredTeam, me: TeamParticipant) {
    const asked = this.deps.rooms.messageAt(e.roomId, e.messageSeq), j = asked?.key ? this.judging.get(asked.key) : undefined;
    if (!j) return;
    this.judging.delete(asked!.key!);
    const { watcher } = this.teams.watcherOf(team.id);
    if (!watcher || watcher.paused) return;
    const roomId = j.roomId;
    let to: string[] = [], summary = '';
    if (e.state === 'finished') {
      if (e.passed || e.replySeq === undefined) return; // it judged that nobody needs it
      const reply = this.deps.rooms.messageAt(roomId, e.replySeq)?.text ?? '';
      const picked = judgedHandles(reply, j.allowed);
      to = picked.handles.map((h) => team.participants.find((p) => p.handle === h && !p.removedAt)?.id).filter((x): x is string => !!x);
      summary = picked.summary;
      if (!to.length) return;
    } else {
      // its turn did not finish: the event still reaches the roles the settings name, as it would without judgement
      to = recipientsFor(watcher.sources[j.source].roles, team.participants, me.id).filter((id) => !j.exclude.includes(id));
      summary = `${j.items.map((t) => `- ${t}`).join('\n')}${j.more ? `\n- and ${j.more} more` : ''}\n\n(The Watcher's own turn ${e.state}; this is the event as it came.)`;
    }
    if (!this.withinCaps(team, watcher, to.length)) return;
    const text = `${watcherLabel(me.handle)} ${WATCH_SOURCE_INFO[j.source].label}\n${clip(summary, 3000) || 'See the Watcher\'s reply above.'}`;
    this.deps.rooms.send(roomId, { idempotencyKey: `watch-told:${asked!.key}`, text, sender: { id: watcherSenderId(me.id), name: `@${me.handle}`, platform: 'Watcher' }, literal: true, recipients: to, choice: true });
    this.teams.noteWatcherSent(team.id, to.length);
  }

  /** A test notice (the settings page's Send a test notice, and the voice's): one message to the roles of the first source on. */
  test(teamId: string): { sent: boolean; to: string[] } {
    const { team, watcher, me } = this.teams.watcherOf(teamId);
    if (!watcher || !me) throw coded('This team has no Watcher.', 'NOT_FOUND');
    if (watcher.paused) throw coded('The Watcher is paused. Resume it first.', 'CONFLICT');
    const source = WATCH_SOURCES.find((s) => watcher.sources[s]?.on) ?? 'needs';
    const before = team.watcher?.sent.length ?? 0;
    this.deliver(teamId, source, ['A test notice from the Watcher settings: nothing happened; this shows who its messages reach.'], 0, []);
    const after = this.teams.watcherOf(teamId).watcher?.sent.length ?? 0;
    return { sent: after > before, to: recipientsFor(watcher.sources[source].roles, team.participants, me.id).map((id) => `@${team.participants.find((p) => p.id === id)!.handle}`) };
  }

  /** What the settings page shows beside the stored settings. */
  status(teamId: string): WatcherStatus {
    const { team, watcher, me } = this.teams.watcherOf(teamId);
    const cut = this.now() - 3600_000, hour = (watcher?.sent ?? []).filter((x) => Date.parse(x.at) > cut);
    const pending: WatcherStatus['pending'] = {};
    for (const [k, p] of this.pending) if (k.startsWith(`${teamId}:`)) pending[k.slice(teamId.length + 1) as WatchSource] = p.items.length + p.more;
    const f = this.folders.get(teamId);
    const files: WatcherStatus['files'] = !watcher?.sources.files?.on ? { state: 'off' }
      : f ? { state: f.state, ...(f.detail ? { detail: f.detail } : {}) }
      : { state: 'off', detail: watcher.paused ? 'The folder watch is paused.' : 'Starts when a folder watch is available.' };
    const roles = [...new Set(team.participants.filter((p) => !p.removedAt && p.id !== me?.id).map((p) => p.role))];
    return {
      teamId, ...(watcher && me ? { watcher } : {}),
      ...(this.outside ? { outside: { webhook: this.outside.status(teamId, 'webhook'), mcp: this.outside.status(teamId, 'mcp') }, outsideRoles: me ? this.outsideRoles(team, me.id) : [] } : {}),
      sources: WATCH_SOURCES.map((id) => {
        const why = !this.available(id) ? `Its module (${WATCH_SOURCE_INFO[id].module}) is off.` : id === 'files' && (!team.projectId || !team.cwd) ? 'The team has no project folder to watch yet.' : undefined;
        return { id, ...WATCH_SOURCE_INFO[id], available: !why, ...(why ? { why } : {}) };
      }),
      messages: hour.length, wakes: hour.reduce((n, x) => n + x.wakes, 0), pending, files, roles,
    };
  }

  private handle(team: StoredTeam, id: string) { const p = team.participants.find((x) => x.id === id); return p ? `@${p.handle}` : 'A former teammate'; }
}

/** The real folder watch: one recursive fs.watch (no process; Windows' own change notification), every changed name passed on. */
export function watchFolder(folder: string, changed: (rel: string) => void, failed: (error: Error) => void): { close(): void } {
  if (!fs.statSync(folder).isDirectory()) throw new Error(`${path.basename(folder)} is not a folder.`);
  const w = fs.watch(folder, { recursive: true, persistent: false }, (_kind, name) => { if (name) changed(String(name)); });
  w.on('error', (error) => failed(error));
  return { close: () => w.close() };
}

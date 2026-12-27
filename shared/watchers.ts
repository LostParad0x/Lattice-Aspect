import type { ModuleId } from './modules.js';

/**
 * The Watcher (2026-11-23; docs/TEAM-WORKSPACE.md, "The Watcher"). The owner's design, his words (docs/LOCAL-COCKPIT-PLAN-
 * 2026-11-21.md section 7): "obviously we can't keep them awake all of the time… but we've learned how to use conversations
 * to trigger each agent to wake and read the conversation which would be enough I think", and "As we build out agent roles we
 * create one that watches specifically for new events that can be added to any team. When that agent sees the new events,
 * which we can setup with a local watchdog or event trigger/webhook/mcp subscription, it then sends a notification to the
 * team which wakes the agents who need that information."
 *
 * So a Watcher is a team role: one teammate (any runtime, local models included) the owner gives it, with plain settings on
 * the team saying what it watches and whom each kind of event concerns. When a watched event happens, the app itself, not a
 * model kept running, writes one labelled message into the team's main conversation from the Watcher, addressed to the
 * teammates whose roles the settings name. That message goes through the owner's own send (RoomService.send), so it wakes
 * them exactly as the same message typed by the owner would, under each one's own access, and starts nothing the owner's
 * message could not. The Watcher agent itself runs only when its settings ask for its judgement. Storms are bounded: events of
 * one kind are coalesced, there is a cap on messages and on wake-ups an hour, and reaching one pauses the Watcher with a plain
 * notice. This file holds what both sides read: the sources, the settings, their bounds and the words.
 */

/** What a Watcher can watch: the app's own events it already has and reads safely, and one capped folder watch. */
export const WATCH_SOURCES = ['needs', 'turns', 'run', 'issues', 'media', 'local-model', 'files'] as const;
export type WatchSource = (typeof WATCH_SOURCES)[number];

export interface WatchSourceInfo {
  label: string;
  /** What it reports, in one plain sentence (the settings page). */
  about: string;
  /** The module it needs: while that module is off the source is shown as off and reports nothing. */
  module?: ModuleId;
  /** Whether a new Watcher has it on. */
  byDefault: boolean;
}

export const WATCH_SOURCE_INFO: Readonly<Record<WatchSource, WatchSourceInfo>> = Object.freeze({
  needs: { label: 'A teammate waits for you', about: 'A teammate in this team stops to ask for your approval or an answer.', byDefault: true },
  turns: { label: 'A teammate\'s turn failed', about: 'A turn in this team\'s conversations failed, was held or ended without a clear outcome (not turns a Watcher message woke).', byDefault: true },
  run: { label: 'A Team Run stopped', about: 'This team\'s Team Run or orchestration finished, paused by itself or reached its limit.', byDefault: true },
  issues: { label: 'An issue changed', about: 'In the team\'s project: an issue was opened, moved to another status, a fix was reported, or a check failed.', module: 'issues', byDefault: true },
  media: { label: 'A picture or video is ready', about: 'Creative Studio finished a picture or a video on this PC.', module: 'local-media', byDefault: false },
  'local-model': { label: 'A local model stopped', about: 'A local model server the app started stopped or failed.', module: 'local-models', byDefault: false },
  files: { label: 'Files changed in the project', about: 'Files changed in the team\'s project folder (.git, node_modules and build folders left out). One folder watch, at most four in the app.', byDefault: false },
});

export interface WatchSourceSetting {
  on: boolean;
  /** The roles this kind of event concerns, as the roster names them (case does not matter); empty: every teammate. */
  roles: string[];
}

export interface WatchCaps {
  /** Watcher messages an hour; reaching it pauses the Watcher. */
  messagesPerHour: number;
  /** Teammates its messages may wake an hour (each recipient of each message is one); reaching it pauses the Watcher. */
  wakesPerHour: number;
  /** Events of one kind within this many seconds of the last message of that kind go out together, in one message. */
  coalesceSec: number;
}

export const WATCH_CAP_DEFAULTS: Readonly<WatchCaps> = Object.freeze({ messagesPerHour: 12, wakesPerHour: 24, coalesceSec: 60 });
export const WATCH_CAP_BOUNDS: Readonly<Record<keyof WatchCaps, readonly [number, number]>> = Object.freeze({ messagesPerHour: [1, 60], wakesPerHour: [1, 200], coalesceSec: [10, 600] });
/** Folder watches in the whole app at once. */
export const WATCH_FILES_MAX = 4;
/** Watchers in one team: one (the smallest whole version; a second one would need its own settings and caps). */
export const WATCHER_ROLE = 'Watcher';

export interface TeamWatcher {
  /** The teammate who holds the role (a participant id of this team). */
  participantId: string;
  /** Made by Add a watcher (one press): removing the Watcher also takes it off the team (its conversation is kept). */
  made?: boolean;
  /** The role the teammate had before it was given this one; it gets it back when the role is taken away. */
  formerRole?: string;
  sources: Record<WatchSource, WatchSourceSetting>;
  /** Ask the Watcher agent to summarise and decide who needs each event (one turn of its own each time); off: the app tells
   * the roles directly and no model runs. */
  judgement: boolean;
  caps: WatchCaps;
  /** Paused by the owner, or by itself when a cap was reached; nothing is told while paused. */
  paused?: { at: string; by: 'owner' | 'cap'; why: string };
  /** What it sent in the last hour, for its caps (bounded, oldest first). */
  sent: Array<{ at: string; wakes: number }>;
  createdAt: string;
  updatedAt: string;
}

/** A source the settings can name, with whether its module is on now (the page shows an off one as off). */
export interface WatchSourceView extends WatchSourceInfo { id: WatchSource; available: boolean; why?: string }

/** What the settings page reads beside the stored settings: live state the service holds in memory. */
export type OutsideWatchSource = 'webhook' | 'mcp';
export interface OutsideWatchMarker { source: OutsideWatchSource; activation: string }
export interface OutsideWatchStatus {
  state: 'off' | 'connecting' | 'armed' | 'paused' | 'reconnecting' | 'blocked';
  armedAt?: string;
  lastEventAt?: string;
  roles?: string[];
  detail?: string;
}
export interface WatcherMcpChoice { id: string; name: string; origin: string; unavailable?: string }
export type OutsideWatchInput =
  | { source: OutsideWatchSource; action: 'stop' }
  | { source: 'webhook'; action: 'arm'; roles: string[] }
  | { source: 'webhook'; action: 'rotate' }
  | { source: 'mcp'; action: 'retry' }
  | { source: 'mcp'; action: 'arm'; roles: string[]; connection: string; resource: string; confirmed: true }
  | { source: 'webhook'; action: 'edit'; roles: string[] }
  | { source: 'mcp'; action: 'edit'; roles: string[]; connection?: string; resource?: string; confirmed: true };
export const WATCHER_WEBHOOK_PATH = '/api/watcher-webhook/';

export interface WatcherStatus {
  outside?: Record<OutsideWatchSource, OutsideWatchStatus>;
  outsideRoles?: string[];
  webhookUrl?: string;
  teamId: string;
  watcher?: TeamWatcher;
  sources: WatchSourceView[];
  /** In the last hour. */
  messages: number;
  wakes: number;
  /** Events waiting to go out together (coalescing), by source. */
  pending: Partial<Record<WatchSource, number>>;
  /** The folder watch: running, ended by its time limit, off, refused (the app's limit) or failed. */
  files: { state: 'off' | 'watching' | 'ended' | 'limit' | 'failed'; until?: string; detail?: string };
  /** The roles of this team's other teammates, for the settings' choices. */
  roles: string[];
}

export const defaultSources = (available: (s: WatchSource) => boolean = () => true): Record<WatchSource, WatchSourceSetting> =>
  Object.fromEntries(WATCH_SOURCES.map((s) => [s, { on: WATCH_SOURCE_INFO[s].byDefault && available(s), roles: [] }])) as unknown as Record<WatchSource, WatchSourceSetting>;

/** Settings as the owner edits them: every part optional, merged over the current ones. */
export interface WatcherInput {
  participantId?: string;
  sources?: Partial<Record<WatchSource, Partial<WatchSourceSetting>>>;
  judgement?: boolean;
  caps?: Partial<WatchCaps>;
  /** Retry a folder watch that failed. */
  watchFilesAgain?: boolean;
}

/** The label every Watcher message starts with, so an agent reading the conversation knows who wrote it and that the app did. */
export const watcherLabel = (handle: string) => `[Watcher @${handle}, from Lattice Aspect]`;
export const WATCHER_LABEL_RE = /^\[Watcher @[a-z][a-z0-9-]{0,23}, from Lattice Aspect\] /;
/** A Watcher message's sender id (RoomMessage.sender.id). */
export const watcherSenderId = (participantId: string) => `watcher:${participantId}`;
export const isWatcherSender = (id: string | undefined) => !!id && id.startsWith('watcher:');

/** The teammates a message for these roles reaches: active, unpaused, not the Watcher; empty roles: all of them. */
export function recipientsFor(roles: readonly string[], members: ReadonlyArray<{ id: string; role: string; removedAt?: string; paused?: unknown }>, watcherId: string): string[] {
  const want = new Set(roles.map((r) => r.trim().toLowerCase()).filter(Boolean));
  return members.filter((m) => !m.removedAt && !m.paused && m.id !== watcherId && (!want.size || want.has(m.role.trim().toLowerCase()))).map((m) => m.id);
}

/**
 * The handles the Watcher's own judgement names: its reply's last "Tell: @a @b" line (or "Tell: nobody"). Only handles in
 * `allowed` count, so its judgement can narrow who is woken, never widen it past the roles the owner's settings name.
 */
export function judgedHandles(reply: string, allowed: readonly string[]): { handles: string[]; summary: string } {
  const lines = reply.replace(/\r\n?/g, '\n').trim().split('\n');
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*tell\s*:/i.test(lines[i]!)) { at = i; break; }
  if (at < 0) return { handles: [], summary: reply.trim() };
  const named = [...lines[at]!.matchAll(/@([a-z][a-z0-9-]{0,23})/gi)].map((m) => m[1]!.toLowerCase());
  const ok = new Set(allowed.map((h) => h.toLowerCase()));
  return { handles: [...new Set(named.filter((h) => ok.has(h)))], summary: lines.filter((_, i) => i !== at).join('\n').trim() };
}

export const clampCap = (k: keyof WatchCaps, v: number) => { const [lo, hi] = WATCH_CAP_BOUNDS[k]; return Math.max(lo, Math.min(hi, Math.round(v))); };

/** The same merge the settings page and a proposal apply. A new Watcher uses the ordinary defaults. */
export function watcherSettings(prior: TeamWatcher | undefined, input: WatcherInput, available: (s: WatchSource) => boolean, roleLimit: number): Pick<TeamWatcher, 'sources' | 'judgement' | 'caps'> {
  const sources = prior ? { ...prior.sources } : defaultSources(available);
  for (const source of WATCH_SOURCES) {
    const base = sources[source] ?? { on: false, roles: [] }, change = input.sources?.[source];
    const roles = change?.roles ? [...new Set(change.roles.map(r => r.trim().slice(0, roleLimit)).filter(Boolean))].slice(0, 12) : base.roles;
    sources[source] = { on: change?.on ?? base.on, roles };
  }
  const caps = { ...(prior?.caps ?? WATCH_CAP_DEFAULTS) };
  for (const [k, v] of Object.entries(input.caps ?? {})) caps[k as keyof WatchCaps] = clampCap(k as keyof WatchCaps, v as number);
  return { sources, judgement: input.judgement ?? prior?.judgement ?? false, caps };
}

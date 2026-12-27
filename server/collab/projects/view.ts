import {
  COLLAB_DURABILITY_LABEL, COLLAB_PROJECT_STATE_LABEL,
  type CollabChangeKind, type CollabDeviceView, type CollabEngineErrorCode, type CollabErrorView, type CollabFloorView, type CollabNetReason, type CollabNetworkView,
} from '../../../shared/collab/api.js';
import type { CollabEvent, CollabResult } from '../../../shared/collab/ipc.js';
import { FINAL_SYNC_STATES, type SyncState } from '../../../shared/collab/sync.js';

/**
 * The service's small picture of Shared projects (package 2E): what the engine said about each project, its devices and
 * their routes, the latest durability hint for each command, a floor waiting for the person, and the last coded error.
 *
 * Events are hints. Each one marks its project to be read again with `project.status` (the service does that, coalesced),
 * and the answer replaces what the event said; after an engine restart the whole picture is read again (`project.list`,
 * `project.status`, `project.commands`). Everything here is bounded and holds no key, grant, invitation text or secret:
 * the engine sends none in any event or answer (package 2D), and nothing here asks for one.
 */

export const VIEW_LIMITS = { projects: 256, devices: 64, durability: 200, changeKeys: 64, listeners: 64, errors: 50 } as const;

type ListItem = Extract<CollabResult<'project.list'>, { ok: true }>['projects'][number];
type StatusItem = Extract<CollabResult<'project.status'>, { ok: true }>['status'];
/** One member as the engine's project.status lists them (the binding's third fix pass). */
export type PersonItem = NonNullable<StatusItem['people']>[number];

export interface DeviceEntry { deviceId: string; personId: string | null; connection: 'connected' | 'disconnected'; route: 'direct' | 'relay' | null; seenAt: number }

export interface ProjectEntry {
  projectId: string;
  role: 'host' | 'replica';
  label: string | null;
  state: string;
  code: string | null;
  joined: boolean;
  open: boolean;
  active: boolean;
  ended: { state: string; code: string | null; at: number } | null;
  members: number;
  pending: number;
  drafts: number;
  devices: Map<string, DeviceEntry>;
  durability: Map<string, { durability: string; code: string | null; at: number }>;
  floor: CollabFloorView | null;
  lastError: CollabErrorView | null;
  /**
   * The last `collab-error` the engine sent about this project (restart-failed, end-unrecorded, …), kept apart from
   * `lastError`, which each status read replaces with the session's own: otherwise the next read would drop it silently.
   * It goes when the project is working again (connected or hosting).
   */
  engineError: CollabErrorView | null;
  /** Set by the service when it has read this project's status at least once since the engine (re)started. */
  statusRead: boolean;
  /**
   * The first page of members the engine listed with the last status read (null while it has listed none: an older
   * engine, or no read yet), and the person id its next page starts after. Labels as the engine sent them: the service
   * cleans them again when it answers the page.
   */
  people: PersonItem[] | null;
  peopleNext: string | null;
  updatedAt: number;
}

/** Words for an engine state: a replica's sync state, a host's, or the engine's own code as it is. */
export function stateLabel(state: string, entry?: Pick<ProjectEntry, 'active' | 'open'>): string {
  if (state === 'closed' && entry && !entry.active) return 'Not syncing: left';
  return (COLLAB_PROJECT_STATE_LABEL as Record<string, string>)[state] ?? state;
}

export const isFinalState = (state: string): boolean => FINAL_SYNC_STATES.has(state as SyncState);

/** Words for a command's durability; `reconcile` reads "may have been accepted", never "not accepted". */
export const durabilityLabel = (durability: string): string => (COLLAB_DURABILITY_LABEL as Record<string, string>)[durability] ?? durability;

/**
 * Sentences for the engine's `collab-error` codes the service knows (shared/collab/api.ts COLLAB_ENGINE_ERROR_CODES). The
 * engine's own message is plain too but says what the engine did; these say what it means for the person. A code not here
 * keeps the engine's words, so a new one is still shown, never dropped.
 */
export const ENGINE_ERROR_TEXT: Record<CollabEngineErrorCode, string> = {
  'engine-fault': 'The Shared projects engine met an error it could not handle, so it stopped and Lattice Aspect started it again. Projects reopen automatically.',
  'restart-failed': 'This project could not be opened again with the renewed authorisation, so it was closed. Open it again to retry.',
  'end-unrecorded': 'This project ended, but that could not be saved on this PC. It stays closed until Lattice Aspect restarts.',
  'forget-unfinished': 'This forgotten project\'s folder is still in use, so it could not be removed yet. Lattice Aspect tries again when the engine next starts.',
  'reopen-failed': 'This project could not be reopened when the Shared projects engine started.',
  'creation-unfinished': 'A shared project whose creation was interrupted could not be finished or undone.',
  'events-dropped': 'The Shared projects engine had more to report than it could send at once, so Lattice Aspect read everything again.',
  'mode-failed': 'The Shared projects engine could not change how this PC is reached on the network.',
  'keys-unreadable': 'The Shared projects engine could not read its record of recent requests, so it set the file aside (kept, not deleted). For a few minutes a share or join may answer that Lattice Aspect could not tell whether it happened: look at your shared projects before trying again.',
};

/** Sentences for the reasons the engine gives for its network's mode (shared/collab/api.ts COLLAB_NET_REASONS). */
export const NET_REASON_TEXT: Record<CollabNetReason, string> = {
  off: 'Not on the network.',
  lan: 'Listening on the local network for a shared project you host.',
  'relay-only': 'Reachable only through the relay.',
  'dial-only': 'Connecting out to a host only: nothing on this PC can be reached by another device.',
  idle: 'Not on the network: no shared project needs it.',
  waiting: 'Not on the network: the open projects are waiting for you.',
  'no-relay': 'Not on the network: relay-only is on, but no relay is set.',
  'not-configured': 'Not on the network: set how this PC may be reached first.',
  stopped: 'Not on the network: the engine is stopping.',
  'identity-changed': 'Not on the network: the identity on this PC changed.',
  'identity-forgotten': 'Not on the network: the identity was put away.',
  'identity-idle': 'Not on the network: no shared project is open.',
  'mode-failed': 'Not on the network: the engine could not take the mode asked of it.',
};

export const netReasonLabel = (reason: string): string => (NET_REASON_TEXT as Record<string, string>)[reason] ?? `Network: ${reason}.`;

/** The sentence for an ended project: why, and that forgetting it is what remains. */
export function endedReason(ended: { state: string } | null): string | null {
  if (!ended) return null;
  if (ended.state === 'access-removed') return 'Your access to this project was removed. It cannot be opened again: forget it to remove this PC\'s copy.';
  return `This attempt to join ended (${stateLabel(ended.state).toLowerCase()}). It cannot be opened again: join with a new invitation, or forget it.`;
}

/** One coded error this service saw, for the diagnostics export (package 8A): its code, which project, when; never its words. */
export interface RecentError { eventId: string; code: string; projectId: string | null; at: number }

export class CollabView {
  readonly projects = new Map<string, ProjectEntry>();
  network: CollabNetworkView | null = null;
  lastError: CollabErrorView | null = null;
  /** The last coded errors (the engine's, a session's, the service's own), newest last, at most VIEW_LIMITS.errors. */
  readonly recentErrors: RecentError[] = [];
  private errorSeq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps a coded error for the diagnostics export: the code and the time only, under an id unique in this service's run. */
  recordError(code: string, projectId: string | null): void {
    this.errorSeq += 1;
    this.recentErrors.push({ eventId: `err-${String(this.errorSeq).padStart(6, '0')}`, code, projectId, at: this.now() });
    while (this.recentErrors.length > VIEW_LIMITS.errors) this.recentErrors.shift();
  }

  private entry(projectId: string, role: 'host' | 'replica' = 'replica'): ProjectEntry {
    let e = this.projects.get(projectId);
    if (!e) {
      if (this.projects.size >= VIEW_LIMITS.projects) {
        // the oldest closed one makes room; the engine holds at most this many, so this is a guard, not a policy
        const oldest = [...this.projects.values()].filter((p) => !p.open).sort((a, b) => a.updatedAt - b.updatedAt)[0];
        if (oldest) this.projects.delete(oldest.projectId);
      }
      e = { projectId, role, label: null, state: 'closed', code: null, joined: role === 'host', open: false, active: false, ended: null, members: 0, pending: 0, drafts: 0, devices: new Map(), durability: new Map(), floor: null, lastError: null, engineError: null, statusRead: false, people: null, peopleNext: null, updatedAt: this.now() };
      this.projects.set(projectId, e);
    }
    return e;
  }

  /** The engine's list replaces which projects exist; one it no longer lists is gone (forgotten). */
  applyList(items: readonly ListItem[]): void {
    const seen = new Set<string>();
    for (const item of items.slice(0, VIEW_LIMITS.projects)) {
      seen.add(item.projectId);
      const e = this.entry(item.projectId, item.role);
      e.role = item.role; e.active = item.active; e.open = item.open; e.ended = item.ended; e.state = item.state;
      if (item.label) e.label = item.label;
      if (!item.open) { for (const d of e.devices.values()) if (d.connection === 'connected') { d.connection = 'disconnected'; d.route = null; d.seenAt = this.now(); } this.peopleGone(e); }
      e.updatedAt = this.now();
    }
    for (const id of [...this.projects.keys()]) if (!seen.has(id)) this.projects.delete(id);
  }

  /** One project's status replaces what events said about it: its state, members, pending counts, and which devices are connected. */
  applyStatus(s: StatusItem): void {
    const e = this.entry(s.projectId, s.role);
    e.role = s.role; e.state = s.state; e.members = s.members; e.pending = s.pending; e.drafts = s.drafts; e.open = true; e.statusRead = true;
    if (s.label) e.label = s.label;
    if (s.role === 'host' || s.state === 'connected') e.joined = true;
    const now = this.now(), connected = new Set<string>();
    for (const p of s.peers) {
      connected.add(p.deviceId);
      const d = e.devices.get(p.deviceId);
      if (d && d.connection === 'connected' && d.route === p.route && (p.personId === null || d.personId === p.personId)) continue;
      this.device(e, { deviceId: p.deviceId, personId: p.personId ?? d?.personId ?? null, connection: 'connected', route: p.route, seenAt: now });
    }
    for (const d of e.devices.values()) if (d.connection === 'connected' && !connected.has(d.deviceId)) { d.connection = 'disconnected'; d.route = null; d.seenAt = now; }
    if (s.lastError && e.lastError?.code !== s.lastError.code) this.recordError(s.lastError.code, s.projectId);
    e.lastError = s.lastError ? { code: s.lastError.code, message: s.lastError.detail, at: e.lastError?.code === s.lastError.code ? e.lastError.at : now } : null;
    if (s.state !== 'floor-too-low') e.floor = null;
    // an engine from before the binding's third fix pass sends no `people`: what was listed before is kept, not emptied
    if (s.people) { e.people = s.people.map((p) => ({ ...p, devices: p.devices.map((d) => ({ ...d })) })); e.peopleNext = s.peopleNext ?? null; }
    e.updatedAt = now;
  }

  /** A project the engine refused to report (no longer open): its devices are not connected any more. */
  markClosed(projectId: string): void {
    const e = this.projects.get(projectId);
    if (!e) return;
    e.open = false;
    for (const d of e.devices.values()) if (d.connection === 'connected') { d.connection = 'disconnected'; d.route = null; d.seenAt = this.now(); }
    this.peopleGone(e);
    e.updatedAt = this.now();
  }

  /**
   * The members' devices as the last status read them hold nothing once the project is closed here (package T2, the live
   * run: after Leave, a member's page still showed the host connected). This PC's own device is marked by the page itself.
   */
  private peopleGone(e: ProjectEntry): void {
    for (const p of e.people ?? []) for (const d of p.devices) d.connection = 'disconnected';
  }

  private device(e: ProjectEntry, d: DeviceEntry): void {
    e.devices.set(d.deviceId, d);
    if (e.devices.size > VIEW_LIMITS.devices) {
      const oldest = [...e.devices.values()].filter((x) => x.connection === 'disconnected').sort((a, b) => a.seenAt - b.seenAt)[0];
      e.devices.delete((oldest ?? e.devices.values().next().value!).deviceId);
    }
  }

  /** Devices remembered in the side table, shown as disconnected until the engine says otherwise. */
  remember(projectId: string, role: 'host' | 'replica', deviceIds: readonly string[]): void {
    const e = this.entry(projectId, role);
    for (const id of deviceIds) if (!e.devices.has(id)) this.device(e, { deviceId: id, personId: null, connection: 'disconnected', route: null, seenAt: 0 });
  }

  /**
   * An event's hint: applied at once for the page, and the project it names is to be read again (the service does).
   * Returns the project id it concerns, or null for one about the engine as a whole.
   */
  applyEvent(e: CollabEvent): string | null {
    const now = this.now();
    switch (e.event) {
      case 'sync-state': {
        const p = this.entry(e.projectId, e.role);
        p.state = e.state; p.code = e.code; p.joined = p.joined || e.joined; p.updatedAt = now;
        if (e.state === 'connected' || e.state === 'hosting') p.engineError = null;
        if (e.state === 'closed') this.markClosed(e.projectId);
        else p.open = true;
        if (e.state !== 'floor-too-low') p.floor = null;
        return e.projectId;
      }
      case 'peer-state': {
        const p = this.entry(e.projectId);
        const before = p.devices.get(e.deviceId);
        this.device(p, { deviceId: e.deviceId, personId: e.personId ?? before?.personId ?? null, connection: e.connection, route: e.connection === 'connected' ? e.route : null, seenAt: now });
        p.updatedAt = now;
        return e.projectId;
      }
      case 'command-state': {
        const p = this.entry(e.projectId);
        p.durability.delete(e.commandKey);
        p.durability.set(e.commandKey, { durability: e.durability, code: e.code, at: now });
        while (p.durability.size > VIEW_LIMITS.durability) p.durability.delete(p.durability.keys().next().value!);
        p.updatedAt = now;
        return e.projectId;
      }
      case 'invitation-state':
        return e.projectId;
      case 'collab-error': {
        // a known code gets the service's sentence; an unknown one keeps the engine's words (bounded by its schema)
        const err = { code: e.code, message: (ENGINE_ERROR_TEXT as Record<string, string>)[e.code] ?? (e.message || 'The Shared projects engine reported a problem.'), at: now };
        this.recordError(e.code, e.projectId ?? null);
        if (e.projectId) { const p = this.entry(e.projectId); p.engineError = err; p.updatedAt = now; return e.projectId; }
        this.lastError = err;
        return null;
      }
      case 'net-state':
        this.network = { mode: e.mode, reason: e.reason, listening: e.listen.length, nearby: this.network?.nearby ?? null, reasonLabel: netReasonLabel(e.reason) };
        return null;
      default:
        return null;
    }
  }

  setFloor(projectId: string, floor: CollabFloorView): void {
    const p = this.entry(projectId);
    p.floor = floor;
    p.state = 'floor-too-low';
    p.updatedAt = this.now();
  }

  /** After an engine restart nothing it said before holds: devices are not connected until it says so again. */
  engineGone(): void {
    for (const p of this.projects.values()) { this.markClosed(p.projectId); p.statusRead = false; }
    this.network = null;
  }

  devicesOf(projectId: string, thisDevice: string | null): CollabDeviceView[] {
    const p = this.projects.get(projectId);
    if (!p) return [];
    return [...p.devices.values()].sort((a, b) => Number(b.connection === 'connected') - Number(a.connection === 'connected') || b.seenAt - a.seenAt)
      .map((d) => ({ deviceId: d.deviceId, personId: d.personId, connection: d.connection, route: d.route, thisDevice: d.deviceId === thisDevice, seenAt: d.seenAt }));
  }
}

export interface CollabChange { kind: CollabChangeKind; projectId: string | null; rev: number }

/**
 * Changes for the page's live stream: ids and kinds only, coalesced over a short window (the same change twice in it goes
 * once), bounded (past VIEW_LIMITS.changeKeys distinct changes in one window the page is told to read every project
 * again), with a bounded number of listeners. Nothing queues for a listener that is not there.
 */
export class ChangeFeed {
  private readonly listeners = new Set<(c: CollabChange) => void>();
  private pending = new Map<string, { kind: CollabChangeKind; projectId: string | null }>();
  private overflow = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  rev = 0;

  constructor(private readonly windowMs = 100) {}

  on(listener: (c: CollabChange) => void): () => void {
    if (this.listeners.size >= VIEW_LIMITS.listeners) throw Object.assign(new Error(`At most ${VIEW_LIMITS.listeners} live streams follow Shared projects at once.`), { code: 'TOO_LARGE' });
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  change(kind: CollabChangeKind, projectId: string | null = null): void {
    if (this.closed) return;
    const key = `${kind}:${projectId ?? ''}`;
    if (!this.pending.has(key)) {
      if (this.pending.size >= VIEW_LIMITS.changeKeys) this.overflow = true;
      else this.pending.set(key, { kind, projectId });
    }
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.windowMs); this.timer.unref?.(); }
  }

  private flush(): void {
    this.timer = null;
    if (this.closed) return;
    const items = this.overflow ? [{ kind: 'projects' as const, projectId: null }] : [...this.pending.values()];
    this.pending = new Map();
    this.overflow = false;
    if (!items.length) return;
    this.rev += 1;
    for (const item of items) for (const listener of [...this.listeners]) {
      try { listener({ ...item, rev: this.rev }); } catch { /* the listener's own */ }
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }
}

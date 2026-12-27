import type { Capability } from '../../../shared/collab/access.js';
import type { PersonId, ScopeId } from '../../../shared/collab/ids.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectSnapshot, ProjectState } from '../../../shared/collab/records.js';
import { holdsScope, memberCapabilities, scopeCapabilities } from './access.js';
import { canonicalBytes, fromB64url, hmac, parseBoundedJson, sameBytes, toB64url, utf8 } from './bytes.js';
import { own } from './maps.js';
import type { CommandRegistry } from './registry.js';

/**
 * Per-recipient projection (docs/collab/ARCHITECTURE.md, decision 9; BRIEF.md 4, last two paragraphs). Before anything
 * leaves the host for a member it is filtered by what that member may have now: events, snapshot entries, manifests and
 * the names in them. The full log is never sent with entries hidden by the page. Cursors are opaque and bound to the
 * member's access revision, so a change in what they may see ends the cursor and they get a fresh permitted snapshot.
 */

export interface RecipientView {
  personId: PersonId;
  active: boolean;
  accessRevision: number;
  /** The scopes they hold now. */
  held: ReadonlySet<ScopeId>;
  /** Their capabilities in one scope now (content ones only if they hold it). */
  capsIn(scopeId: ScopeId): ReadonlySet<Capability>;
}

export function recipientView(state: Readonly<ProjectState>, personId: PersonId): RecipientView {
  const m = own(state.members, personId), active = m?.status === 'active';
  const held = new Set<ScopeId>(active ? Object.keys(state.scopes).filter((s) => holdsScope(state, personId, s)) : []);
  const cache = new Map<ScopeId, ReadonlySet<Capability>>();
  return {
    personId, active, accessRevision: m?.accessRevision ?? 0, held,
    capsIn: (scopeId) => {
      let caps = cache.get(scopeId);
      if (!caps) cache.set(scopeId, (caps = active ? scopeCapabilities(state, personId, scopeId) : new Set()));
      return caps;
    },
  };
}

/** Whether a recipient may receive an event at all: they hold its scope and, when it has an audience, have that capability there. */
export function eventVisible(view: RecipientView, event: LogEvent): boolean {
  if (!view.active || !view.held.has(event.scopeId)) return false;
  return event.audience === null || view.capsIn(event.scopeId).has(event.audience as Capability);
}

export type ProjectedEvent =
  | { kind: 'event'; event: LogEvent; redacted: boolean }
  /** A resource left a scope the recipient holds, for one they do not: they learn only that it left. */
  | { kind: 'withdrawn'; seq: number; target: { type: string; id: string } };

/**
 * The events one recipient may have, in order. An event they may not have is left out entirely (its sequence number is
 * the only trace: a gap); one they may have only part of is redacted by its command type, and `redacted` says so (its
 * hash then no longer matches). Events of unknown types are carried by their scope like any other, never dropped.
 */
export function projectEvents(state: Readonly<ProjectState>, personId: PersonId, events: readonly LogEvent[], registry?: CommandRegistry): ProjectedEvent[] {
  const view = recipientView(state, personId);
  if (!view.active) return [];
  const out: ProjectedEvent[] = [];
  for (const e of events) {
    if (eventVisible(view, e)) {
      let event: LogEvent | null = e, redacted = false;
      const spec = registry?.get(e.type);
      if (spec?.project) {
        event = spec.project(e, view, state);
        if (!event) continue;
        redacted = event !== e;
      }
      // the scope a resource came from is not theirs to learn unless they hold it
      if (event.withdrawFrom && !view.held.has(event.withdrawFrom)) { event = { ...event, withdrawFrom: null }; redacted = true; }
      out.push({ kind: 'event', event, redacted });
    } else if (e.withdrawFrom && view.held.has(e.withdrawFrom)) {
      out.push({ kind: 'withdrawn', seq: e.seq, target: { ...e.target } });
    }
  }
  return out;
}

/** The snapshot one recipient may have: members and offered agents for all; scopes, resources and grants only as far as they hold them. */
export function projectSnapshot(state: Readonly<ProjectState>, personId: PersonId): ProjectSnapshot | null {
  const view = recipientView(state, personId);
  if (!view.active) return null;
  const manages = memberCapabilities(state, personId).has('members.manage');
  const devicesOf = (p: PersonId) => Object.values(state.devices).filter((d) => d.personId === p).map((d) => d.deviceId).sort();
  return {
    projectId: state.projectId,
    name: state.name,
    lifecycle: state.lifecycle,
    authority: { incarnationId: state.authority.incarnationId, epoch: state.authority.epoch, hostDeviceId: state.authority.hostDeviceId },
    headSeq: state.head.seq,
    accessRevision: view.accessRevision,
    members: Object.values(state.members).map((m) => ({ personId: m.personId, role: m.role, label: m.label, status: m.status, devices: devicesOf(m.personId) })).sort((a, b) => a.personId.localeCompare(b.personId)),
    scopes: Object.values(state.scopes).filter((s) => view.held.has(s.id)).map((s) => structuredClone(s)),
    resources: Object.values(state.resources).filter((r) => view.held.has(r.scopeId)).map((r) => ({ ...r })),
    invitations: manages ? Object.values(state.invitations).map(({ secretHash: _hidden, ...rest }) => structuredClone(rest)) : [],
    grants: Object.values(state.grants).flatMap((g) => {
      const scopes = g.scopes.filter((s) => view.held.has(s));
      return scopes.length ? [{ ...structuredClone(g), scopes }] : [];
    }),
    agents: Object.values(state.agents).map((a) => structuredClone(a)),
    transfer: state.transfer ? { ...state.transfer } : null,
  };
}

/** A manifest (files, artifacts, chunks) narrowed to the entries in scopes the recipient holds. */
export function projectManifest<T extends { scopeId: ScopeId }>(state: Readonly<ProjectState>, personId: PersonId, entries: readonly T[]): T[] {
  const view = recipientView(state, personId);
  return view.active ? entries.filter((e) => view.held.has(e.scopeId)) : [];
}

/**
 * Whether a member may be a standby host: they hold every scope and every audience the log uses, so their replica is
 * complete, not an ordinary member's partial one. Counts only, so the answer names no scope they do not hold.
 */
export function standbyEligibility(state: Readonly<ProjectState>, personId: PersonId): { eligible: boolean; missingScopes: number; missingCapabilities: Capability[] } {
  const m = own(state.members, personId);
  if (!m || m.status !== 'active') return { eligible: false, missingScopes: Object.keys(state.scopes).length, missingCapabilities: [] };
  const missingScopes = Object.keys(state.scopes).filter((s) => !holdsScope(state, personId, s)).length;
  const caps = memberCapabilities(state, personId);
  const missingCapabilities = AUDIENCE_CAPABILITIES.filter((c) => !caps.has(c));
  return { eligible: missingScopes === 0 && missingCapabilities.length === 0, missingScopes, missingCapabilities };
}
/** Capabilities an event's audience can require in the core: a standby needs each to see every event. */
const AUDIENCE_CAPABILITIES: Capability[] = ['members.manage'];

export const holdsEveryScope = (state: Readonly<ProjectState>, personId: PersonId): boolean => standbyEligibility(state, personId).eligible;

// ---------------------------------------------------------------- cursors

const CURSOR_DOMAIN = utf8('lattice-collab/cursor/v1\n');
const CURSOR_PREFIX = 'c1.';

/** An opaque cursor for one recipient at one position, under their current access revision. `key` is the host's own secret. */
export function makeCursor(key: Uint8Array, state: Readonly<ProjectState>, personId: PersonId, seq: number = state.head.seq): string {
  const body = canonicalBytes({ p: state.projectId, i: state.authority.incarnationId, r: personId, s: seq, a: own(state.members, personId)?.accessRevision ?? 0 });
  return `${CURSOR_PREFIX}${toB64url(body)}.${toB64url(hmac(key, CURSOR_DOMAIN, body).subarray(0, 16))}`;
}

export type CursorCheck =
  | { ok: true; seq: number }
  | { ok: false; code: 'malformed' | 'forged' | 'other-project' | 'other-recipient' | 'incarnation-changed' | 'not-member' | 'access-changed' | 'ahead' };

/** Reads a cursor back. Anything but `ok` means: send this recipient a fresh permitted snapshot and a new cursor. */
export function openCursor(key: Uint8Array, cursor: string, state: Readonly<ProjectState>, personId: PersonId): CursorCheck {
  if (typeof cursor !== 'string' || cursor.length > 1024 || !cursor.startsWith(CURSOR_PREFIX)) return { ok: false, code: 'malformed' };
  const [bodyText, macText, extra] = cursor.slice(CURSOR_PREFIX.length).split('.');
  const body = bodyText ? fromB64url(bodyText) : null, mac = macText ? fromB64url(macText) : null;
  if (!body || !mac || extra !== undefined) return { ok: false, code: 'malformed' };
  if (!sameBytes(mac, hmac(key, CURSOR_DOMAIN, body).subarray(0, 16))) return { ok: false, code: 'forged' };
  const parsed = parseBoundedJson(body, 1024, 2);
  const c = parsed.ok ? (parsed.value as { p?: unknown; i?: unknown; r?: unknown; s?: unknown; a?: unknown }) : null;
  if (!c || typeof c.s !== 'number' || typeof c.a !== 'number') return { ok: false, code: 'malformed' };
  if (c.p !== state.projectId) return { ok: false, code: 'other-project' };
  if (c.r !== personId) return { ok: false, code: 'other-recipient' };
  if (c.i !== state.authority.incarnationId) return { ok: false, code: 'incarnation-changed' };
  const m = own(state.members, personId);
  if (!m || m.status !== 'active') return { ok: false, code: 'not-member' };
  if (c.a !== m.accessRevision) return { ok: false, code: 'access-changed' };
  if (c.s > state.head.seq || c.s < 0) return { ok: false, code: 'ahead' };
  return { ok: true, seq: c.s };
}

export type SyncPlan =
  | { kind: 'events'; afterSeq: number }
  | { kind: 'snapshot'; reason: string; snapshot: ProjectSnapshot; cursor: string }
  | { kind: 'none'; reason: 'not-member' };

/**
 * What to send a recipient who presents a cursor (or none): the events after it, or, when it is missing or no longer
 * valid, a fresh permitted snapshot with a cursor at the head. The caller reads the events from the store and passes them
 * through `projectEvents`.
 */
export function planSync(key: Uint8Array, state: Readonly<ProjectState>, personId: PersonId, cursor: string | null): SyncPlan {
  const snapshot = projectSnapshot(state, personId);
  if (!snapshot) return { kind: 'none', reason: 'not-member' };
  if (cursor) {
    const opened = openCursor(key, cursor, state, personId);
    if (opened.ok) return { kind: 'events', afterSeq: opened.seq };
    return { kind: 'snapshot', reason: opened.code, snapshot, cursor: makeCursor(key, state, personId) };
  }
  return { kind: 'snapshot', reason: 'no-cursor', snapshot, cursor: makeCursor(key, state, personId) };
}

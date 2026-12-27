import type { ProjectState } from '../../../shared/collab/records.js';

/**
 * The project state's maps are keyed by ids peers send. They are objects with no prototype, read only through own
 * properties, so an id such as `toString` finds nothing and `__proto__` is an ordinary key (fix pass, 2026-11-22). A
 * state that went through JSON or structuredClone comes back with ordinary objects, so every load goes through
 * `hardenState`.
 */

/** A map with no prototype. */
export function dict<T>(from?: Record<string, T> | null): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (from) for (const key of Object.keys(from)) out[key] = from[key] as T;
  return out;
}

/** The value stored under `key` itself, never one inherited from a prototype. */
export function own<T>(map: Record<string, T> | undefined | null, key: string): T | undefined {
  return map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** Gives every peer-keyed map in a state no prototype, in place, keeping each map's key order. */
export function hardenState<S extends ProjectState>(state: S): S {
  state.members = dict(state.members);
  state.scopes = dict(state.scopes);
  state.grants = dict(state.grants);
  state.agents = dict(state.agents);
  state.devices = dict(state.devices);
  state.revocations = dict(state.revocations);
  for (const key of Object.keys(state.revocations)) {
    const r = state.revocations[key]!;
    state.revocations[key] = { floorSeq: r.floorSeq, devices: dict(r.devices) };
  }
  state.revisions = dict(state.revisions);
  state.recentCommands = dict(state.recentCommands);
  state.resources = dict(state.resources);
  state.invitations = dict(state.invitations);
  state.ext = dict(state.ext);
  return state;
}

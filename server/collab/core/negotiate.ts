import { COLLAB_TRANSFER_DEFAULTS, COLLAB_TRANSFER_FLOORS } from '../../../shared/collab/limits.js';
import { COLLAB_PROTOCOL, protocolOfferSchema, type LogEvent, type ProtocolOffer, type ProtocolVersion } from '../../../shared/collab/protocol.js';
import { PROJECT_STATE_VERSION } from '../../../shared/collab/records.js';
import type { CommandRegistry } from './registry.js';

/**
 * Version negotiation (BRIEF.md 6.3, acceptance A43). Before anything else, two peers compare what they speak: the
 * protocol's major and minor, each durable schema's version and oldest reader, the features each requires and the
 * transfer bounds. An incompatible pair is refused with every reason, so the page can say which app to update; a pair
 * that can read but not safely write each other's newest records gets read-only for the older side. Nothing is
 * weakened to make a connection work, and nothing a peer sends that this side does not understand is thrown away.
 */

export type NegotiationCode =
  | 'malformed' | 'protocol-major' | 'missing-feature' | 'peer-missing-feature' | 'schema-unreadable' | 'peer-schema-unreadable'
  | 'schema-unknown-required' | 'peer-schema-unknown-required' | 'schema-older' | 'peer-schema-older' | 'schema-unknown' | 'bounds';
export interface NegotiationReason {
  code: NegotiationCode;
  detail: string;
}
export type Mode = 'full' | 'read-only';
export type Negotiation =
  | { ok: true; protocol: ProtocolVersion; localMode: Mode; remoteMode: Mode; bounds: ProtocolOffer['bounds']; features: string[]; notes: NegotiationReason[] }
  | { ok: false; reasons: NegotiationReason[] };

/** The durable schemas the core writes. Later packages add theirs to the offer they make. */
export const CORE_SCHEMAS: ProtocolOffer['schemas'] = {
  'collab.log': { version: 1, minReader: 1, required: true },
  'collab.state': { version: PROJECT_STATE_VERSION, minReader: 1, required: false },
};
export const CORE_FEATURES = ['envelope.v1', 'projection.v1', 'invitations.v1'];

/** This build's offer. */
export function coreOffer(app: string, extra: Partial<Pick<ProtocolOffer, 'schemas' | 'features' | 'requires'>> = {}): ProtocolOffer {
  return {
    protocol: { ...COLLAB_PROTOCOL }, app,
    schemas: { ...CORE_SCHEMAS, ...(extra.schemas ?? {}) },
    features: [...new Set([...CORE_FEATURES, ...(extra.features ?? [])])],
    requires: [...new Set(['envelope.v1', ...(extra.requires ?? [])])],
    bounds: { ...COLLAB_TRANSFER_DEFAULTS },
  };
}

/** Compares this side's offer with what the peer sent. `localMode` is what this side may do; `remoteMode` what the peer may. */
export function negotiate(local: ProtocolOffer, remoteRaw: unknown): Negotiation {
  const parsed = protocolOfferSchema.safeParse(remoteRaw);
  if (!parsed.success) return { ok: false, reasons: [{ code: 'malformed', detail: "The other app's description of what it speaks is not readable." }] };
  const remote = parsed.data, reasons: NegotiationReason[] = [], notes: NegotiationReason[] = [];
  let localMode: Mode = 'full', remoteMode: Mode = 'full';

  if (remote.protocol.major !== local.protocol.major) {
    const older = remote.protocol.major < local.protocol.major ? 'the other app' : 'this app';
    reasons.push({ code: 'protocol-major', detail: `The apps speak different protocol versions (${local.protocol.major} here, ${remote.protocol.major} there). Update ${older}.` });
  }
  for (const f of remote.requires) if (!local.features.includes(f)) reasons.push({ code: 'missing-feature', detail: `The other app requires ${f}, which this app does not support. Update this app.` });
  for (const f of local.requires) if (!remote.features.includes(f)) reasons.push({ code: 'peer-missing-feature', detail: `This app requires ${f}, which the other app does not support. Update the other app.` });

  for (const name of [...new Set([...Object.keys(local.schemas), ...Object.keys(remote.schemas)])].sort()) {
    const l = local.schemas[name], r = remote.schemas[name];
    if (r && !l) {
      if (r.required) reasons.push({ code: 'schema-unknown-required', detail: `The other app writes ${name}, which this app does not know. Update this app.` });
      else notes.push({ code: 'schema-unknown', detail: `The other app writes ${name}, which this app does not know; it is kept as it arrives, not read.` });
      continue;
    }
    if (l && !r) {
      if (l.required) reasons.push({ code: 'peer-schema-unknown-required', detail: `This app writes ${name}, which the other app does not know. Update the other app.` });
      continue;
    }
    if (!l || !r) continue;
    if (l.version < r.minReader) reasons.push({ code: 'schema-unreadable', detail: `The other app writes ${name} version ${r.version}, which this app cannot read. Update this app.` });
    else if (r.version < l.minReader) reasons.push({ code: 'peer-schema-unreadable', detail: `This app writes ${name} version ${l.version}, which the other app cannot read. Update the other app.` });
    else if (l.version < r.version) { localMode = 'read-only'; notes.push({ code: 'schema-older', detail: `This app is older for ${name}: it can read the project but not change it until it is updated.` }); }
    else if (r.version < l.version) { remoteMode = 'read-only'; notes.push({ code: 'peer-schema-older', detail: `The other app is older for ${name}: it can read the project but not change it until it is updated.` }); }
  }

  const bounds = {
    frameBytes: Math.min(local.bounds.frameBytes, remote.bounds.frameBytes),
    chunkBytes: Math.min(local.bounds.chunkBytes, remote.bounds.chunkBytes),
    inFlightChunks: Math.min(local.bounds.inFlightChunks, remote.bounds.inFlightChunks),
    bulkTransfers: Math.min(local.bounds.bulkTransfers, remote.bounds.bulkTransfers),
  };
  for (const k of Object.keys(bounds) as Array<keyof typeof bounds>) {
    if (bounds[k] < COLLAB_TRANSFER_FLOORS[k]) reasons.push({ code: 'bounds', detail: `The other app offers ${k} of ${bounds[k]}, below the ${COLLAB_TRANSFER_FLOORS[k]} this app needs.` });
  }

  if (reasons.length) return { ok: false, reasons };
  return {
    ok: true,
    protocol: { major: local.protocol.major, minor: Math.min(local.protocol.minor, remote.protocol.minor) },
    localMode, remoteMode, bounds,
    features: local.features.filter((f) => remote.features.includes(f)).sort(),
    notes,
  };
}

/**
 * Splits events by whether this build knows their type. The unknown ones are carried (stored, forwarded, projected by
 * their scope), never discarded; a log that holds any opens read-only (log.ts).
 */
export function partitionEvents(events: readonly LogEvent[], registry: CommandRegistry): { known: LogEvent[]; unknown: LogEvent[] } {
  const known: LogEvent[] = [], unknown: LogEvent[] = [];
  for (const e of events) (registry.has(e.type) ? known : unknown).push(e);
  return { known, unknown };
}

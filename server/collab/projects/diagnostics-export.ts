import type { CollabConnectionSettings, CollabProjectSummary } from '../../../shared/collab/api.js';
import type { CollabEngineStatus, CollabResult } from '../../../shared/collab/ipc.js';
import type { RecentError } from './view.js';

/**
 * The sanitized diagnostics export (package 8A; BRIEF section 16): one JSON document a person can save and hand to whoever
 * helps them, with versions, per-project state categories, connection categories, queue and replication counts, engine
 * restarts and recent error codes with their event ids and times.
 *
 * What it never holds, by construction: a token, key, grant or invitation text or code; a person's, device's or project's
 * name or label; a message's or document's content; a file path; a peer's or this PC's address; a person, device or
 * project id (projects are `p1`, `p2`… in this document only). Every string in it is either a fixed word of this file or a
 * code that passed `code()` (letters, digits and `_ . : -`, at most 64), a build id that passed the build pattern, or an
 * ISO time. Free text the service or engine wrote (error messages, reasons, details) is left out whole, never cleaned:
 * a message can carry a path or a name, and a cleaner can miss one. `diagnostics-export.test.ts` feeds every field a
 * distinctive secret and checks none comes out.
 */

export const DIAGNOSTICS_EXPORT_KIND = 'lattice-aspect-shared-projects-diagnostics';
export const DIAGNOSTICS_EXPORT_FORMAT = 1;

type NetStatus = Extract<CollabResult<'net.status'>, { ok: true }>;

export interface DiagnosticsExportInput {
  now: number;
  versions: { appBuild: string; collabProtocol: { major: number; minor: number }; ipcProtocol: number; storeSchema: number; dataSchema: number; invitationFormat: number };
  engine: CollabEngineStatus;
  /** How many times the engine became ready since this service started (the first start included). */
  engineStarts: number;
  identity: string;
  network: NetStatus | null;
  networkError: string | null;
  connection: CollabConnectionSettings;
  grant: string;
  listeningWanted: boolean;
  projects: Array<{
    summary: CollabProjectSummary;
    durability: Iterable<{ durability: string }>;
    invitations: ReadonlyArray<{ state: string; expiresAt: number }>;
  }>;
  errors: readonly RecentError[];
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A code as it is when it reads as one; anything else is `other`, never its text. */
export const code = (value: unknown): string => (typeof value === 'string' && CODE.test(value) ? value : 'other');
const codeOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : code(value));
const BUILD = /^[A-Za-z0-9._:-]{1,128}$/;
const build = (value: unknown): string => (typeof value === 'string' && BUILD.test(value) ? value : 'other');
const NODE = /^v?\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const iso = (ms: number | null | undefined): string | null => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
/** An ISO time the supervisor wrote, re-read as a time so nothing else can pass through it. */
const isoText = (value: string | undefined): string | null => (value && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);
const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);
const tally = (values: Iterable<string>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const v of values) { const k = code(v); out[k] = (out[k] ?? 0) + 1; }
  return out;
};

export function buildDiagnosticsExport(input: DiagnosticsExportInput) {
  const refs = new Map<string, string>();
  input.projects.forEach((p, i) => refs.set(p.summary.projectId, `p${i + 1}`));
  const refOf = (projectId: string | null): string | null => (projectId === null ? null : refs.get(projectId) ?? 'gone');

  const e = input.engine;
  const net = input.network;
  const connections = { direct: 0, relay: 0, off: 0 };
  const projects = input.projects.map(({ summary: s, durability, invitations }) => {
    const c = s.connection === 'direct' || s.connection === 'relay' ? s.connection : s.connection === 'mixed' ? 'mixed' : 'off';
    if (c === 'direct' || c === 'relay' || c === 'off') connections[c] += 1;
    else { connections.direct += 1; connections.relay += 1; }
    const inv = tally(invitations.map((i) => (i.state === 'open' && i.expiresAt <= input.now ? 'expired' : i.state)));
    return {
      ref: refs.get(s.projectId)!,
      role: code(s.role), memberRole: codeOrNull(s.memberRole), state: code(s.state),
      joined: !!s.joined, open: !!s.open, active: !!s.active, ended: s.ended ? code(s.ended.state) : null,
      attachedToLocalProject: s.localProjectId !== null,
      members: count(s.members), connectedDevices: count(s.connectedDevices), connection: c,
      queue: { commands: count(s.pending.commands), drafts: count(s.pending.drafts) },
      durability: tally([...durability].map((d) => d.durability)),
      invitations: inv,
      needsYou: codeOrNull(s.needsYou),
      lastError: s.lastError ? { code: code(s.lastError.code), at: iso(s.lastError.at) } : null,
    };
  });

  return {
    kind: DIAGNOSTICS_EXPORT_KIND,
    format: DIAGNOSTICS_EXPORT_FORMAT,
    exportedAt: new Date(input.now).toISOString(),
    note: 'Sanitized Shared projects diagnostics from Lattice Aspect. It holds codes, counts, versions and times only: no key, grant, invitation, name, label, message or document content, file path, address or person, device or project id. Projects are numbered p1, p2 and so on in this file only.',
    versions: {
      appBuild: build(input.versions.appBuild),
      protocol: `${count(input.versions.collabProtocol.major)}.${count(input.versions.collabProtocol.minor)}`,
      ipcProtocol: count(input.versions.ipcProtocol),
      storeSchema: count(input.versions.storeSchema),
      dataSchema: count(input.versions.dataSchema),
      invitationFormat: count(input.versions.invitationFormat),
      engine: e.engine ? { protocol: count(e.engine.protocol), build: build(e.engine.build), node: NODE.test(e.engine.node) ? e.engine.node : 'other' } : null,
    },
    engine: {
      state: code(e.state), since: isoText(e.since),
      restarts: count(e.restarts), maxRestarts: count(e.maxRestarts),
      startsSinceAppStart: count(input.engineStarts), restartsSinceAppStart: Math.max(0, count(input.engineStarts) - 1),
      lastHeartbeatAt: isoText(e.lastHeartbeatAt),
      lastError: e.lastError ? { code: code(e.lastError.code), at: isoText(e.lastError.at) } : null,
      services: (e.engine?.services ?? []).slice(0, 32).map((sv) => ({ name: code(sv.name), state: code(sv.state) })),
    },
    identity: code(input.identity),
    network: net ? {
      mode: code(net.mode), reason: code(net.reason), identityHeld: !!net.identity,
      listening: count(net.listen.length), nearby: !!net.nearby,
      relays: net.relays.slice(0, 8).map((r) => ({ state: code(r.state), grant: code(r.grant) })),
      peers: { total: count(net.peers.length), byState: tally(net.peers.map((p) => p.state)), direct: net.peers.filter((p) => p.route === 'direct').length, relay: net.peers.filter((p) => p.route === 'relay').length, noRoute: net.peers.filter((p) => p.route === null).length },
      counters: { strikes: count(net.counters.strikes), dropped: count(net.counters.dropped), bans: count(net.counters.bans), eventsDropped: count(net.counters.eventsDropped) },
      configured: { lan: !!net.configured.lan, relayOnly: !!net.configured.relayOnly, relays: count(net.configured.relays), rendezvous: !!net.configured.rendezvous, grant: !!net.configured.grant },
    } : null,
    networkError: codeOrNull(input.networkError),
    connection: {
      lan: !!input.connection.lan.enabled, lanAddresses: count(input.connection.lan.addresses.length), fixedPort: input.connection.lan.port !== 0,
      nearby: !!input.connection.nearby, relayOnly: !!input.connection.relayOnly, relays: count(input.connection.relays.length),
      rendezvous: !!input.connection.rendezvous, grant: code(input.grant), listeningWanted: !!input.listeningWanted,
    },
    /** Projects by how this device reaches the others now: directly, through a relay, or not at all (a mixed one counts in both). */
    connections,
    replication: {
      projects: projects.length,
      open: projects.filter((p) => p.open).length,
      liveSessions: projects.filter((p) => p.open && p.connectedDevices > 0).length,
      unsentCommands: projects.reduce((n, p) => n + p.queue.commands, 0),
      drafts: projects.reduce((n, p) => n + p.queue.drafts, 0),
    },
    projects,
    errors: input.errors.slice(-50).map((r) => ({ eventId: code(r.eventId), code: code(r.code), project: refOf(r.projectId), at: iso(r.at) })),
  };
}

export type DiagnosticsExport = ReturnType<typeof buildDiagnosticsExport>;

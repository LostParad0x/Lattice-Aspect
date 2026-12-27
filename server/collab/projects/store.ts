import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v3';
import { ROLES, type Role } from '../../../shared/collab/access.js';
import { COLLAB_INVITE_ROLES, type CollabConnectionSettings, type CollabInviteRole } from '../../../shared/collab/api.js';
import { writeJsonAtomic } from '../../store.js';
import { ensureMarker, readMarker } from '../store/paths.js';
import { CollabRouteError } from './errors.js';

/**
 * What the service keeps of Shared projects on its own side (package 2E), beside the engine's stores, in
 * <data folder>/collab/service/:
 *
 * - `projects.json`, the side table: which local project (data/workspace.json) each shared project is attached to, how
 *   this device holds it, the role this person has in it, and the invitations made here (ids, role, route, times and
 *   state; never their text, secret or comparison code). The project record and workspace.json keep their schema
 *   (docs/collab/ARCHITECTURE.md, decision 17): a local project's private history stays where it is and is never shared.
 * - `connection.json`, the connection settings (no secret in it).
 * - `relay-grant.json`, the relay service's grant, kept by SecretStore (server/collab/service.ts), never here.
 *
 * Each file is written whole (writeJsonAtomic: temporary file, flush, rename) with a version. Before the first write the
 * collab folder's marker is made (package 1C's ensureMarker), so a build from before Shared projects leaves the folder
 * alone, as it does the engine's stores; a marker or a file from a newer build makes this side read-only (nothing is
 * written, READ_ONLY). A damaged file is read as empty and set aside as `<name>.unreadable-<time>` at the next write,
 * never deleted. Nothing is written until the person shares, joins or saves settings (A01).
 */

export const SIDE_TABLE_FILE = path.join('collab', 'service', 'projects.json');
export const CONNECTION_FILE = path.join('collab', 'service', 'connection.json');
/** The grant's file, relative to the data folder, for SecretStore (which takes forward slashes too). */
export const GRANT_FILE = 'collab/service/relay-grant.json';
export const GRANT_ENTROPY = 'agentic-os-collab-relay-grant';
export const SERVICE_FILES_VERSION = 1;

/** At most this many shared projects are kept (the engine holds 256), invitations per project, and devices remembered per project. */
export const SIDE_LIMITS = { projects: 256, invitations: 64, devices: 64 } as const;

const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const shared = z.string().regex(/^sp_[0-9a-f]{32}$/);
const invitationRecordSchema = z.object({
  invitationId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),
  role: z.enum(COLLAB_INVITE_ROLES),
  route: z.enum(['lan', 'relay']),
  createdAt: time,
  expiresAt: time,
  state: z.enum(['open', 'used', 'expired', 'cancelled']),
  endedAt: time.nullable(),
  /**
   * Where this invitation says the host listens (the engine's listen addresses for the chosen addresses, port included,
   * without the peer id). They belong to the invitation, not to the saved settings: the service listens on them while it
   * is open, and while a member it let in may come back (used).
   */
  listen: z.array(z.string().regex(/^\/ip[46]\/[0-9A-Fa-f:.]{2,64}\/tcp\/\d{1,5}$/)).max(8).optional(),
}).strict();
const recordSchema = z.object({
  sharedProjectId: shared,
  localProjectId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).nullable(),
  role: z.enum(['host', 'replica']),
  /** Null for a project adopted from the engine's list after a crash, whose invited role this side never learned. */
  memberRole: z.enum(ROLES).nullable(),
  name: z.string().max(120).nullable(),
  hostDeviceId: z.string().regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/).nullable(),
  createdAt: time,
  updatedAt: time,
  requestKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).nullable(),
  /** Someone other than this person has been in the project: a host keeps listening for them while it is shared. */
  othersJoined: z.boolean(),
  invitations: z.array(invitationRecordSchema).max(SIDE_LIMITS.invitations),
  /** Devices seen connected in it, so the view can show one that left as disconnected. */
  devices: z.array(z.string().regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/)).max(SIDE_LIMITS.devices),
  /**
   * The person forgot it and the engine closed it, but could not remove its folder yet (`forgotten: false`): it is no longer
   * listed, and the record goes only once the engine confirms (the forget asked again after its next start finishes it).
   */
  forgetting: z.boolean().optional(),
  /**
   * `join`: written before the engine is asked to join, so a crash or a failed write after the engine's answer cannot leave
   * a project the engine holds and this side does not know. Completed when the engine answers; settled at the next start
   * from the engine's list otherwise.
   */
  intent: z.literal('join').optional(),
  /** Adopted from the engine's list (a project it holds that this table lacked): not attached to a local project yet. */
  adopted: z.boolean().optional(),
}).strict();
const sideTableSchema = z.object({ version: z.literal(SERVICE_FILES_VERSION), records: z.array(recordSchema).max(SIDE_LIMITS.projects) }).strict();

const connectionSchema = z.object({
  version: z.literal(SERVICE_FILES_VERSION),
  lan: z.object({ enabled: z.boolean(), addresses: z.array(z.string().max(64)).max(8), port: z.number().int().min(0).max(65_535) }).strict(),
  nearby: z.boolean(),
  relayOnly: z.boolean(),
  relays: z.array(z.string().max(256)).max(8),
  rendezvous: z.string().max(512).nullable(),
  // package Z2: optional, so a file written before it reads as before (asking the router on)
  routerMapping: z.boolean().optional(),
  updatedAt: time,
}).strict();

export type InvitationRecord = z.infer<typeof invitationRecordSchema>;
export type SharedProjectRecord = z.infer<typeof recordSchema>;

type Read<T> = { kind: 'none' } | { kind: 'ok'; value: T } | { kind: 'damaged' } | { kind: 'newer' } | { kind: 'busy' };

/** A file as read: missing, valid, damaged (unparseable or the wrong shape), from a newer build, or not readable just now. */
function readVersioned<T>(file: string, schema: z.ZodType<T>): Read<T> {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'busy' };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { kind: 'damaged' }; }
  const version = raw && typeof raw === 'object' ? (raw as { version?: unknown }).version : undefined;
  if (typeof version === 'number' && version > SERVICE_FILES_VERSION) return { kind: 'newer' };
  const parsed = schema.safeParse(raw);
  return parsed.success ? { kind: 'ok', value: parsed.data } : { kind: 'damaged' };
}

const READ_ONLY_TEXT = 'Shared projects data on this PC was written by a newer version of Lattice Aspect, so this version changes none of it. Update Lattice Aspect.';
const BUSY_TEXT = 'The Shared projects records could not be read or written just now (a file is held open). Try again in a moment.';

/** One of the service's own files: read once, cached, written whole after the collab folder's marker. */
class ServiceFile<T> {
  private cached?: Read<T>;
  constructor(private readonly dataDir: string, private readonly rel: string, private readonly schema: z.ZodType<T>) {}

  get file(): string { return path.join(this.dataDir, this.rel); }

  read(): Read<T> {
    if (this.cached && this.cached.kind !== 'busy') return this.cached;
    const read = readVersioned(this.file, this.schema);
    if (read.kind !== 'busy') this.cached = read;
    return read;
  }

  /** Whether this side may write: not when the marker or this file is a newer build's. */
  writable(): { ok: true } | { ok: false; why: 'newer' | 'busy' } {
    const marker = readMarker(path.join(this.dataDir, 'collab'));
    if (marker.state === 'newer') return { ok: false, why: 'newer' };
    const read = this.read();
    if (read.kind === 'newer') return { ok: false, why: 'newer' };
    if (read.kind === 'busy') return { ok: false, why: 'busy' };
    return { ok: true };
  }

  assertWritable(): void {
    const w = this.writable();
    if (!w.ok) throw w.why === 'newer' ? new CollabRouteError(READ_ONLY_TEXT, 'READ_ONLY', 403) : new CollabRouteError(BUSY_TEXT, 'BUSY', 503);
  }

  write(value: T): void {
    this.assertWritable();
    const root = path.join(this.dataDir, 'collab');
    let marker: ReturnType<typeof ensureMarker>;
    try { marker = ensureMarker(root); } catch (error) { throw osRefusal(error); }
    if (marker.state === 'newer') throw new CollabRouteError(READ_ONLY_TEXT, 'READ_ONLY', 403);
    // a damaged file is kept beside, never deleted (server/issues/store.ts's convention)
    if (this.cached?.kind === 'damaged' && fs.existsSync(this.file)) {
      try { fs.renameSync(this.file, `${this.file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`); } catch { /* written over below */ }
    }
    // a file Windows holds (EPERM, EBUSY, EACCES from the rename) is a moment's wait, not a fault: a coded 503 whose
    // sentence names no path, never the OS message
    try { writeJsonAtomic(this.file, value); } catch (error) { throw osRefusal(error); }
    this.cached = { kind: 'ok', value };
  }
}

/** Whether an error is the operating system's (a file or socket call's errno), whose message carries paths. */
export function isOsError(error: unknown): boolean {
  const e = error as NodeJS.ErrnoException | null;
  return !!e && typeof e === 'object' && typeof e.code === 'string' && /^E[A-Z0-9]{2,}$/.test(e.code) && (typeof e.errno === 'number' || typeof e.syscall === 'string');
}

/** An operating-system error as a route answers it: busy, try again, with no path; anything else is passed on as it is. */
export function osRefusal(error: unknown): unknown {
  return isOsError(error) ? new CollabRouteError(BUSY_TEXT, 'BUSY', 503) : error;
}

/**
 * The side table: shared project ↔ local project, with what the service needs to remember about each. Synchronous: each
 * change is one whole-file write, so two requests never interleave inside one.
 */
export class SideTable {
  private readonly f: ServiceFile<z.infer<typeof sideTableSchema>>;
  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.f = new ServiceFile(dataDir, SIDE_TABLE_FILE, sideTableSchema);
  }

  get file(): string { return this.f.file; }

  /** Every record, newest first by creation; an empty list when nothing is kept or the file is damaged or a newer build's. */
  list(): SharedProjectRecord[] {
    const read = this.f.read();
    return read.kind === 'ok' ? read.value.records.map((r) => ({ ...r, invitations: r.invitations.map((i) => ({ ...i })), devices: [...r.devices] })) : [];
  }

  get(sharedProjectId: string): SharedProjectRecord | undefined {
    return this.list().find((r) => r.sharedProjectId === sharedProjectId);
  }

  byLocal(localProjectId: string): SharedProjectRecord | undefined {
    return this.list().find((r) => r.localProjectId === localProjectId);
  }

  byRequestKey(requestKey: string): SharedProjectRecord | undefined {
    return this.list().find((r) => r.requestKey === requestKey);
  }

  assertWritable(): void { this.f.assertWritable(); }

  /** Whether this side may write now (not a newer build's file or marker, not held open). */
  writable(): boolean { return this.f.writable().ok; }

  /** Adds or replaces one record. */
  put(record: Omit<SharedProjectRecord, 'createdAt' | 'updatedAt' | 'invitations' | 'devices' | 'othersJoined'> & Partial<Pick<SharedProjectRecord, 'invitations' | 'devices' | 'othersJoined'>>): SharedProjectRecord {
    const all = this.list();
    const before = all.find((r) => r.sharedProjectId === record.sharedProjectId);
    const now = this.now();
    const next: SharedProjectRecord = {
      ...record,
      name: record.name ? record.name.slice(0, 120) : null,
      createdAt: before?.createdAt ?? now,
      updatedAt: now,
      othersJoined: record.othersJoined ?? before?.othersJoined ?? false,
      invitations: (record.invitations ?? before?.invitations ?? []).slice(-SIDE_LIMITS.invitations),
      devices: (record.devices ?? before?.devices ?? []).slice(-SIDE_LIMITS.devices),
    };
    const rest = all.filter((r) => r.sharedProjectId !== record.sharedProjectId);
    if (!before && rest.length >= SIDE_LIMITS.projects) throw new CollabRouteError(`At most ${SIDE_LIMITS.projects} shared projects are kept on this PC.`, 'LIMIT', 409);
    this.f.write({ version: SERVICE_FILES_VERSION, records: [...rest, next] });
    return next;
  }

  /** Changes one record in place; false when there is none. Nothing is written when the change changes nothing. */
  update(sharedProjectId: string, change: (r: SharedProjectRecord) => SharedProjectRecord): boolean {
    const all = this.list();
    const at = all.findIndex((r) => r.sharedProjectId === sharedProjectId);
    if (at < 0) return false;
    const before = all[at]!;
    const after = change({ ...before, invitations: before.invitations.map((i) => ({ ...i })), devices: [...before.devices] });
    if (JSON.stringify(after) === JSON.stringify(before)) return true;
    all[at] = { ...after, updatedAt: this.now(), invitations: after.invitations.slice(-SIDE_LIMITS.invitations), devices: after.devices.slice(-SIDE_LIMITS.devices) };
    if (!this.f.writable().ok) return true;
    this.f.write({ version: SERVICE_FILES_VERSION, records: all });
    return true;
  }

  remove(sharedProjectId: string): boolean {
    const all = this.list();
    const rest = all.filter((r) => r.sharedProjectId !== sharedProjectId);
    if (rest.length === all.length) return false;
    this.f.write({ version: SERVICE_FILES_VERSION, records: rest });
    return true;
  }

  /** An invitation made here: kept by id (a retry of the same request does not list it twice). */
  addInvitation(sharedProjectId: string, inv: { invitationId: string; role: CollabInviteRole; route: 'lan' | 'relay'; expiresAt: number; listen?: string[] }): void {
    this.update(sharedProjectId, (r) => r.invitations.some((i) => i.invitationId === inv.invitationId) ? r
      : { ...r, invitations: [...r.invitations, { ...inv, createdAt: this.now(), state: 'open', endedAt: null }] });
  }

  /** An invitation ended (used, expired, cancelled); a used one means someone else joined. */
  endInvitation(sharedProjectId: string, invitationId: string, state: 'used' | 'expired' | 'cancelled'): InvitationRecord | undefined {
    let found: InvitationRecord | undefined;
    this.update(sharedProjectId, (r) => ({
      ...r,
      othersJoined: r.othersJoined || state === 'used',
      invitations: r.invitations.map((i) => {
        if (i.invitationId !== invitationId || i.state !== 'open') return i;
        found = { ...i, state, endedAt: this.now() };
        return found;
      }),
    }));
    return found;
  }

  /** Remembers a device seen connected, and that someone else is in the project when it is another person's. */
  seeDevice(sharedProjectId: string, deviceId: string, otherPerson: boolean): void {
    this.update(sharedProjectId, (r) => ({
      ...r,
      othersJoined: r.othersJoined || otherPerson,
      devices: r.devices.includes(deviceId) ? r.devices : [...r.devices, deviceId],
    }));
  }
}

/** The connection settings as saved, or null when never saved. */
export class ConnectionStore {
  private readonly f: ServiceFile<z.infer<typeof connectionSchema>>;
  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    this.f = new ServiceFile(dataDir, CONNECTION_FILE, connectionSchema);
  }

  get file(): string { return this.f.file; }

  read(): CollabConnectionSettings | null {
    const read = this.f.read();
    if (read.kind !== 'ok') return null;
    const { lan, nearby, relayOnly, relays, rendezvous, routerMapping } = read.value;
    return { lan: { ...lan, addresses: [...lan.addresses] }, nearby, relayOnly, relays: [...relays], rendezvous, ...(routerMapping === false ? { routerMapping: false } : {}) };
  }

  assertWritable(): void { this.f.assertWritable(); }

  save(settings: CollabConnectionSettings): void {
    this.f.write({ version: SERVICE_FILES_VERSION, ...settings, lan: { ...settings.lan, addresses: [...settings.lan.addresses] }, relays: [...settings.relays], updatedAt: this.now() });
  }
}

/** The settings a device has before anything is saved: nothing on, nothing to reach. */
export const NO_CONNECTION: CollabConnectionSettings = { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null };

export const isInviteRole = (role: Role): role is CollabInviteRole => (COLLAB_INVITE_ROLES as readonly string[]).includes(role);

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { coded } from '../lib/http.js';
import { ownerLabel } from '../lib/owner.js';
import { writeDurable } from '../orchestration/store.js';
import type { Store } from '../store.js';
import type { EventRecord } from '../../shared/types.js';
import type { PairingState, RemoteEventView, RemoteStatus } from '../../shared/remote.js';

/**
 * The remote door's state (the owner, 2026-10-22; docs/REMOTE-COMPANION.md), in its own file <data>/remote.json: the switch
 * (off until the owner turns it on, kept across restarts), the Tailscale address and login the first approved pairing pins,
 * the paired devices and the pairing requests waiting for the owner on the PC. Only SHA-256 hashes of device tokens and claim
 * secrets are kept: the raw values exist once, in the response that hands them to the device, and are never written or
 * logged. A file it cannot read is set aside and the door starts off with nothing paired; one from a newer build is
 * left untouched and the door stays off.
 */
export const DEVICE_COOKIE = '__Host-aos-device';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PAIRING_MS = 10 * MINUTE;
/** An approval near the end of the ten minutes still leaves the device time to collect it. */
const CLAIM_GRACE_MS = 2 * MINUTE;
const DEVICE_MS = 90 * DAY;
const LIMITS = { pending: 3, requests: 5, devices: 10, keptDevices: 30, pairings: 30, recent: 20 } as const;
const TS_NET = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.ts\.net$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const HEX64 = /^[a-f0-9]{64}$/;

interface DeviceRecord { id: string; name: string; login: string; from?: string; tokenHash: string; createdAt: string; renewedAt: string; lastSeenAt?: string; revokedAt?: string }
interface PairingRecord { id: string; code: string; claimHash: string; name: string; login: string; host: string; from?: string; createdAt: string; expiresAt: string; state: PairingState; decidedAt?: string; deviceId?: string }
interface RemoteFile { version: 1; enabled: boolean; pinned?: { host: string; login: string; at: string }; devices: DeviceRecord[]; pairings: PairingRecord[] }
export type RemoteDevice = Readonly<DeviceRecord>;
type Actor = { kind: 'user' | 'system'; name: string };

/** What the door's checks decided for one request (the same for pages, API calls and terminal sockets). */
export type Admission =
  | { ok: false; status: 401 | 403 | 503; error: string; code: string }
  | { ok: true; host: string; origin: string; login: string; from?: string; device?: RemoteDevice };

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const sameHash = (a: string, b: string) => HEX64.test(a) && HEX64.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const empty = (): RemoteFile => ({ version: 1, enabled: false, devices: [], pairings: [] });
/** No control characters (a device name, a login). */
export const plainText = (s: string) => ![...s].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
export const LOCAL_ACTOR: Actor = { kind: 'user', name: 'user' };
/** A paired device's actions are the owner's own, made from that device. */
export const deviceActor = (device: { name: string }): Actor => ({ kind: 'user', name: `${ownerLabel()} via ${device.name}` });

/** A Host header as the door compares it: lower case, without a trailing dot on the name or the default HTTPS port. */
export function doorHost(raw: string | undefined): string {
  const m = /^([a-z0-9.-]+?)\.?(?::(\d{1,5}))?$/.exec((raw ?? '').trim().toLowerCase());
  if (!m) return '';
  return m[2] && m[2] !== '443' ? `${m[1]}:${m[2]}` : m[1]!;
}

/** The device token in a Cookie header (only this app's own cookie; anything malformed counts as none). */
export function deviceToken(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === DEVICE_COOKIE) {
      const value = part.slice(i + 1).trim();
      return TOKEN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

/** The device cookie: HttpOnly, Secure, SameSite=Strict, the whole site, 90 days (renewed at most daily while in use). */
export function deviceCookie(token: string): string {
  return `${DEVICE_COOKIE}=${token}; Max-Age=${DEVICE_MS / 1000}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

function readable(v: unknown): v is RemoteFile {
  const f = v as RemoteFile | undefined;
  const text = (s: unknown) => typeof s === 'string' && s.length > 0 && s.length < 400;
  return !!f && f.version === 1 && typeof f.enabled === 'boolean' && Array.isArray(f.devices) && Array.isArray(f.pairings)
    && (f.pinned === undefined || (text(f.pinned.host) && text(f.pinned.login)))
    && f.devices.every((d) => text(d?.id) && text(d.name) && text(d.login) && HEX64.test(d.tokenHash) && text(d.createdAt) && text(d.renewedAt))
    && f.pairings.every((p) => text(p?.id) && text(p.code) && HEX64.test(p.claimHash) && text(p.login) && text(p.host) && text(p.expiresAt) && ['pending', 'approved', 'denied', 'claimed', 'expired'].includes(p.state));
}

export class RemoteAccess {
  readonly file: string;
  private state: RemoteFile;
  /** Set when remote.json was written by a newer build: it is left untouched and the door stays off. */
  readonly unavailable?: string;
  /** The listener start.ts keeps on 127.0.0.1 for the door (not listening in tests and while the switch is off). */
  listener: { port: number; listening: boolean; error?: string };
  /** start.ts opens and closes the listener as the switch changes, and closes a revoked device's live sockets. */
  hooks: { switched?: (on: boolean) => void; revoked?: (deviceId: string) => void } = {};
  private requests: number[] = [];
  private recent?: RemoteEventView[];
  private seenSaved = new Map<string, number>();

  constructor(private readonly deps: { dataDir: string; store: Store; port: number }) {
    this.file = path.join(deps.dataDir, 'remote.json');
    this.listener = { port: deps.port, listening: false };
    let aside: string | undefined;
    this.state = empty();
    if (fs.existsSync(this.file)) {
      let raw: unknown;
      try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { raw = undefined; }
      const version = (raw as { version?: unknown } | undefined)?.version;
      if (typeof version === 'number' && version > 1) this.unavailable = 'Remote access settings were saved by a newer Lattice Aspect. Remote access stays off in this version, and they are left as they are.';
      else if (readable(raw)) this.state = raw;
      else {
        aside = `${this.file}.unreadable-${Date.now()}`;
        try { fs.renameSync(this.file, aside); } catch { aside = undefined; }
      }
    }
    if (aside) this.event('remote.reset', 'door', `remote.json could not be read and was set aside as ${path.basename(aside)}. Remote access is off and no device is paired.`, { kind: 'system', name: 'remote door' });
  }

  get enabled(): boolean { return !this.unavailable && this.state.enabled; }

  /** Whether a paired device may still act right now (the door on, the device not revoked or expired): voice checks it
   * on every action and every second of a call the device started (2026-10-29). */
  deviceActive(id: string): boolean {
    const now = Date.now();
    return this.enabled && this.state.devices.some((d) => d.id === id && !d.revokedAt && now - Date.parse(d.renewedAt) <= DEVICE_MS);
  }

  // ---------------------------------------------------------------- the door's checks
  /**
   * The checks every request through the door passes, in order: the switch, the Host (the pinned Tailscale name; before
   * the first pairing any *.ts.net name), HTTPS as Serve reports it, the Tailscale login Serve adds (once pinned, only
   * that login), then the device cookie. Serve overwrites those headers, so a tailnet device cannot forge them; the Host
   * is the device's own and stops DNS rebinding, not a person (docs/REMOTE-COMPANION.md, the measured table).
   */
  admit(h: { host?: string; proto?: string; login?: string; cookie?: string; from?: string }): Admission {
    if (!this.enabled) return { ok: false, status: 503, error: 'Remote access is off on the PC.', code: 'REMOTE_OFF' };
    const host = doorHost(h.host), pinned = this.state.pinned;
    if (!host || (pinned ? host !== pinned.host : !TS_NET.test(host.split(':')[0]!))) return { ok: false, status: 403, error: 'Host not allowed', code: 'FORBIDDEN' };
    if (h.proto !== 'https') return { ok: false, status: 403, error: 'Remote access only answers Tailscale Serve over HTTPS.', code: 'FORBIDDEN' };
    const login = (h.login ?? '').trim();
    if (!login || login.length > 320 || !plainText(login)) return { ok: false, status: 403, error: 'No Tailscale identity. Remote access only lets in devices signed in to your tailnet as you, through Tailscale Serve.', code: 'FORBIDDEN' };
    if (pinned && !sameLogin(login, pinned.login)) return { ok: false, status: 403, error: 'This Tailscale login is not the one remote access is pinned to.', code: 'FORBIDDEN' };
    const from = h.from && /^[0-9a-f.:]{2,45}$/i.test(h.from) ? h.from : undefined;
    const token = deviceToken(h.cookie), now = Date.now(), hash = token ? sha(token) : '';
    const device = token ? this.state.devices.find((d) => !d.revokedAt && sameHash(hash, d.tokenHash) && sameLogin(d.login, login) && now - Date.parse(d.renewedAt) <= DEVICE_MS) : undefined;
    return { ok: true, host, origin: `https://${host}`, login, ...(from ? { from } : {}), ...(device ? { device } : {}) };
  }

  /** Last seen, kept in memory and saved at most once a minute per device. */
  seen(device: RemoteDevice): void {
    const d = this.state.devices.find((x) => x.id === device.id), now = Date.now();
    if (!d) return;
    d.lastSeenAt = iso(now);
    if (now - (this.seenSaved.get(d.id) ?? 0) < MINUTE) return;
    this.seenSaved.set(d.id, now);
    try { this.save(); } catch { /* last seen is a convenience; nothing depends on it */ }
  }

  /** A device in use gets its cookie again at most once a day (the same token, a fresh 90 days). */
  renewIfDue(device: RemoteDevice): boolean {
    if (Date.now() - Date.parse(device.renewedAt) < DAY) return false;
    try { this.commit(() => { const d = this.state.devices.find((x) => x.id === device.id); if (d) d.renewedAt = iso(); }); } catch { return false; }
    return true;
  }

  /** A change a paired device made through the door (a successful request other than GET): the owner’s own action. */
  recordAction(device: RemoteDevice, method: string, pathname: string, status: number): void {
    const where = pathname.slice(0, 300);
    this.event('remote.action', device.id, `${method} ${where} (${status})`, deviceActor(device), { method, path: where, status, deviceId: device.id });
  }

  // ---------------------------------------------------------------- pairing
  /** The door, before a device is paired: a request the owner approves on the PC. The claim secret is returned once. */
  requestPairing(input: { name: string; login: string; host: string; from?: string }): { pairingId: string; code: string; claimSecret: string; expiresAt: string } {
    this.writable();
    const now = Date.now();
    this.requests = this.requests.filter((t) => now - t < PAIRING_MS);
    if (this.requests.length >= LIMITS.requests) throw coded('Too many pairing requests. Wait a few minutes and try again.', 'RATE_LIMITED');
    this.requests.push(now);
    if (this.state.pairings.filter((p) => this.stateOf(p, now) === 'pending').length >= LIMITS.pending) throw coded('Three pairing requests are already waiting on the PC. Approve or deny them there, or wait ten minutes.', 'RATE_LIMITED');
    const claimSecret = randomBytes(32).toString('base64url');
    const pairing: PairingRecord = { id: `rp${randomBytes(8).toString('hex')}`, code: this.newCode(now), claimHash: sha(claimSecret), name: input.name, login: input.login, host: input.host, ...(input.from ? { from: input.from } : {}), createdAt: iso(now), expiresAt: iso(now + PAIRING_MS), state: 'pending' };
    this.commit(() => this.state.pairings.push(pairing));
    this.event('remote.pairing.requested', pairing.id, `Pairing requested for "${pairing.name}" by ${pairing.login}${pairing.from ? ` from ${pairing.from}` : ''}. It waits for approval on the PC.`, { kind: 'user', name: `${pairing.login} via the remote door` });
    return { pairingId: pairing.id, code: pairing.code, claimSecret, expiresAt: pairing.expiresAt };
  }

  /**
   * The device asking whether it was approved, with the secret only it holds. Approved: the device record is made now,
   * with a token only this answer carries, and the pairing is spent. Any mismatch reads as not found.
   */
  claim(id: string, secret: string, who: { login: string; host: string }): { state: Exclude<PairingState, 'claimed'>; token?: string; device?: RemoteDevice } {
    const p = this.state.pairings.find((x) => x.id === id);
    if (!p || !TOKEN.test(secret) || !sameHash(sha(secret), p.claimHash) || !sameLogin(p.login, who.login) || p.host !== who.host) throw coded('Pairing not found.', 'NOT_FOUND');
    const state = this.stateOf(p);
    if (state === 'claimed') throw coded('This pairing was already used.', 'GONE');
    if (state !== 'approved') return { state };
    const pinned = this.state.pinned;
    if (!pinned || pinned.host !== p.host || !sameLogin(pinned.login, p.login)) throw coded('Pairing not found.', 'NOT_FOUND');
    const token = randomBytes(32).toString('base64url'), at = iso();
    const device: DeviceRecord = { id: `rd${randomBytes(8).toString('hex')}`, name: p.name, login: p.login, ...(p.from ? { from: p.from } : {}), tokenHash: sha(token), createdAt: at, renewedAt: at, lastSeenAt: at };
    this.commit(() => {
      this.state.devices.push(device);
      p.state = 'claimed';
      p.deviceId = device.id;
    });
    this.event('remote.device.paired', device.id, `"${device.name}" is paired (${device.login}${device.from ? `, ${device.from}` : ''}).`, deviceActor(device));
    return { state: 'approved', token, device };
  }

  /** Only on the PC. The first approval pins the Tailscale address and login; after that only they are admitted. */
  approve(id: string, actor: Actor = LOCAL_ACTOR): void {
    this.writable();
    if (!this.enabled) throw coded('Remote access is off. Turn it on before approving a device.', 'CONFLICT');
    const p = this.pairing(id);
    if (this.stateOf(p) !== 'pending') throw coded('This pairing request is no longer waiting.', 'CONFLICT');
    const pinned = this.state.pinned;
    if (pinned && (pinned.host !== p.host || !sameLogin(pinned.login, p.login))) throw coded(`This request came from ${p.login} at ${p.host}, but remote access is pinned to ${pinned.login} at ${pinned.host}.`, 'CONFLICT');
    if (this.state.devices.filter((d) => !d.revokedAt).length >= LIMITS.devices) throw coded(`${LIMITS.devices} devices are paired already. Revoke one first.`, 'CONFLICT');
    const now = Date.now();
    this.commit(() => {
      const pin = this.state.pinned ?? (this.state.pinned = { host: p.host, login: p.login, at: iso(now) });
      p.state = 'approved';
      p.decidedAt = iso(now);
      p.expiresAt = iso(Math.max(Date.parse(p.expiresAt), now + CLAIM_GRACE_MS));
      // requests the pin no longer admits are denied with it
      for (const q of this.state.pairings) if (q !== p && this.stateOf(q, now) === 'pending' && (q.host !== pin.host || !sameLogin(q.login, pin.login))) Object.assign(q, { state: 'denied', decidedAt: iso(now) });
    });
    this.event('remote.pairing.approved', p.id, `Approved "${p.name}" (${p.code}, ${p.login})${pinned ? '' : `; remote access is now pinned to ${p.host} as ${p.login}`}.`, actor);
  }

  /** Only on the PC: a request waiting, or approved and not yet collected, is refused. */
  deny(id: string, actor: Actor = LOCAL_ACTOR): void {
    this.writable();
    const p = this.pairing(id), state = this.stateOf(p);
    if (state !== 'pending' && state !== 'approved') throw coded('This pairing request is no longer waiting.', 'CONFLICT');
    this.commit(() => Object.assign(p, { state: 'denied', decidedAt: iso() }));
    this.event('remote.pairing.denied', p.id, `Denied "${p.name}" (${p.code}, ${p.login}).`, actor);
  }

  // ---------------------------------------------------------------- devices and the switch
  revoke(id: string, actor: Actor): void {
    this.writable();
    const d = this.device(id);
    if (d.revokedAt) return;
    this.commit(() => { d.revokedAt = iso(); });
    this.event('remote.device.revoked', d.id, `"${d.name}" was revoked. It must be paired again on the PC to come back.`, actor);
    this.hooks.revoked?.(d.id);
  }

  rename(id: string, name: string, actor: Actor): void {
    this.writable();
    const d = this.device(id);
    if (d.name === name) return;
    const before = d.name;
    this.commit(() => { d.name = name; });
    this.event('remote.device.renamed', d.id, `"${before}" renamed to "${name}".`, actor);
  }

  /** Only on the PC: every device unpaired and the pinned address forgotten (for a renamed PC or tailnet). */
  reset(actor: Actor = LOCAL_ACTOR): void {
    this.writable();
    const active = this.state.devices.filter((d) => !d.revokedAt), at = iso();
    this.commit(() => {
      for (const d of active) d.revokedAt = at;
      for (const p of this.state.pairings) if (p.state === 'pending' || p.state === 'approved') Object.assign(p, { state: 'denied', decidedAt: at });
      delete this.state.pinned;
    });
    this.event('remote.reset', 'door', `Every device was unpaired (${active.length}) and the pinned address forgotten. The next approved pairing pins it again.`, actor);
    for (const d of active) this.hooks.revoked?.(d.id);
  }

  /**
   * The switch. On is accepted only on the PC (the routes check); off from either side. Turning off withdraws the
   * requests still waiting. Turning it on while it is on retries a listener that could not start.
   */
  setEnabled(on: boolean, actor: Actor): void {
    this.writable();
    if (on === this.state.enabled) {
      if (on) this.hooks.switched?.(true);
      return;
    }
    const at = iso();
    this.commit(() => {
      this.state.enabled = on;
      if (!on) for (const p of this.state.pairings) if (p.state === 'pending' || p.state === 'approved') Object.assign(p, { state: 'expired', decidedAt: at });
    });
    this.event('remote.switched', 'door', on ? 'Remote access turned on.' : 'Remote access turned off. Pairing requests still waiting were withdrawn.', actor);
    this.hooks.switched?.(on);
  }

  /** A listener problem worth keeping (a port clash), recorded once per attempt. */
  noteListener(error: string): void {
    this.event('remote.listener.failed', 'door', `The remote door could not listen on 127.0.0.1:${this.listener.port}: ${error}`, { kind: 'system', name: 'remote door' });
  }

  status(via: { door: boolean; deviceId?: string } = { door: false }): RemoteStatus {
    const now = Date.now();
    return {
      enabled: this.enabled,
      ...(this.unavailable ? { unavailable: this.unavailable } : {}),
      door: { ...this.listener },
      pinned: this.state.pinned ? { ...this.state.pinned } : null,
      devices: this.state.devices.map((d) => ({ id: d.id, name: d.name, login: d.login, ...(d.from ? { from: d.from } : {}), createdAt: d.createdAt, ...(d.lastSeenAt ? { lastSeenAt: d.lastSeenAt } : {}), ...(d.revokedAt ? { revokedAt: d.revokedAt } : {}), current: d.id === via.deviceId })).reverse(),
      pairings: this.state.pairings.filter((p) => now - Date.parse(p.createdAt) < DAY).map((p) => ({ id: p.id, code: p.code, name: p.name, login: p.login, host: p.host, ...(p.from ? { from: p.from } : {}), createdAt: p.createdAt, expiresAt: p.expiresAt, state: this.stateOf(p, now) })).reverse(),
      events: [...this.recentEvents()],
      viaDoor: via.door,
    };
  }

  // ---------------------------------------------------------------- internals
  private stateOf(p: PairingRecord, now = Date.now()): PairingState {
    return (p.state === 'pending' || p.state === 'approved') && Date.parse(p.expiresAt) <= now ? 'expired' : p.state;
  }
  private pairing(id: string): PairingRecord {
    const p = this.state.pairings.find((x) => x.id === id);
    if (!p) throw coded('Pairing request not found.', 'NOT_FOUND');
    return p;
  }
  private device(id: string): DeviceRecord {
    const d = this.state.devices.find((x) => x.id === id);
    if (!d) throw coded('Device not found.', 'NOT_FOUND');
    return d;
  }
  private newCode(now: number): string {
    for (;;) {
      let raw = '';
      for (let i = 0; i < 6; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      const code = `${raw.slice(0, 3)}-${raw.slice(3)}`;
      if (!this.state.pairings.some((p) => p.code === code && this.stateOf(p, now) === 'pending')) return code;
    }
  }
  private writable(): void {
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
  }
  private save(): void {
    this.writable();
    writeDurable(this.file, JSON.stringify(this.state, null, 1));
  }
  private commit<T>(work: () => T): T {
    const before = structuredClone(this.state);
    try {
      const out = work();
      this.trim();
      this.save();
      return out;
    } catch (error) {
      this.state = before;
      throw error;
    }
  }
  private trim(): void {
    const now = Date.now();
    this.state.pairings = this.state.pairings.filter((p) => now - Date.parse(p.createdAt) < DAY).slice(-LIMITS.pairings);
    const revoked = this.state.devices.filter((d) => d.revokedAt);
    if (this.state.devices.length > LIMITS.keptDevices) {
      const drop = new Set(revoked.slice(0, this.state.devices.length - LIMITS.keptDevices));
      this.state.devices = this.state.devices.filter((d) => !drop.has(d));
    }
  }
  private recentEvents(): RemoteEventView[] {
    this.recent ??= this.deps.store.readEvents({ entityType: 'remote', limit: LIMITS.recent }).reverse().map(eventView);
    return this.recent;
  }
  private event(type: string, entityId: string, summary: string, actor: Actor, payload?: Record<string, unknown>): void {
    const list = this.recentEvents();
    const ev = this.deps.store.appendEvent({ type, entityType: 'remote', entityId, actor, summary, ...(payload ? { payload } : {}) });
    list.unshift(eventView(ev));
    list.splice(LIMITS.recent);
  }
}

function eventView(ev: EventRecord): RemoteEventView {
  return { at: ev.at, type: ev.type, actor: ev.actor.name, summary: ev.summary };
}

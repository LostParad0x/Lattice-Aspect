import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod/v3';
import { WATCHER_WEBHOOK_PATH, type OutsideWatchInput, type OutsideWatchMarker, type OutsideWatchSource, type OutsideWatchStatus, type WatcherMcpChoice } from '../../shared/watchers.js';
import { coded } from '../lib/http.js';
import { SecretStore } from '../lib/secret-store.js';
import type { SecretProtector } from '../lib/dpapi.js';
import { writeJsonAtomic } from '../store.js';
import { runWatcherMcp, WatcherMcpFailure, watcherMcpUrl } from './watcher-mcp.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const RETRY_DELAYS = [5000, 15_000, 30_000] as const;
const STABLE_STREAM_MS = MINUTE, SHORT_STREAM_LIMIT = 3;
const BODY_LIMIT = 1024, READ_LIMIT = 4, SETUP_SESSIONS = 4;
const INTAKE_PER_MINUTE = 6, INTAKE_PER_HOUR = 60;
const SECRET = /^[a-f0-9]{64}$/;
const webhook = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  kind: z.enum(['ci', 'deploy']),
  outcome: z.enum(['succeeded', 'failed']),
}).strict();
const hash = (secret: string) => createHash('sha256').update(secret).digest();
const label = { ci: 'CI', deploy: 'Deploy' };
const connectionChoice = (id: string, endpoint: URL) => id + ':' + hash(endpoint.href).toString('hex');
const resourceId = /^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:[^\s?#\p{C}]{1,990}$/u;

const validResource = (resource: string) => resourceId.test(resource) && !resource.includes('@') && !/^(?:file|data|javascript):|%40/i.test(resource);
const badSavedResource = 'The saved MCP resource URI is invalid. Turn this source off and select a valid resource.';
const storageFailure = 'Outside Watcher settings could not be saved. Intake is suspended.';
const loadFailure = 'Outside Watcher settings could not be read. Existing files were preserved. A source may resume once the settings can be read.';

const persisted = z.object({
  owner: z.string().min(1).max(100),
  armedAt: z.string().datetime(),
  lastEventAt: z.string().datetime().optional(),
  roles: z.array(z.string().min(1).max(60)).min(1).max(12),
  keyId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  mcp: z.object({ selection: z.string().min(1).max(180), resource: z.string().max(1024), failures: z.number().int().min(0).max(4), shortStreams: z.number().int().min(1).max(SHORT_STREAM_LIMIT - 1).optional(), lastFailure: z.string().max(120).optional(), retryAt: z.number().finite().optional() }).strict().optional(),
  blocked: z.string().max(200).optional(),
}).strict();
type Stored = z.infer<typeof persisted>;
type ConfigureSource = Extract<OutsideWatchInput, { action: 'arm' | 'edit' }>;
const settingsFile = z.object({ version: z.literal(1), sources: z.record(z.string().regex(/^[a-f0-9]{32}:(?:webhook|mcp)$/), persisted) }).strict();

interface Binding {
  id: string;
  scope: string;
  held: boolean;
  roles: string[];
  window: number;
}
interface Activation {
  id: string;
  scope: string;
  key?: Buffer;
  controller?: AbortController;
  ready: boolean;
  items: Set<string>;
  count: number;
  pending?: NodeJS.Timeout;
  stabilityTimer?: NodeJS.Timeout;
  detail?: string;
}
interface Connection { id: string; name: string; url: string; unavailable?: string }
export interface OutsideWatcherDeps {
  dataDir: string;
  protector?: SecretProtector;
  paused?(): boolean;
  connections(teamId: string): Connection[];
  runMcp?: typeof runWatcherMcp;
}
interface Owner {
  binding(teamId: string): Binding | undefined;
  canReconcile?(): boolean;
  revoke?(activation: string): void;
  deliver(teamId: string, marker: OutsideWatchMarker, roles: string[], events: string): string | undefined;
  now(): number;
}

class RefusedBody extends Error {
  constructor(readonly status: number) { super(); }
}

async function smallJson(request: Request): Promise<unknown> {
  const length = request.headers.get('content-length');
  if (length && (!/^[0-9]+$/.test(length) || Number(length) > BODY_LIMIT)) throw new RefusedBody(413);
  const reader = request.body?.getReader();
  if (!reader) throw new RefusedBody(400);
  const bytes = new Uint8Array(BODY_LIMIT);
  let total = 0, timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new RefusedBody(408)), 3000); timer.unref?.(); });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) break;
      if (total + chunk.value.length > BODY_LIMIT) throw new RefusedBody(413);
      bytes.set(chunk.value, total);
      total += chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)));
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
}

export class OutsideWatcher {
  private active = new Map<string, Activation>();
  private readonly lastNotice = new Map<string, number>();
  private readonly edits = new Map<string, object>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly intake = new Map<string, Array<{ at: number; id?: string }>>();
  private readonly failedAuth: number[] = [];
  private readonly file: string;
  private sources: Record<string, Stored> = {};
  private problem?: string;
  private reads = 0;
  private sessions = 0;
  private openingKeys = 0;
  private stopped = false;

  constructor(private readonly deps: OutsideWatcherDeps, private readonly owner: Owner) {
    this.file = path.join(deps.dataDir, 'watchers', 'outside.json');
    try {
      this.sources = settingsFile.parse(JSON.parse(fs.readFileSync(this.file, 'utf8'))).sources;
      for (const [slot, s] of Object.entries(this.sources)) {
        if (fs.statSync(this.offFile(slot), { throwIfNoEntry: false })) { delete this.sources[slot]; continue; }
        if (slot.endsWith(':webhook') ? !s.keyId || !!s.mcp : !s.mcp || !!s.keyId) throw Error('Source settings do not match their slot');
        if (s.mcp && !validResource(s.mcp.resource)) s.blocked = badSavedResource;
      }
    } catch (error) {
      this.sources = {};
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.problem = loadFailure;
    }
  }

  start() {
    this.stopped = false;
    if (!this.problem && this.owner.canReconcile?.() !== false) {
      // Remove only this service's unreferenced versioned key files, including an interrupted rotation.
      const live = new Set(Object.entries(this.sources).flatMap(([slot, s]) => s.keyId ? [this.keyName(slot.slice(0, 32), s.keyId)] : []));
      try {
        for (const name of fs.readdirSync(path.dirname(this.file))) {
          if (/^[a-f0-9]{32}-(?:[a-f0-9]{32}-webhook|[a-f0-9]{24})[.]json$/.test(name) && !live.has(name)) fs.rmSync(path.join(path.dirname(this.file), name), { force: true });
        }
      } catch { /* A missing directory is normal before the first arm. */ }
    }
    this.reconcile();
  }

  private slot(teamId: string, source: OutsideWatchSource) { return teamId + ':' + source; }
  private binding(teamId: string) { return this.owner.binding(teamId); }
  private held(binding: Binding) { return binding.held || this.stopped || !!this.deps.paused?.(); }

  private offFile(slot: string) { return path.join(path.dirname(this.file), slot.replace(':', '-') + '-off.json'); }

  private save(slot: string, next?: Stored) {
    if (this.problem && next) throw coded(this.problem, 'UNAVAILABLE');
    const sources = { ...this.sources };
    if (next) sources[slot] = next; else delete sources[slot];
    writeJsonAtomic(this.file, { version: 1, sources });
    // Only an explicit new arm may clear a durable stop left by a failed settings write.
    if (next && !this.sources[slot]) fs.rmSync(this.offFile(slot), { force: true });
    this.sources = sources;
  }

  private keyName(teamId: string, keyId: string) { return teamId + '-' + keyId + '-webhook.json'; }
  private secret(teamId: string, keyId: string) {
    return new SecretStore(this.deps.dataDir, { file: 'watchers/' + this.keyName(teamId, keyId), entropy: 'agentic-os-watcher-' + teamId,
      protector: this.deps.protector, label: 'The Watcher webhook secret' });
  }

  private deleteSecret(teamId: string, keyId?: string) {
    if (keyId) fs.rmSync(path.join(path.dirname(this.file), this.keyName(teamId, keyId)), { force: true });
  }

  private available(teamId: string) {
    return this.deps.connections(teamId).flatMap(({ id, name, url, unavailable }) => {
      const endpoint = watcherMcpUrl(url);
      return endpoint ? [{ id: connectionChoice(id, endpoint), name, origin: endpoint.origin, endpoint, unavailable }] : [];
    });
  }

  choices(teamId: string): WatcherMcpChoice[] {
    if (!this.binding(teamId)) return [];
    return this.available(teamId).map(({ endpoint: _endpoint, ...choice }) => choice);
  }

  /** Saved configuration identity for local review. No key, resource contents or subscription credentials are returned. */
  reviewIdentity(teamId: string): string {
    const settings = (['webhook', 'mcp'] as const).map(source => {
      const stored = this.sources[this.slot(teamId, source)];
      return stored && { ...stored, lastEventAt: undefined };
    });
    return createHash('sha256').update(JSON.stringify([settings, this.problem, this.binding(teamId), this.choices(teamId).sort((a, b) => a.id.localeCompare(b.id))])).digest('hex');
  }

  previewChange(teamId: string, input: ConfigureSource) {
    if (this.problem) throw coded(this.problem, 'UNAVAILABLE');
    const binding = this.binding(teamId), prior = this.sources[this.slot(teamId, input.source)];
    if (!binding) throw coded('Choose a Watcher first.', 'CONFLICT');
    if (input.action === 'arm' && prior) throw coded('This source is already armed.', 'CONFLICT');
    if (input.action === 'edit' && prior?.owner !== binding.id) throw coded('Arm this source before changing its settings.', 'CONFLICT');
    const roles = [...new Set(input.roles.map(r => r.trim().toLowerCase()))];
    if (!roles.length || roles.some(r => !binding.roles.some(role => role.toLowerCase() === r))) throw coded('Choose at least one eligible current teammate role. Orchestrators cannot receive outside wakes.', 'BAD_REQUEST');
    if (input.source === 'webhook') return { roles };
    const resource = input.resource ?? prior?.mcp?.resource, connection = input.connection ?? prior?.mcp?.selection;
    if (input.confirmed !== true || !resource || !validResource(resource)) throw coded('Confirm the connection and enter a resource URI without credentials, a query or a fragment.', 'BAD_REQUEST');
    const chosen = this.available(teamId).find(c => c.id === connection);
    if (!chosen || chosen.unavailable) throw coded(chosen?.unavailable ?? 'Choose an eligible HTTPS MCP connection. Reopen the settings to refresh the list.', 'BAD_REQUEST');
    return { roles, mcp: { selection: chosen.id, resource, name: chosen.name, origin: chosen.origin } };
  }

  async change(teamId: string, input: OutsideWatchInput, assertCurrent?: () => void): Promise<string | undefined> {
    const slot = this.slot(teamId, input.source), prior = this.sources[slot];
    if (input.action === 'stop') { this.remove(slot); return; }
    if (this.problem) throw coded(this.problem, 'UNAVAILABLE');
    if (this.stopped || this.edits.has(slot)) throw coded('This source is stopping or still saving a change.', 'CONFLICT');
    const binding = this.binding(teamId);
    if (!binding) throw coded('Choose a Watcher first.', 'CONFLICT');
    if (input.action === 'retry') {
      if (!prior?.mcp || !prior.blocked) throw coded('This subscription does not need a retry.', 'CONFLICT');
      if (!validResource(prior.mcp.resource)) throw coded(badSavedResource, 'CONFLICT');
      if (!this.available(teamId).some(c => c.id === prior.mcp!.selection && !c.unavailable)) throw coded('Turn this subscription off and select a current credential-free connection.', 'CONFLICT');
      this.save(slot, { ...prior, blocked: undefined, mcp: { ...prior.mcp, failures: 0, shortStreams: undefined, lastFailure: undefined, retryAt: undefined } });
      this.reconcileTeam(teamId); return;
    }
    if (input.action === 'rotate' && (!prior?.keyId || prior.owner !== binding.id)) throw coded('Arm the webhook before replacing its secret.', 'CONFLICT');
    const planned = input.action === 'rotate' ? undefined : this.previewChange(teamId, input);
    const roles = planned?.roles ?? prior!.roles;
    if (input.source === 'mcp') {
      const { selection, resource } = planned!.mcp!;
      this.save(slot, { owner: binding.id, roles, armedAt: new Date(this.owner.now()).toISOString(), mcp: { selection, resource, failures: 0 } });
      if (input.action === 'edit') this.disconnect(slot);
      this.reconcileTeam(teamId); return;
    }
    if (input.action === 'edit') {
      this.save(slot, { ...prior!, roles });
      this.disconnect(slot);
      this.reconcileTeam(teamId); return;
    }
    const edit = {}, keyId = randomBytes(16).toString('hex'), secret = randomBytes(32).toString('hex');
    const store = this.secret(teamId, keyId);
    this.edits.set(slot, edit);
    let kept = false;
    try {
      await store.save(secret);
      if (this.stopped || this.edits.get(slot) !== edit || this.binding(teamId)?.id !== binding.id || this.sources[slot]?.keyId !== prior?.keyId) throw coded('The Watcher changed while the secret was saved.', 'CONFLICT');
      assertCurrent?.();
      this.save(slot, { owner: binding.id, roles, armedAt: prior?.armedAt ?? new Date(this.owner.now()).toISOString(), lastEventAt: this.sources[slot]?.lastEventAt, keyId });
      kept = true;
      this.disconnect(slot);
      this.deleteSecret(teamId, prior?.keyId);
      const current = this.binding(teamId);
      if (current && !this.held(current)) this.active.set(slot, this.activation(current.scope, { key: hash(secret), ready: true }));
      return secret;
    } finally {
      if (this.edits.get(slot) === edit) this.edits.delete(slot);
      if (!kept) this.deleteSecret(teamId, keyId);
    }
  }

  private activation(scope: string, options: Partial<Activation> = {}): Activation {
    return { id: randomUUID(), scope, ready: false, items: new Set(), count: 0, ...options };
  }

  private disconnect(slot: string) {
    const active = this.active.get(slot);
    this.active.delete(slot);
    if (active) {
      clearTimeout(active.pending);
      clearTimeout(active.stabilityTimer);
      active.controller?.abort();
      active.key?.fill(0);
      if (!this.stopped) this.owner.revoke?.(active.id);
    }
    clearTimeout(this.retries.get(slot));
    this.retries.delete(slot);
  }

  private suspendForStorageFailure(detail: string) {
    this.problem = detail;
    for (const slot of new Set([...this.active.keys(), ...this.retries.keys()])) this.disconnect(slot);
  }

  private remove(slot: string) {
    this.edits.delete(slot);
    this.disconnect(slot);
    const prior = this.sources[slot];
    if (!prior) {
      if (this.problem === loadFailure) throw coded('Turn off could not be saved because the outside Watcher settings could not be read. The source may resume once the settings can be read.', 'UNAVAILABLE');
      return;
    }
    try {
      try { this.save(slot); }
      catch {
        this.suspendForStorageFailure(storageFailure);
        // The settings file may be locked. A separate revocation still prevents startup from arming this source.
        try { writeJsonAtomic(this.offFile(slot), { off: true }); }
        catch { throw coded('The source stopped, but its setting could not be removed from disk. Try Turn off again before restarting.', 'UNAVAILABLE'); }
        delete this.sources[slot];
      }
    } finally {
      this.deleteSecret(slot.slice(0, 32), prior.keyId);
    }
  }

  private valid(teamId: string, source: OutsideWatchSource, active: Activation) {
    const slot = this.slot(teamId, source), s = this.sources[slot], binding = this.binding(teamId);
    if (this.active.get(slot) !== active) return false;
    if (this.problem || !s || !binding || s.owner !== binding.id || active.scope !== binding.scope || this.held(binding)) {
      this.disconnect(slot); return false;
    }
    return true;
  }

  allows(teamId: string, marker: OutsideWatchMarker, role?: string): boolean {
    const slot = this.slot(teamId, marker.source), active = this.active.get(slot), s = this.sources[slot];
    return !!s && !!active?.ready && active.id === marker.activation && this.valid(teamId, marker.source, active)
      && (role === undefined || s.roles.includes(role.trim().toLowerCase()))
      && (!s.mcp || !!this.currentConnection(teamId, slot, s));
  }

  private currentConnection(teamId: string, slot: string, s: Stored) {
    try {
      const c = this.available(teamId).find(c => c.id === s.mcp?.selection && !c.unavailable);
      if (c) return c.endpoint;
    } catch { /* An unreadable connection cannot be used. */ }
    this.block(slot, s, 'The MCP connection changed or was removed. Turn it off and select the current connection.');
  }

  private block(slot: string, s: Stored, reason: string) {
    this.disconnect(slot);
    try { this.save(slot, { ...s, blocked: reason }); }
    catch { this.suspendForStorageFailure(storageFailure); }
  }

  private connect(teamId: string, slot: string, s: Stored, binding: Binding) {
    const mcp = s.mcp!;
    const url = this.currentConnection(teamId, slot, s);
    if (!url) return;
    if ((mcp.retryAt ?? 0) > this.owner.now()) {
      if (!this.retries.has(slot)) {
        const timer = setTimeout(() => { this.retries.delete(slot); this.reconcileTeam(teamId); }, Math.max(0, mcp.retryAt! - this.owner.now()));
        timer.unref?.();
        this.retries.set(slot, timer);
      }
      return;
    }
    if (this.sessions >= SETUP_SESSIONS) return;
    const controller = new AbortController(), active = this.activation(binding.scope, { controller });
    this.active.set(slot, active); this.sessions++;
    let stable = false;
    const finished = (error?: unknown) => {
      this.sessions--;
      if (!this.valid(teamId, 'mcp', active)) return;
      this.disconnect(slot);
      const current = this.sources[slot]!;
      if (error instanceof WatcherMcpFailure && error.terminal) { this.block(slot, current, error.message); return; }
      const state = current.mcp!, failures = state.failures + 1;
      const shortStreams = active.ready && !stable ? (state.shortStreams ?? 0) + 1 : undefined;
      if (shortStreams === SHORT_STREAM_LIMIT) { this.block(slot, current, 'Three MCP streams in a row closed before staying open for 60 seconds. Retry when the stream is stable.'); return; }
      const lastFailure = shortStreams ? 'The MCP stream closed before staying open for 60 seconds.'
        : error instanceof WatcherMcpFailure ? error.message
        : error ? 'The MCP server could not be reached.' : 'The MCP stream disconnected.';
      if (failures > RETRY_DELAYS.length) { this.block(slot, current, 'Three retries used. ' + lastFailure + ' Retry when the server is ready.'); return; }
      try {
        this.save(slot, { ...current, mcp: { ...state, failures, shortStreams, lastFailure, retryAt: this.owner.now() + RETRY_DELAYS[failures - 1]! } });
        this.reconcileTeam(teamId);
      } catch { this.block(slot, current, 'The reconnect state could not be saved.'); }
    };
    void Promise.resolve().then(() => (this.deps.runMcp ?? runWatcherMcp)({
      url, resource: mcp.resource, signal: controller.signal,
      ready: () => {
        if (active.ready || !this.valid(teamId, 'mcp', active)) return;
        active.ready = true;
        active.stabilityTimer = setTimeout(() => {
          if (!this.valid(teamId, 'mcp', active)) return;
          const current = this.sources[slot]!, state = current.mcp!;
          stable = true;
          if (!state.failures && state.shortStreams === undefined && state.lastFailure === undefined && state.retryAt === undefined) return;
          try {
            this.save(slot, { ...current, mcp: { ...state, failures: 0, shortStreams: undefined, lastFailure: undefined, retryAt: undefined } });
          } catch { this.suspendForStorageFailure(storageFailure); }
        }, STABLE_STREAM_MS);
        active.stabilityTimer.unref?.();
      },
      updated: () => {
        if (!active.ready || !this.valid(teamId, 'mcp', active)) return;
        const current = this.sources[slot]!;
        if (!this.take(slot)) { this.block(slot, current, 'The MCP event intake limit was reached. Retry when the event stream has settled.'); return; }
        if (this.currentConnection(teamId, slot, current)) this.accept(teamId, 'mcp', slot, active, 'Selected resource changed');
      },
    })).then(() => finished(), finished);
  }

  reconcileTeam(teamId: string) {
    if (this.problem || this.owner.canReconcile?.() === false) return;
    const binding = this.binding(teamId);
    for (const source of ['webhook', 'mcp'] as const) {
      if (this.problem) return;
      const slot = this.slot(teamId, source), s = this.sources[slot];
      if (!s) { if (!binding) this.edits.delete(slot); continue; }
      if (!binding || s.owner !== binding.id) {
        try { this.remove(slot); } catch { this.suspendForStorageFailure('Outside Watcher settings or a revoked secret could not be removed.'); }
        continue;
      }
      if (this.held(binding) || s.blocked) { this.disconnect(slot); continue; }
      const active = this.active.get(slot);
      if (active && this.valid(teamId, source, active)) {
        if (s.mcp) this.currentConnection(teamId, slot, s);
        continue;
      }
      if (s.mcp) { this.connect(teamId, slot, s, binding); continue; }
      if (this.openingKeys >= 4) continue;
      const loading = this.activation(binding.scope);
      this.openingKeys++;
      this.active.set(slot, loading);
      void this.secret(teamId, s.keyId!).get().then(key => {
        if (!this.valid(teamId, source, loading)) return;
        if (!key || !SECRET.test(key)) { this.block(slot, this.sources[slot]!, 'The saved webhook secret is unavailable. Replace it to resume.'); return; }
        loading.key = hash(key); loading.ready = true;
      }, () => {
        if (this.valid(teamId, source, loading)) this.block(slot, this.sources[slot]!, 'The saved webhook secret could not be opened. Replace it to resume.');
      }).finally(() => { this.openingKeys--; });
    }
  }

  reconcile() {
    if (this.stopped || this.problem) return;
    const now = this.owner.now();
    for (const teamId of new Set(Object.keys(this.sources).map(slot => slot.slice(0, 32)))) this.reconcileTeam(teamId);
    for (const [slot, at] of this.lastNotice) if (at + 600_000 <= now) this.lastNotice.delete(slot);
    for (const [slot, times] of this.intake) if ((times.at(-1)?.at ?? 0) + HOUR <= now) this.intake.delete(slot);
  }

  stop() {
    this.stopped = true;
    this.edits.clear();
    for (const slot of new Set([...this.active.keys(), ...this.retries.keys()])) this.disconnect(slot);
  }

  status(teamId: string, source: OutsideWatchSource): OutsideWatchStatus {
    const slot = this.slot(teamId, source), s = this.sources[slot], active = this.active.get(slot), binding = this.binding(teamId);
    if (binding && this.problem === loadFailure) return { state: 'blocked', detail: this.problem };
    if (!s || !binding || s.owner !== binding.id) return { state: 'off', detail: this.problem };
    const info = { armedAt: s.armedAt, lastEventAt: s.lastEventAt, roles: s.roles };
    if (this.problem) return { ...info, state: 'blocked', detail: this.problem };
    if (s.blocked) return { ...info, state: 'blocked', detail: s.blocked };
    if (this.held(binding)) return { ...info, state: 'paused' };
    if (active?.ready) return { ...info, state: 'armed', detail: active.detail };
    if (s.mcp?.retryAt && s.mcp.retryAt > this.owner.now()) return { ...info, state: 'reconnecting', detail: 'Reconnect ' + s.mcp.failures + ' of 3 is scheduled. ' + (s.mcp.lastFailure ?? '') };
    return { ...info, state: 'connecting', ...(s.mcp && !active && this.sessions >= SETUP_SESSIONS ? { detail: 'Waiting for one of four subscription slots.' } : {}) };
  }

  private recent(slot: string) {
    return (this.intake.get(slot) ?? []).filter(t => t.at > this.owner.now() - HOUR);
  }

  private take(slot: string, id?: string) {
    const now = this.owner.now(), times = this.recent(slot);
    if (times.length >= INTAKE_PER_HOUR || times.filter(t => t.at > now - MINUTE).length >= INTAKE_PER_MINUTE) return false;
    times.push({ at: now, id });
    this.intake.set(slot, times);
    return true;
  }

  private accept(teamId: string, source: OutsideWatchSource, slot: string, active: Activation, event: string) {
    try { this.save(slot, { ...this.sources[slot]!, lastEventAt: new Date(this.owner.now()).toISOString() }); }
    catch { this.block(slot, this.sources[slot]!, 'The event could not be recorded. Intake is suspended.'); return; }
    active.items.add(event); active.count++;
    if (active.pending) return;
    const window = Math.max(MINUTE, this.binding(teamId)?.window ?? MINUTE);
    const wait = (this.lastNotice.get(slot) ?? -Infinity) + window - this.owner.now();
    const flush = () => {
      active.pending = undefined;
      if (!this.valid(teamId, source, active)) return;
      const events = [...active.items].join(' · ') + (active.count > 1 ? ' (' + active.count + ' events)' : '');
      active.items.clear(); active.count = 0;
      this.lastNotice.set(slot, this.owner.now());
      active.detail = this.owner.deliver(teamId, { source, activation: active.id }, this.sources[slot]!.roles, events);
    };
    if (wait <= 0) flush();
    else { active.pending = setTimeout(flush, wait); active.pending.unref?.(); }
  }

  /** Bad credentials share a failure counter. A correct credential never consumes or waits behind that counter. */
  async webhook(request: Request): Promise<Response> {
    const target = new URL(request.url), teamId = target.pathname.slice(WATCHER_WEBHOOK_PATH.length);
    if (request.method !== 'POST' || target.search || !target.pathname.startsWith(WATCHER_WEBHOOK_PATH) || !/^[a-f0-9]{32}$/.test(teamId)) return new Response(null, { status: 404 });
    const slot = this.slot(teamId, 'webhook'), active = this.active.get(slot);
    const authorization = request.headers.get('authorization') ?? '';
    if (!active?.key || !this.valid(teamId, 'webhook', active) || !/^Bearer [a-f0-9]{64}$/.test(authorization) || !timingSafeEqual(hash(authorization.slice(7)), active.key)) {
      const now = this.owner.now();
      while (this.failedAuth[0] !== undefined && this.failedAuth[0] <= now - MINUTE) this.failedAuth.shift();
      if (this.failedAuth.length >= 60) return new Response(null, { status: 429 });
      this.failedAuth.push(now);
      return new Response(null, { status: 403 });
    }
    if (request.headers.has('origin') || request.headers.has('sec-fetch-site')) return new Response(null, { status: 403 });
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
      || (request.headers.has('content-encoding') && request.headers.get('content-encoding') !== 'identity')) return new Response(null, { status: 415 });
    if (this.reads >= READ_LIMIT) return new Response(null, { status: 429 });
    this.reads++;
    try {
      const parsed = webhook.safeParse(await smallJson(request));
      if (!parsed.success) return new Response(null, { status: 400 });
      if (!this.valid(teamId, 'webhook', active)) return new Response(null, { status: 403 });
      const id = parsed.data.id;
      if (this.recent(slot).some(event => event.id === id)) return new Response(null, { status: 202 });
      if (!this.take(slot, id)) return new Response(null, { status: 429 });
      this.accept(teamId, 'webhook', slot, active, label[parsed.data.kind] + ' ' + parsed.data.outcome);
      return new Response(null, { status: 202 });
    } catch (err) {
      return new Response(null, { status: err instanceof RefusedBody ? err.status : 400 });
    } finally { this.reads--; }
  }
}

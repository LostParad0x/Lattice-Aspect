import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import type { PauseGate } from '../../shared/pause.js';
import type { CollabBody, CollabResult } from '../../shared/collab/ipc.js';
import { COMPUTE_JOBS, type ComputeJob, type ShareOp } from '../../shared/collab/share.js';
import { isSharedEndpoint, oneLine, readOffer, whose, type ComputeOffer, type ComputePerson, type ComputeReport, type OwnComputer, type SharedWithMe } from '../../shared/compute.js';
import type { LocalServerState } from '../../shared/local-runtimes.js';
import { SHARED_AWAY, type LocalEndpointConfig } from '../local/endpoints.js';
import { GuestMedia, type GuestSpot } from '../local-media/guests.js';
import type { MediaGenerate } from '../local-media/generate.js';
import type { SharedPlace } from '../local-media/shared.js';
import { ComputeDoor, type DoorModel } from './door.js';

/**
 * Computers used between people in a shared project (2026-12-22, docs/SHARED-COMPUTE.md). Both sides are here.
 *
 * The owner's: whom they let use which of their computers, and for what. The jobs are a grant in the project's own record,
 * checked by its host and by the engine here on every request; which computers is kept on this PC only and checked by the
 * door. Nothing is shared until the owner names a person. One share stands for all of this PC's computers in a project, so
 * the project's record says that someone shares, never which machines they have.
 *
 * The other person's: what is shared with them, asked of the owner's door through the engine's own port, kept fresh while
 * someone looks, and handed on as model servers for agents and as places for Creative Studio.
 */
type Answer<O extends ShareOp> = Extract<CollabResult<O>, { ok: true }>;
export interface ComputeMembers { me: string; device: string; people: Array<{ personId: string; name: string; active: boolean }> }
/** Shared projects as this needs them (server/collab/share/compute.ts). */
export interface ComputeCollab {
  /** The projects open on this PC. */
  projects(): string[];
  members(projectId: string): Promise<ComputeMembers | undefined>;
  /** One request to the engine. Throws the refusal, or what the project's host did not accept. */
  ask<O extends ShareOp>(op: O, body: CollabBody<O>): Promise<Answer<O>>;
}
export interface SharedComputeOptions {
  dataDir: string;
  collab: () => ComputeCollab | undefined;
  /** This PC and the person's other computers. */
  computers: () => Array<{ id: string; label: string; card?: string }>;
  /** Their model servers that run now, each with the computer it is on. */
  models: () => DoorModel[];
  media: () => { generate: MediaGenerate; spots(): GuestSpot[] } | undefined;
  pause?: PauseGate;
  now?: () => number;
  /** Something the pages or the agents see changed. */
  changed: (projectId?: string) => void;
  /** All that is shared with this person was read again. */
  settled?: () => void;
  tickMs?: number;
}

type Computers = 'all' | string[];
interface Mine { computeId: string; people: Record<string, Computers> }
interface Known { at: number; members: ComputeMembers; computes: Answer<'share.list'>['computes'] }
interface Remote { project: string; computeId: string; person: string; name: string; own: boolean; jobs: ComputeJob[]; state: SharedWithMe['state']; at?: { port: number; key: string }; offer?: ComputeOffer; detail?: string; readAt: number; reading?: Promise<void> }

const TICK_MS = 5_000, FRESH_MS = 15_000, IDLE_MS = 60_000, WATCHED_MS = 120_000, OFFER_MS = 10_000, OFFER_MAX = 512 * 1024;
const LABEL = 'Computers', COMPUTER = /^[a-z0-9][a-z0-9-]{0,63}$/;
const short = (n: number, ...parts: string[]): string => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, n);
export const sharedEndpointId = (computeId: string, model: string): string => `shared-${short(10, computeId, model)}`;
export const sharedPlaceId = (computeId: string, place: string): string => short(8, computeId, place);

export class SharedCompute {
  readonly door: ComputeDoor;
  private guestMedia?: GuestMedia;
  private mine: Record<string, Mine> = {};
  private readonly known = new Map<string, Known>();
  private readonly dirty = new Set<string>();
  private readonly remotes = new Map<string, Remote>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private watchedAt = 0;
  private timer?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  private busy = false;
  private closed = false;

  constructor(private readonly o: SharedComputeOptions) {
    this.load();
    this.door = new ComputeDoor({
      allowed: (s, p, c) => this.allowed(s, p, c), name: (s, p) => this.nameIn(this.projectOf(s), p), models: () => o.models(), media: () => this.guests(),
      paused: () => o.pause?.holding() ?? undefined, now: o.now, changed: () => this.told(),
    });
  }

  // ---- kept on this PC ----

  private file(): string { return path.join(this.o.dataDir, 'compute', 'sharing.json'); }
  private load(): void {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(this.file(), 'utf8')); } catch { return; }
    const projects = (raw as { projects?: Record<string, Partial<Mine>> } | null)?.projects;
    for (const [project, m] of Object.entries(projects && typeof projects === 'object' ? projects : {})) {
      if (typeof m?.computeId !== 'string' || !m.people || typeof m.people !== 'object') continue;
      // a person whose computers can't be read is let use none
      this.mine[project] = { computeId: m.computeId, people: Object.fromEntries(Object.entries(m.people).flatMap(([p, c]): Array<[string, Computers]> => (c === 'all' ? [[p, c]] : Array.isArray(c) ? [[p, c.filter((x) => typeof x === 'string' && COMPUTER.test(x))]] : []))) };
    }
  }
  private save(): void {
    const file = this.file(), tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, projects: this.mine }, null, 2)); fs.renameSync(tmp, file);
  }

  // ---- the owner's side ----

  private now(): number { return this.o.now?.() ?? Date.now(); }
  /** Pictures and video made here for others; made when media exists, so what an earlier run left is cleared away. */
  guests(): GuestMedia | undefined {
    if (!this.guestMedia && this.o.media()) this.guestMedia = new GuestMedia({ generate: () => this.o.media()!.generate, spots: () => this.o.media()?.spots() ?? [], now: () => this.now(), closing: () => this.closed, changed: () => this.told() });
    return this.guestMedia;
  }
  private projectOf(share: string): string | undefined { return Object.keys(this.mine).find((p) => this.mine[p]!.computeId === share); }
  private nameIn(project: string | undefined, person: string): string { return (project && this.known.get(project)?.members.people.find((p) => p.personId === person)?.name) || 'Someone'; }
  /** The door's own check, beside the engine's: this person, this computer. The owner's other devices may use them all. */
  private allowed(share: string, person: string, computer: string): boolean {
    const project = this.projectOf(share), c = project && this.mine[project]!.people[person];
    if (project && this.known.get(project)?.members.me === person) return true;
    return c === 'all' || (Array.isArray(c) && c.includes(computer));
  }
  /** What a person may send here, as the project's record says it now. */
  private granted(share: string, person: string): readonly ComputeJob[] {
    const project = this.projectOf(share), k = project ? this.known.get(project) : undefined;
    if (!k) return [];
    if (k.members.me === person) return COMPUTE_JOBS;
    return k.computes.find((c) => c.computeId === share && !c.stopped)?.grants.find((g) => g.personId === person)?.jobs ?? [];
  }
  private async recheck(): Promise<void> {
    this.door.recheck((s, p) => this.granted(s, p).includes('text'));
    await this.guestMedia?.recheck((j) => this.granted(j.share, j.person).includes(j.kind) && this.allowed(j.share, j.person, j.computer));
  }

  /** Let one person use these computers for these jobs; no job at all takes it away. */
  let(project: string, b: { personId: string; jobs: ComputeJob[]; computers: Computers }): Promise<ComputeReport> {
    return this.inTurn(project, async () => {
      const collab = this.collab(), k = await this.read(project, collab);
      const who = k.members.people.find((p) => p.personId === b.personId && p.active);
      if (b.personId === k.members.me) throw coded('Your own computers are yours already.', 'BAD_REQUEST');
      if (!who && b.jobs.length) throw coded('That person is not a member of this project any more.', 'NOT_FOUND');
      const known = new Set(this.o.computers().map((c) => c.id)), computers = b.computers === 'all' ? 'all' as const : [...new Set(b.computers)].filter((c) => known.has(c));
      if (b.jobs.length && computers !== 'all' && !computers.length) throw coded('Choose at least one computer.', 'BAD_REQUEST');
      let m = this.mine[project];
      if (!b.jobs.length) {
        if (!m) return this.report(project);
        // it ends here first, whatever the project's host answers
        delete m.people[b.personId]; this.save();
        await collab.ask('share.compute.grant', { projectId: project as never, computeId: m.computeId, personId: b.personId as never, jobs: [] }).catch(same);
        if (!Object.keys(m.people).length) { await collab.ask('share.compute.stop', { projectId: project as never, computeId: m.computeId }).catch(same); delete this.mine[project]; this.save(); }
      } else {
        if (!m) {
          const port = await this.door.open(), r = await collab.ask('share.compute.offer', { projectId: project as never, label: LABEL, port, key: this.door.key });
          m = this.mine[project] = { computeId: r.computeId, people: {} };
        }
        m.people[b.personId] = computers; this.save();
        await collab.ask('share.compute.grant', { projectId: project as never, computeId: m.computeId, personId: b.personId as never, jobs: b.jobs }).catch(same);
      }
      await this.read(project, collab);
      await this.recheck();
      this.told(project);
      return this.report(project);
    });
  }
  async stopWork(id: string): Promise<void> { if (!this.door.stop(id)) await this.guests()?.stop(id); }

  private people(project: string): ComputePerson[] {
    const m = this.mine[project], k = this.known.get(project), c = m && k?.computes.find((x) => x.computeId === m.computeId && !x.stopped);
    return (c?.grants ?? []).filter((g) => g.jobs.length).map((g) => ({ personId: g.personId, jobs: g.jobs, computers: m!.people[g.personId] ?? [] }));
  }
  private own(): OwnComputer[] {
    const models = this.o.models(), spots = this.o.media()?.spots() ?? [];
    return this.o.computers().map((c) => ({ id: c.id, label: c.label, ...(c.card ? { card: c.card } : {}), text: models.filter((m) => m.computer === c.id).map((m) => oneLine(m.label, 60)), pictures: spots.some((s) => s.computer === c.id && s.host.target().kind !== 'none') }));
  }

  /** The project page's Computers: mine, whom I let use them, what runs for them, and what others let me use. */
  report(project: string): ComputeReport {
    const share = this.mine[project]?.computeId, work = [...this.door.work(), ...(this.guestMedia?.work() ?? [])].filter((w) => w.share === share).map(({ share: _share, ...w }) => w);
    return { computers: this.own(), people: this.people(project), work, shared: [...this.remotes.values()].filter((r) => r.project === project).map((r) => ({ computeId: r.computeId, personId: r.person, jobs: r.jobs, state: r.state, ...(r.detail ? { detail: r.detail } : {}), ...(r.offer ? { offer: r.offer } : {}) })) };
  }
  /** The same, with what is known read again when it is not fresh. */
  async look(project: string): Promise<ComputeReport> {
    this.watchedAt = this.now();
    const collab = this.collab(), k = this.known.get(project);
    if (!k || this.dirty.has(project) || this.now() - k.at > FRESH_MS) await this.inTurn(project, () => this.read(project, collab));
    await Promise.race([Promise.all([...this.remotes.values()].filter((r) => r.project === project).map((r) => this.refresh(r))), new Promise((r) => setTimeout(r, 1_500).unref())]);
    return this.report(project);
  }

  // ---- reading the project ----

  private collab(): ComputeCollab { const c = this.o.collab(); if (!c) throw coded('Shared projects is not running.', 'UNAVAILABLE'); return c; }
  private inTurn<T>(project: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(project) ?? Promise.resolve()).then(fn, fn);
    this.chains.set(project, run.catch(() => undefined));
    return run;
  }
  private async read(project: string, collab: ComputeCollab): Promise<Known> {
    this.dirty.delete(project);
    try {
      const members = await collab.members(project), { computes } = await collab.ask('share.list', { projectId: project as never });
      if (!members) throw coded('That project is not open on this PC.', 'NOT_FOUND');
      const k: Known = { at: this.now(), members, computes };
      this.known.set(project, k);
      const m = this.mine[project], c = m && computes.find((x) => x.computeId === m.computeId);
      if (m && c?.stopped) { delete this.mine[project]; this.save(); }
      // after a restart of Lattice Aspect or of its engine, the door is given again
      else if (m && c && !c.offeredHere) await collab.ask('share.compute.attach', { projectId: project as never, computeId: m.computeId, port: await this.door.open(), key: this.door.key });
      // one of this PC's own that it doesn't know (its answer was lost, or this folder was put back): nobody could use it
      for (const x of computes) if (x.mine === 'owner' && !x.stopped && (x.deviceId as string) === members.device && x.computeId !== this.mine[project]?.computeId) await collab.ask('share.compute.stop', { projectId: project as never, computeId: x.computeId }).catch(() => undefined);
      this.found(project, k);
      return k;
    } catch (e) { this.dirty.add(project); throw e; }
  }
  /** What others share with this person in a project, from its record. */
  private found(project: string, k: Known): void {
    const mine = this.mine[project]?.computeId, seen = new Set<string>();
    for (const c of k.computes) {
      const own = c.mine === 'owner';
      // another device of this person's own shares it: theirs too
      if (c.stopped || !c.ownerActive || !c.deviceOk || c.computeId === mine || (own ? (c.deviceId as string) === k.members.device : !c.jobs.length)) continue;
      seen.add(c.computeId);
      const jobs = own ? [...COMPUTE_JOBS] : c.jobs, name = own ? 'You' : this.nameIn(project, c.owner), had = this.remotes.get(c.computeId);
      if (!had) this.remotes.set(c.computeId, { project, computeId: c.computeId, person: c.owner, name, own, jobs, state: 'reading', readAt: 0 });
      else { if (had.jobs.join() !== jobs.join()) had.readAt = 0; Object.assign(had, { name, jobs }); }
    }
    for (const r of [...this.remotes.values()]) if (r.project === project && !seen.has(r.computeId)) this.remotes.delete(r.computeId);
  }

  // ---- the other person's side ----

  /** Ask one shared computer what it has now. */
  private refresh(r: Remote, freshMs = FRESH_MS): Promise<void> {
    if (r.reading) return r.reading;
    if (this.now() - r.readAt < freshMs) return Promise.resolve();
    const was = JSON.stringify([r.state, r.detail, r.offer, r.at]);
    const done = (async () => {
      try {
        const collab = this.collab(), { port, key } = await collab.ask('share.compute.open', { projectId: r.project as never, computeId: r.computeId });
        const a = await fetch(`http://127.0.0.1:${port}/${key}/offer`, { redirect: 'error', signal: AbortSignal.timeout(OFFER_MS) });
        const text = (await a.text()).slice(0, OFFER_MAX);
        let json: unknown; try { json = JSON.parse(text); } catch { /* said below */ }
        if (a.status !== 200) throw coded(oneLine((json as { error?: unknown } | undefined)?.error, 200) || 'That computer did not answer.', 'UNAVAILABLE');
        Object.assign(r, { at: { port, key }, offer: readOffer(json), state: 'ready', detail: undefined });
      } catch (e) {
        // what it had is kept, so an agent that uses it says which computer is away
        Object.assign(r, { at: undefined, state: 'away', detail: (e as { code?: string }).code ? (e as Error).message : 'That computer did not answer in time.' });
      }
      r.readAt = this.now(); r.reading = undefined;
      if (this.remotes.get(r.computeId) === r && was !== JSON.stringify([r.state, r.detail, r.offer, r.at])) this.told(r.project);
    })();
    r.reading = done;
    return done;
  }
  private label(r: Remote, what: string): string { return r.own ? `${what} on your other PC` : whose(r.name, what); }

  /** For Creative Studio's Run on. */
  places(): SharedPlace[] {
    return [...this.remotes.values()].flatMap((r) => (r.offer?.places ?? []).map((p): SharedPlace => ({
      id: sharedPlaceId(r.computeId, p.id), label: this.label(r, p.label), jobs: r.jobs.filter((j) => j !== 'text'), offer: p,
      ...(r.at ? { at: { port: r.at.port, path: `/${r.at.key}` } } : {}), ...(r.detail ? { detail: r.detail } : {}),
    }))).filter((p) => p.jobs.length);
  }
  async lookAt(place: string): Promise<void> {
    this.watchedAt = this.now();
    const r = [...this.remotes.values()].find((x) => x.offer?.places.some((p) => sharedPlaceId(x.computeId, p.id) === place));
    if (r) await Promise.race([this.refresh(r, FRESH_MS / 3), new Promise((res) => setTimeout(res, 3_000).unref())]);
  }

  private models(): Array<{ r: Remote; id: string; label: string; at?: string }> {
    return [...this.remotes.values()].filter((r) => r.jobs.includes('text')).flatMap((r) => (r.offer?.text ?? []).map((t) => ({ r, id: sharedEndpointId(r.computeId, t.id), label: `${t.label.slice(0, 40)} (${r.own ? 'your other PC' : r.name.slice(0, 16)})`.slice(0, 60), ...(r.at ? { at: `http://127.0.0.1:${r.at.port}/${r.at.key}/t/${t.id}` } : {}) })));
  }
  /** The model servers agents here can use now, each behind the engine's port. */
  endpoints(): LocalEndpointConfig[] { return this.models().flatMap((m) => (m.at ? [{ id: m.id, label: m.label, baseUrl: m.at, healthPath: '/health', startTimeoutSec: 30 }] : [])); }

  // the same as server/machines says of its own (server/local/servers.ts MachineServers): nothing there is started or stopped from here
  has(id: string): boolean { return isSharedEndpoint(id); }
  serverState(id: string): LocalServerState | undefined {
    if (!this.has(id)) return undefined;
    const m = this.models().find((x) => x.id === id);
    return { id, label: m?.label ?? 'A model someone shared with you', host: m ? this.label(m.r, 'computer') : 'a computer that was shared with you', canStart: false, canStop: false, timeoutSec: 30, state: 'not-running', detail: m?.r.detail ?? SHARED_AWAY };
  }
  states(): LocalServerState[] { return this.models().flatMap((m) => this.serverState(m.id) ?? []); }
  async startEndpoint(_id: string): Promise<void> { throw coded('Only its owner starts that model.', 'CONFLICT'); }
  async stopEndpoint(_id: string): Promise<void> { throw coded('Only its owner stops that model.', 'CONFLICT'); }

  // ---- kept going ----

  /** A project's record, its people or its connections changed. */
  touch(project?: string): void {
    for (const p of project ? [project] : [...this.known.keys(), ...Object.keys(this.mine)]) this.dirty.add(p);
    for (const r of this.remotes.values()) if (!project || r.project === project) r.readAt = 0;
    if (this.soon || this.closed) return;
    this.soon = setTimeout(() => { this.soon = undefined; void this.tick(); }, 300); this.soon.unref?.();
  }
  start(): void {
    if (this.timer) return;
    this.guests();
    this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? TICK_MS); this.timer.unref?.();
    this.touch();
  }
  /** One round. Public for tests. */
  async tick(): Promise<void> {
    const collab = this.o.collab();
    if (this.busy || this.closed) return;
    if (!collab) {
      // the engine is off or starting again: its ports are gone, and everything is read once it is back
      if (this.known.size || this.remotes.size) { this.known.clear(); this.remotes.clear(); await this.recheck(); this.told(); }
      return;
    }
    this.busy = true;
    try {
      const open = collab.projects(), now = this.now(); let all = true, read = false;
      for (const p of open) {
        const k = this.known.get(p);
        if (k && !this.dirty.has(p) && now - k.at < IDLE_MS) continue;
        read = true;
        await this.inTurn(p, () => this.read(p, collab)).catch(() => { all = false; });
      }
      // one that is closed on this PC shares nothing meanwhile
      for (const p of [...this.known.keys()]) if (!open.includes(p)) { this.known.delete(p); for (const r of [...this.remotes.values()]) if (r.project === p) this.remotes.delete(r.computeId); }
      if (read) { await this.recheck(); if (all && open.length) this.o.settled?.(); }
      const every = now - this.watchedAt < WATCHED_MS ? FRESH_MS : IDLE_MS;
      await Promise.all([...this.remotes.values()].map((r) => this.refresh(r, every)));
    } finally { this.busy = false; }
  }
  private told(project?: string): void { if (!this.closed) this.o.changed(project); }
  shutdown(): void { this.closed = true; clearInterval(this.timer); clearTimeout(this.soon); this.timer = this.soon = undefined; this.guestMedia?.shutdown(); this.door.close(); }
}

/** The record says it already: which computers may have changed, and those are kept here. */
function same(e: unknown): void { if (!['NO_CHANGE', 'NOT_FOUND'].includes((e as { code?: string }).code ?? '')) throw e; }

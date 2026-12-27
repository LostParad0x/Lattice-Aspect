import { coded } from '../lib/http.js';
import type { ComputeJob } from '../../shared/collab/share.js';
import { oneLine, type GuestWork, type OfferPlace } from '../../shared/compute.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import { reachOf, loopback, type MediaGenerate, type MediaJob } from './generate.js';
import { MediaStudio, type StudioHost } from './studio.js';

/**
 * Pictures and video made on this person's computers for someone they are shared with (2026-12-22, docs/SHARED-COMPUTE.md).
 * The other person sends a shipped model's name and its settings, which Creative Studio's own Create checks here; the
 * workflow is built on this PC from the shipped model, so nothing they send reaches ComfyUI as a workflow, a path or a name
 * of a file. The rules this file keeps:
 *
 * - One of them at a time, on all of the owner's computers together. It waits while the owner makes something there.
 * - Nothing of the owner's is stopped, switched or shared to make room: a graphics card in use for something else ends the
 *   job with those words, and the person can use their own PC. A ComfyUI started for a guest is stopped again once it has
 *   had nothing to do for ten minutes, unless the owner used it meanwhile.
 * - It is in none of the owner's lists: not the gallery, no notification, no card. The project page shows who, what kind and
 *   for how long, with Stop.
 * - The result, the starting picture, the record and ComfyUI's own memory of it are deleted once the person has the files,
 *   when it failed, or after a day.
 * - What is said about a failure names no folder of the owner's.
 */
export interface GuestSpot { place: string; computer: string; label: string; host: StudioHost; owner: MediaStudio; stop(): Promise<unknown>; card?: { name: string; memoryMib: number } }
export interface GuestAsk { id: string; share: string; person: string; name: string; place: string; jobs: readonly ComputeJob[]; job: MediaJob }
export interface GuestState { state: 'waiting' | 'making' | 'done' | 'failed' | 'stopped'; note?: string; files?: string[] }
interface Job {
  id: string; share: string; person: string; name: string; spot: GuestSpot; ask?: MediaJob; what: string; kind: ComputeJob; at: number;
  state: GuestState['state']; note?: string; run?: string; promptId?: string; endedAt?: number; files?: Array<{ name: string; index: number }>;
}

const TICK_MS = 1_000, KEEP_MS = 24 * 3_600_000, TELL_MS = 3_600_000, IDLE_MS = 600_000, WAITING = 3, WAITING_ALL = 12;
/** A sentence of this PC's own, less any path in it. */
export const withoutPaths = (s: string): string => oneLine(s, 1_000).replace(/(?:[A-Za-z]:[\\/]|\\\\|~\/|\/(?:home|root|Users|mnt|media|opt|tmp|var|etc|usr|srv|run|data)\/)[^\s"'`<>|]*/g, '…').slice(0, 300);

export interface GuestMediaOptions {
  generate: () => MediaGenerate;
  spots: () => GuestSpot[];
  now: () => number;
  closing: () => boolean;
  tickMs?: number; idleMs?: number;
  /** The work under way changed (the project page shows it). */
  changed?: () => void;
}

export class GuestMedia {
  private readonly jobs = new Map<string, Job>();
  private readonly studios = new Map<string, MediaStudio>();
  /** ComfyUIs that run only because a guest's job started them, since when they had nothing to do. */
  private readonly ours = new Map<string, { spot: GuestSpot; since: number }>();
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(private readonly o: GuestMediaOptions) {
    // what an earlier run of Lattice Aspect left: whoever asked for it has to ask again
    if (o.generate().guestRuns().length) this.wake();
  }

  // ---- what is offered ----

  /** The places among these computers, as the other person's Run on lists them. */
  places(allowed: (computer: string) => boolean): OfferPlace[] {
    return this.o.spots().filter((s) => allowed(s.computer)).map((s) => {
      const t = s.host.target(), studio = this.studio(s), running = t.kind === 'running';
      const ready = t.kind !== 'none';
      const files: Record<string, string[]> = {};
      let known = false;
      for (const r of ready ? studio.report().recipes : []) {
        // not looked at yet on this PC: said as not known, and Create there finds out
        const seen = r.readiness === 'ready' || r.readiness === 'missing' ? r : s.owner.report().recipes.find((x) => x.recipe.id === r.recipe.id && (x.readiness === 'ready' || x.readiness === 'missing' || x.here));
        if (!seen) continue;
        known = true;
        for (const f of seen.files) if (!seen.missing.includes(f.name)) (files[f.folder] ??= []).push(f.name);
      }
      return { id: s.place, label: s.label, ready, ...(s.card ? { card: s.card.name, memoryMib: s.card.memoryMib } : this.cardOf(s)), ...(known ? { files } : {}), ...(ready ? (this.ownerBusy(s, running ? t.profile : undefined) || this.making() ? { busy: true as const } : {}) : { note: 'It can’t make pictures right now.' }) };
    });
  }
  private cardOf(s: GuestSpot): { card?: string; memoryMib?: number } {
    const c = s.host.card?.();
    return c?.name ? { card: c.name, ...(c.memoryBytes ? { memoryMib: Math.round(c.memoryBytes / 1048576) } : {}) } : {};
  }

  // ---- one job ----

  /** Take a job, or say why not. The same one sent again (its answer was lost) is the one there is. */
  take(a: GuestAsk): void {
    if (this.o.closing()) throw coded('Lattice Aspect is closing there.', 'UNAVAILABLE');
    const had = this.jobs.get(a.id);
    if (had) { if (had.person === a.person && had.share === a.share) return; throw coded('That job is not yours.', 'FORBIDDEN'); }
    const recipe = RECIPES.find((r) => r.id === a.job.recipe);
    if (!recipe) throw coded('That computer doesn’t have this model. Its Lattice Aspect may be an older version.', 'BAD_REQUEST');
    const kind: ComputeJob = recipe.kind === 'video' ? 'video' : 'picture';
    if (!a.jobs.includes(kind)) throw coded(kind === 'video' ? 'Video isn’t shared with you on that computer.' : 'Pictures aren’t shared with you on that computer.', 'FORBIDDEN');
    const spot = this.o.spots().find((s) => s.place === a.place);
    if (!spot) throw coded('That computer isn’t shared any more.', 'NOT_FOUND');
    const waiting = [...this.jobs.values()].filter((j) => j.state === 'waiting');
    if (waiting.length >= WAITING_ALL || waiting.filter((j) => j.person === a.person).length >= WAITING) throw coded('Too many are waiting for that computer already. Wait for one to finish.', 'LIMIT');
    this.jobs.set(a.id, { id: a.id, share: a.share, person: a.person, name: a.name, spot, ask: a.job, what: recipe.model, kind, at: this.o.now(), state: 'waiting' });
    this.o.changed?.(); this.wake(); void this.tick();
  }
  private mine(id: string, person: string): Job | undefined { const j = this.jobs.get(id); return j?.person === person ? j : undefined; }
  look(id: string, person: string): GuestState | undefined {
    const j = this.mine(id, person); if (!j) return undefined;
    return { state: j.state, ...(j.note ? { note: j.note } : {}), ...(j.files ? { files: j.files.map((f) => f.name) } : {}) };
  }
  /** One of its files on this disk, checked as the gallery checks its own. */
  file(id: string, person: string, name: string): { path: string; size: number } {
    const j = this.mine(id, person), f = j?.files?.find((x) => x.name === name);
    if (!j?.run || !f) throw coded('The file is not there any more.', 'NOT_FOUND');
    return this.studio(j.spot).fileOnDisk(j.run, f.index);
  }
  /** The person has it, or gave up on it. */
  async done(id: string, person: string): Promise<void> { const j = this.mine(id, person); if (j) { await this.end(j, 'stopped', 'It was cancelled.'); this.forget(j); } }
  /** Stop: by the person who asked, or by the owner (no person named). */
  async stop(id: string, person?: string, why = 'It was stopped on that computer.'): Promise<void> { const j = person ? this.mine(id, person) : this.jobs.get(id); if (j) await this.end(j, 'stopped', person ? 'It was cancelled.' : why); }
  /** Every job that is not allowed any more: the owner took a grant back, or the person left the project. */
  async recheck(allowed: (j: { share: string; person: string; kind: ComputeJob; computer: string }) => boolean): Promise<void> {
    for (const j of [...this.jobs.values()]) if (!allowed({ share: j.share, person: j.person, kind: j.kind, computer: j.spot.computer })) { await this.end(j, 'stopped', 'That computer isn’t shared with you any more.'); this.forget(j); }
  }
  work(): Array<GuestWork & { share: string }> {
    return [...this.jobs.values()].filter((j) => j.state === 'waiting' || j.state === 'making').map((j) => ({ id: j.id, share: j.share, personId: j.person, kind: j.kind, what: j.what, where: j.spot.label, state: j.state as 'waiting' | 'making', since: new Date(j.at).toISOString() }));
  }

  // ---- how it goes ----

  private studio(s: GuestSpot): MediaStudio {
    let m = this.studios.get(s.place);
    // the owner's own workflows stay theirs
    if (!m) { m = new MediaStudio({ generate: this.o.generate(), guest: () => this.making()?.name ?? 'someone', host: { ...s.host, shippedOnly: true } }); this.studios.set(s.place, m); }
    return m;
  }
  private making(): Job | undefined { return [...this.jobs.values()].find((j) => j.state === 'making'); }
  private ownerBusy(s: GuestSpot, profile?: string): boolean { return s.owner.preparing || (!!profile && !!this.o.generate().busyWith(profile) && !this.o.generate().busyWith(profile)!.guest); }
  private set(j: Job, state: Job['state'], note?: string): void { if (j.state === state && j.note === note) return; j.state = state; j.note = note; if (state !== 'waiting') j.ask = undefined; this.o.changed?.(); }
  private wake(): void { if (this.timer) return; this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? TICK_MS); this.timer.unref?.(); }

  /** One round. Public for tests. */
  async tick(): Promise<void> {
    if (this.busy || this.o.closing()) return;
    this.busy = true;
    try {
      const now = this.o.now(), gen = this.o.generate(), making = this.making();
      if (making) this.follow(making);
      if (!this.making()) for (const j of this.jobs.values()) if (j.state === 'waiting' && (await this.begin(j))) break;
      for (const j of [...this.jobs.values()]) if (j.endedAt !== undefined && now - j.endedAt > (j.state === 'done' ? KEEP_MS : TELL_MS)) this.forget(j);
      for (const r of gen.guestRuns()) if (!gen.inFlight(r.id) && ![...this.jobs.values()].some((j) => j.run === r.id)) (this.spotOf(r.profile) ?? this.anyStudio())?.wipe(r.id);
      for (const [place, at] of [...this.ours]) await this.rest(place, at, now);
    } finally {
      this.busy = false;
      if (this.timer && !this.jobs.size && !this.ours.size && !this.o.generate().guestRuns().length) { clearInterval(this.timer); this.timer = undefined; }
    }
  }
  private spotOf(profile: string): MediaStudio | undefined { const s = this.o.spots().find((x) => { const t = x.host.target(); return 'profile' in t && t.profile === profile; }); return s && this.studio(s); }
  private anyStudio(): MediaStudio | undefined { const s = this.o.spots()[0]; return s && this.studio(s); }

  /** Start one if its place is free. True when it was started (or ended), so the round goes no further. */
  private async begin(j: Job): Promise<boolean> {
    const t = j.spot.host.target(), studio = this.studio(j.spot);
    if (t.kind === 'none') { await this.end(j, 'failed', 'That computer can’t make pictures right now.'); return true; }
    if (this.ownerBusy(j.spot, 'profile' in t ? t.profile : undefined)) { this.set(j, 'waiting', 'Its owner is using it. Yours starts after that.'); return false; }
    if (t.kind === 'starting' || t.kind === 'stopping' || studio.preparing) { this.set(j, 'waiting', 'It is getting ready.'); return false; }
    const ask = j.ask!;
    j.state = 'making'; // from here it is the one under way, and the Studio names it after its person
    try {
      const item = await studio.create({ recipe: ask.recipe, values: ask.values, ...(ask.picture ? { picture: { bytes: ask.picture }, strength: ask.strength } : {}) });
      j.run = item.id;
      if (t.kind === 'start' || t.kind === 'new') this.ours.set(j.spot.place, { spot: j.spot, since: this.o.now() });
      this.set(j, 'making', undefined); j.ask = undefined; this.o.changed?.();
    } catch (e) {
      const code = (e as { code?: string }).code, text = (e as Error).message;
      if (code === 'PAUSED') { j.state = 'waiting'; this.set(j, 'waiting', 'Lattice Aspect is paused there. Yours starts when it goes on.'); return false; }
      await this.end(j, 'failed', code === 'CONFIRM_REQUIRED' ? 'Its graphics card is in use for something else. Ask its owner to make room, or use This PC.' : code === 'BAD_REQUEST' || code === 'CONFLICT' ? withoutPaths(text) : 'It couldn’t be started there.');
    }
    return true;
  }
  private follow(j: Job): void {
    if (!j.run) return;
    const studio = this.studio(j.spot), item = studio.item(j.run), idle = this.ours.get(j.spot.place);
    if (idle) idle.since = this.o.now();
    j.promptId ??= this.o.generate().guestRuns().find((r) => r.id === j.run)?.promptId;
    if (!item) { void this.end(j, 'failed', 'It was lost there.'); return; }
    if (item.state === 'preparing' || item.state === 'running') { this.set(j, 'making', item.state === 'preparing' ? 'It is getting ready.' : undefined); return; }
    if (item.state === 'done') {
      j.files = item.files.flatMap((f, index) => (f.kind === 'other' || f.missing ? [] : [{ name: f.filename, index }]));
      if (j.files.length) { j.endedAt = this.o.now(); this.set(j, 'done'); return; }
      void this.end(j, 'failed', 'It ended there without a picture or a video.');
      return;
    }
    void this.end(j, item.state === 'stopped' ? 'stopped' : 'failed', withoutPaths(item.failure ?? item.detail ?? '') || 'It didn’t finish there.');
  }
  private async end(j: Job, state: 'failed' | 'stopped', note: string): Promise<void> {
    if (j.state !== 'waiting' && j.state !== 'making') return;
    const run = j.run;
    this.set(j, state, note); j.endedAt = this.o.now();
    if (!run) return;
    const studio = this.studio(j.spot);
    if (studio.item(run)?.state === 'preparing' || this.o.generate().inFlight(run)) await studio.cancel(run).catch(() => undefined);
    this.clean(j);
  }
  private forget(j: Job): void { if (this.jobs.get(j.id) !== j) return; this.jobs.delete(j.id); this.clean(j); this.o.changed?.(); }
  /** Its files, its starting picture and its record here, and what ComfyUI remembers of it (its description among them). */
  private clean(j: Job): void {
    if (!j.run) return;
    const gen = this.o.generate(), r = gen.guestRuns().find((x) => x.id === j.run), srv = r && j.spot.host.server(r.profile), prompt = r?.promptId ?? j.promptId;
    if (typeof srv === 'object' && prompt) void loopback(reachOf(srv), '/history', 'POST', { delete: [prompt] }, 5_000, 4_096);
    this.studio(j.spot).wipe(j.run);
    j.files = undefined;
  }
  /** Stop a ComfyUI that only a guest's job started, once it has rested long enough. The owner's use of it makes it theirs. */
  private async rest(place: string, at: { spot: GuestSpot; since: number }, now: number): Promise<void> {
    const t = at.spot.host.target(), gen = this.o.generate();
    const theirs = at.spot.owner.preparing || ('profile' in t && gen.studioRuns().some((r) => r.profile === t.profile && Date.parse(r.startedAt) >= at.since - 1)) || ('profile' in t && !!gen.busyWith(t.profile) && !gen.busyWith(t.profile)!.guest);
    if (theirs || (t.kind !== 'running' && t.kind !== 'starting')) { this.ours.delete(place); return; }
    if (now - at.since < (this.o.idleMs ?? IDLE_MS) || [...this.jobs.values()].some((j) => j.spot.place === place && (j.state === 'waiting' || j.state === 'making'))) return;
    this.ours.delete(place);
    await at.spot.stop().catch(() => undefined);
  }
  shutdown(): void { clearInterval(this.timer); this.timer = undefined; for (const s of this.studios.values()) s.shutdown(); this.jobs.clear(); }
}

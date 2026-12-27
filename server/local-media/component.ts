import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { writeFileDurable } from '../lib/durable-write.js';
import { recordText } from '../agents/managed/record-text.js';
import { mediaRunOf, ownMediaRun } from '../local/agent-tools-common.js';
import { sharedProjectOf } from './agent-tools.js';
import { studioShare } from './share.js';
import { COMPONENT_ID_RE, COMPONENT_SESSION_RE, type ComponentRecord, type ComponentSource, type ComponentView } from '../../shared/components.js';
import { STUDIO_EVIDENCE_BYTES, STUDIO_RESULT_TYPE, fitStudioBody, type StudioResultBody } from '../../shared/components-studio.js';
import { studioValues, type Recipe, type StudioValues } from '../../shared/local-media-recipes.js';
import { NO_COMFY_TEXT, plainFailure, type StudioCreateInput, type StudioItem, type StudioReport, type StudioResultLive, type StudioRunEvidence } from '../../shared/local-media-studio.js';
import type { ComponentActionPort, ComponentActionResult, ComponentKept, ComponentPrecheck, ComponentPress, ComponentSnapshot } from '../agents/managed/component-actions.js';

/**
 * The Creative Studio result, the Studio side (Phase 2, component 2, 2026-11-25; docs/COMPONENTS.md "Phase 2",
 * docs/LOCAL-MEDIA.md "The Creative Studio result card"): the card a Studio run gets in a conversation, kept current by
 * Creative Studio and acted on through the managed service's action port.
 *
 * - Which runs get one (the owner's decision, 2026-11-25): a run an agent's media_create started, in that agent's
 *   conversation and turn, and a run a Make again on a card started, in the same conversation (source person). A run the
 *   person starts in Creative Studio itself never places a card: cards are placed only from those two paths.
 * - A press acts on the run its own record names (review M2): the record lives in that conversation's folder and only the
 *   service writes it, so it is the proof. The bounded map of which agent started which run (mediaRunOf, the newest 200)
 *   still decides what an agent's own tools may follow; it is never asked for a card.
 * - Which conversation a run's end goes to: the open cards (placed, not yet ended) are kept in
 *   data/local-media/studio-cards.json, written when a card is placed and when it ends, so the start pass reads only those
 *   (one record each), never every conversation's components; mediaRunOf is a second way in. If that file cannot be written,
 *   a card whose run ended while Lattice Aspect was down keeps reading "being made" until it is pressed or the run is made
 *   again (said in docs/COMPONENTS.md).
 * - Its body is the run as Creative Studio draws it (studioBodyOf). When the run ends, the evidence snapshot is written first
 *   (studioEvidenceOf: the run's words, values, settings, times, how it ended and where its files are; never a picture), then
 *   the revision with `ended`. Three ways a run is seen to end: the run store's onFinished; an attempt that ended before
 *   ComfyUI had it (it never reaches the run store, so it is watched: check(), a light look at that attempt every 2 seconds
 *   for as long as that attempt is being got ready, never ended by the clock; the timer stops when the service seals or
 *   closes); and the pass at the module's start (startPass) for open cards
 *   whose run ended while Lattice Aspect was not watching. Each writes records and sends nothing.
 * - How a run in flight at a restart ends (traced 2026-11-25): a run ComfyUI had is recorded failed by the run store when it
 *   loads ("Lattice Aspect ended while it ran, and ComfyUI with it…", generate.ts load), before any listener is attached, so
 *   onFinished never hears it; one ended at quit is recorded failed by MediaGenerate.shutdown, whose onFinished may find the
 *   managed service already sealed. An attempt not yet sent ends in memory only (MediaStudio.shutdown), so after a restart
 *   Creative Studio has no run of that id at all. The start pass completes each: from the stored record when there is one,
 *   else as never sent.
 * - The port (make-again, cancel, share), every argument from the record and its evidence. Make again starts a generation
 *   from the card only while ComfyUI already runs, the recipe's files are listed ready and nothing is being made (the owner's
 *   decision, 2026-11-25): anything that would start ComfyUI or download a file is refused with a sentence saying to open
 *   Creative Studio, where Create does it. The check and Create's own run in the same tick, so ComfyUI cannot stop between
 *   them and make Create start it.
 */

export const STUDIO_EVIDENCE_KIND = 'studio-run';
const ENDED = new Set<StudioItem['state']>(['done', 'failed', 'stopped']);
const MAKING = new Set<StudioItem['state']>(['preparing', 'running']);
const WATCH_MS = 2_000;
/** The open cards kept in studio-cards.json at most (oldest first out): many more than are ever being made at once. */
const OPEN_MAX = 2_000;
/** Room left under the type's cap for what the service's cleaning may add ("[redacted]"). */
const EVIDENCE_ROOM = 512;
const NO_EVIDENCE = 'No kept record of this result could be saved: it was too large.';
const GONE = 'Creative Studio no longer has this run, so how it ended is not known.';
const DOOR = 'Share to a project in Lattice Aspect on the PC, because it changes who sees your work. Through remote access you can see what is shared.';
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const refuse = (error: Error, body?: unknown): ComponentPrecheck => ({ ok: false, error, ...(body !== undefined ? { body } : {}) });

/** A card's body from the run as Creative Studio draws it, cut to the body's lengths. */
export function studioBodyOf(item: StudioItem, madeBy: StudioResultBody['madeBy'], notice?: string): StudioResultBody {
  const file = item.files.find((f) => f.kind !== 'other' && f.path);
  const ended: StudioResultBody['ended'] = ENDED.has(item.state) ? {
    state: item.state as 'done' | 'failed' | 'stopped', endedAt: item.endedAt ?? new Date().toISOString(), ...(item.seconds !== undefined ? { seconds: item.seconds } : {}),
    ...(item.state === 'failed' ? { failure: plainFailure(item.failure).headline } : item.state === 'stopped' && item.detail ? { failure: item.detail } : {}),
    ...(item.profileName ? { profileName: item.profileName } : {}), ...(file?.path ? { path: file.path } : {}),
  } : undefined;
  return fitStudioBody({ runId: item.id, recipe: item.recipe, recipeName: item.recipeName || item.recipe, kind: item.kind, requestedAt: item.requestedAt, prompt: item.prompt, settings: item.shown.map((s) => ({ label: s.label, value: s.value })), madeBy, ...(ended ? { ended } : {}), ...(notice ? { notice } : {}) });
}

/**
 * A run's kept record, at most `cap` bytes: the prompt to 6,000 characters and ComfyUI's words to 1,500; when that is too
 * large, the long texts are cut further and `cut` is set; when even that is, none (undefined).
 */
export function studioEvidenceOf(item: StudioItem, cap = STUDIO_EVIDENCE_BYTES): StudioRunEvidence | undefined {
  const failed = item.state === 'failed' ? plainFailure(item.failure) : undefined;
  // the service cleans every string it keeps (record-text.ts): words it would change are not the run's own any more
  const rewritten = [item.prompt, ...Object.values(item.values)].some((v) => typeof v === 'string' && recordText(v) !== v);
  const make = (text: number, own: number, shorten: boolean): StudioRunEvidence => {
    const values: StudioValues = Object.fromEntries(Object.entries(item.values).map(([k, v]) => [k, typeof v === 'string' ? cut(v, text) : v]));
    const shortened = shorten || Object.values(item.values).some((v) => typeof v === 'string' && v.length > text);
    return {
      runId: item.id, recipe: item.recipe, recipeName: item.recipeName, kind: item.kind, prompt: cut(item.prompt, text), values, shown: item.shown.map((s) => ({ ...s })),
      ...(item.picture ? { pictureStrength: item.picture.strength } : {}), requestedAt: item.requestedAt,
      ...(item.startedAt ? { startedAt: item.startedAt } : {}), ...(item.endedAt ? { endedAt: item.endedAt } : {}), ...(item.seconds !== undefined ? { seconds: item.seconds } : {}), ...(item.profileName ? { profileName: item.profileName } : {}),
      state: item.state, ...(failed ? { failure: failed.headline, ...(failed.advice ? { advice: failed.advice } : {}), ...(failed.own ? { comfyui: cut(failed.own, own) } : {}) } : item.detail ? { failure: cut(item.detail, 600) } : {}),
      files: item.files.slice(0, 32).map((f, index) => ({ index, kind: f.kind, filename: f.filename, ...(f.path ? { path: f.path } : {}) })),
      ...(shortened ? { cut: true as const } : {}), ...(rewritten ? { rewritten: true as const } : {}),
    };
  };
  const fits = (e: StudioRunEvidence) => Buffer.byteLength(JSON.stringify(e)) <= cap - EVIDENCE_ROOM;
  for (const e of [make(6_000, 1_500, false), make(1_000, 300, true)]) if (fits(e)) return e;
  return undefined;
}

/** Why Make again cannot start now from what Creative Studio says (pause, ComfyUI, the recipe's files, a run in hand). */
function liveRefusal(ctx: AppContext, recipe: Recipe, report: StudioReport): { error: Error; openStudio: boolean } | undefined {
  const held = ctx.pause.holding();
  if (held) return { error: coded(`${held} Nothing was started.`, 'PAUSED'), openStudio: false };
  const c = report.comfy, name = c.profile ?? 'ComfyUI';
  if (c.state === 'none') return { error: coded(c.detail ?? NO_COMFY_TEXT, 'CONFLICT'), openStudio: true };
  if (c.state === 'starting') return { error: coded(`${name} is starting. Click Make again once it runs.`, 'CONFLICT'), openStudio: false };
  if (c.state === 'stopping') return { error: coded(`${name} is stopping. Make again on the card does not start it again: open Creative Studio, where Create starts it.`, 'CONFLICT'), openStudio: true };
  if (c.state !== 'running') return { error: coded(`${name} is not running, and Make again on the card does not start it. Open Creative Studio: its Create starts ComfyUI first.`, 'CONFLICT'), openStudio: true };
  const view = report.recipes.find((v) => v.recipe.id === recipe.id);
  if (view?.readiness === 'missing') return { error: coded(`${name} does not have every file ${recipe.model} needs (${view.missing.slice(0, 4).join(', ')}${view.missing.length > 4 ? ', …' : ''}). Make again on the card downloads nothing: open Creative Studio, where you can download them.`, 'CONFLICT'), openStudio: true };
  if (view?.readiness !== 'ready') {
    const problem = view?.fileCheckProblem ? ` ${view.fileCheckProblem}` : '';
    return { error: coded(`${name} has not said that it has every file ${recipe.model} needs, so Make again on the card does not send it.${problem} Open Creative Studio and choose Check again to refresh the list.`, 'CONFLICT'), openStudio: true };
  }
  if (report.current && MAKING.has(report.current.state)) return { error: coded('Creative Studio is already making something. Wait for it to finish, or cancel it.', 'CONFLICT'), openStudio: false };
  return undefined;
}

interface OpenCard { runId: string; sessionId: string; componentId: string }

export class StudioCards {
  private readonly watched = new Set<string>();
  private timer?: NodeJS.Timeout;
  /** The open cards (placed, no `ended` yet), by sessionId:componentId, as studio-cards.json keeps them. */
  private open?: Map<string, OpenCard>;
  /** Why studio-cards.json could not be written, when it could not (shown nowhere else; a test reads it). */
  problem?: string;

  constructor(private readonly ctx: AppContext, private readonly opts: { watchMs?: number; now?: () => number } = {}) {}

  private now() { return this.opts.now?.() ?? Date.now(); }
  private dataDir() { return this.ctx.config.dataDir; }
  private openFile() { return path.join(this.dataDir(), 'local-media', 'studio-cards.json'); }

  /** The open cards, read once from studio-cards.json (an entry not of its form is left out). */
  private opened(): Map<string, OpenCard> {
    if (this.open) return this.open;
    const open = new Map<string, OpenCard>();
    try {
      const v = JSON.parse(fs.readFileSync(this.openFile(), 'utf8')) as { version?: unknown; open?: unknown };
      if (v?.version === 1 && Array.isArray(v.open)) for (const e of v.open.slice(-OPEN_MAX) as Array<Partial<OpenCard>>) {
        if (typeof e?.runId === 'string' && /^[a-f0-9]{8}$/.test(e.runId) && typeof e.sessionId === 'string' && COMPONENT_SESSION_RE.test(e.sessionId) && typeof e.componentId === 'string' && COMPONENT_ID_RE.test(e.componentId)) open.set(`${e.sessionId}:${e.componentId}`, { runId: e.runId, sessionId: e.sessionId, componentId: e.componentId });
      }
    } catch { /* none yet, or unreadable: no open cards known */ }
    this.open = open;
    return open;
  }
  private saveOpen(): void {
    const open = this.opened();
    while (open.size > OPEN_MAX) open.delete(open.keys().next().value!);
    try { writeFileDurable(this.openFile(), JSON.stringify({ version: 1, open: [...open.values()] })); this.problem = undefined; } catch (error) { this.problem = String((error as Error).message).slice(0, 300); }
  }
  private noteOpen(card: OpenCard): void { this.opened().set(`${card.sessionId}:${card.componentId}`, card); this.saveOpen(); }
  private noteEnded(sessionId: string, componentId: string): void { if (this.opened().delete(`${sessionId}:${componentId}`)) this.saveOpen(); }

  /** The Studio result cards of a run in one conversation, as stored. */
  cardsOf(sessionId: string, runId: string): ComponentRecord[] {
    const managed = this.ctx.agents.managed;
    if (!managed) return [];
    let held: ReturnType<typeof managed.componentStore.list> = [];
    try { held = managed.componentStore.list(sessionId); } catch { held = []; }
    return held.flatMap((c) => (c.drawable && c.record.type === STUDIO_RESULT_TYPE && (c.record.body as StudioResultBody).runId === runId ? [c.record] : []));
  }

  /**
   * A card for a run in a conversation: from an agent's turn (media_create) or, without a turn, the service's with `source`
   * (person for a Make again). The run is read again as it is now; one that already ended keeps its snapshot from the start.
   * Throws the service's refusal (its caps, the journal sealed) with nothing stored.
   */
  place(input: { sessionId: string; item: StudioItem; madeBy: StudioResultBody['madeBy']; turn?: { actionId: string; callId: string; tool: string; nativeTurnId?: string }; source?: ComponentSource }): ComponentView {
    const managed = this.ctx.agents.managed;
    if (!managed) throw coded('Agents are not available in this service.', 'UNAVAILABLE');
    const item = this.ctx.localMedia?.studio.item(input.item.id) ?? input.item;
    const ended = ENDED.has(item.state), evidence = ended ? studioEvidenceOf(item) : undefined;
    const view = managed.placeComponent({ sessionId: input.sessionId, type: STUDIO_RESULT_TYPE, body: studioBodyOf(item, input.madeBy, ended && !evidence ? NO_EVIDENCE : undefined), ...(input.turn ? { turn: input.turn } : {}), ...(input.source ? { source: input.source } : {}), ...(evidence ? { evidence: { kind: STUDIO_EVIDENCE_KIND, value: evidence } } : {}) });
    if (!ended) { this.noteOpen({ runId: item.id, sessionId: input.sessionId, componentId: view.id }); this.watch(item.id); }
    return view;
  }

  /** A run ended: each open card of it (found among the open cards kept, else in the conversation whose agent started it),
   * still without `ended`, gets it (snapshot first). */
  ended(runId: string, item?: StudioItem): number {
    const sessions = new Set([...this.opened().values()].filter((c) => c.runId === runId).map((c) => c.sessionId));
    const owner = mediaRunOf(this.dataDir(), runId);
    if (owner) sessions.add(owner);
    const now = item ?? this.ctx.localMedia?.studio.item(runId);
    let n = 0;
    for (const sessionId of sessions) for (const r of this.cardsOf(sessionId, runId)) { try { if (this.complete(r, now)) n++; } catch { /* the start pass completes it later */ } }
    return n;
  }

  /** One card's run-end revision; false when there is nothing to write (it has ended already, or its run is still being made). */
  private complete(r: ComponentRecord, item: StudioItem | undefined): boolean {
    const managed = this.ctx.agents.managed, body = r.body as StudioResultBody;
    if (!managed) return false;
    if (r.state !== 'open' || body.ended) { this.noteEnded(r.sessionId, r.id); return false; }
    if (item && !ENDED.has(item.state)) return false;
    if (!item) {
      // Creative Studio has no run of that id (pruned from its newest 200, removed, or an attempt that ended with the app):
      // what is true is said, from the kept record when the card has one
      const kept = this.keptOf(r);
      const ended: NonNullable<StudioResultBody['ended']> = kept && ENDED.has(kept.state)
        ? { state: kept.state as 'done' | 'failed' | 'stopped', endedAt: kept.endedAt ?? new Date(this.now()).toISOString(), ...(kept.seconds !== undefined ? { seconds: kept.seconds } : {}), ...(kept.failure ? { failure: kept.failure } : {}), ...(kept.profileName ? { profileName: kept.profileName } : {}), ...(kept.files.find((f) => f.kind !== 'other' && f.path)?.path ? { path: kept.files.find((f) => f.kind !== 'other' && f.path)!.path! } : {}) }
        : { state: 'failed', endedAt: new Date(this.now()).toISOString(), failure: GONE };
      managed.reviseComponent({ sessionId: r.sessionId, componentId: r.id, rev: r.rev, body: fitStudioBody({ ...body, ended }) });
      this.noteEnded(r.sessionId, r.id);
      return true;
    }
    const evidence = (r.evidence?.length ?? 0) < 2 ? studioEvidenceOf(item) : undefined;
    managed.reviseComponent({ sessionId: r.sessionId, componentId: r.id, rev: r.rev, body: studioBodyOf(item, body.madeBy, evidence ? body.notice : NO_EVIDENCE), ...(evidence ? { evidence: { kind: STUDIO_EVIDENCE_KIND, value: evidence } } : {}) });
    this.noteEnded(r.sessionId, r.id);
    return true;
  }

  /** A card's newest kept record that reads whole, or undefined. */
  private keptOf(r: ComponentRecord): StudioRunEvidence | undefined {
    for (const e of [...(r.evidence ?? [])].reverse()) {
      try { const v = this.ctx.agents.managed?.componentEvidence(r.sessionId, r.id, Number(e.id.slice(1))).value as StudioRunEvidence | undefined; if (v && typeof v === 'object' && Array.isArray(v.files)) return v; } catch { /* the older one, if any */ }
    }
    return undefined;
  }

  /** An attempt being got ready: looked at until ComfyUI has it (the run store then says when it ends) or it ended before. */
  private watch(runId: string): void {
    this.watched.add(runId);
    if (!this.timer) { this.timer = setInterval(() => this.check(), this.opts.watchMs ?? WATCH_MS); this.timer.unref?.(); }
  }

  /**
   * One look at each watched attempt (the timer's; tests call it): kept for as long as that attempt is being got ready, never
   * dropped by the clock (the owner's rule: nothing that waits expires by time). The timer stops when the managed service
   * seals or closes, or when nothing is watched.
   */
  check(): void {
    if (this.ctx.agents.managed?.availability()) { this.watched.clear(); this.stop(); return; }
    const studio = this.ctx.localMedia?.studio;
    for (const id of [...this.watched]) {
      const item = studio?.item(id);
      if (item && item.state === 'preparing') continue;
      this.watched.delete(id);
      if (item && ENDED.has(item.state)) this.ended(id, item);
    }
    if (!this.watched.size) this.stop();
  }

  /** Whether attempts are being watched (tests). */
  watching(): number { return this.watched.size; }

  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = undefined; } }

  /**
   * At the module's start: each open card kept in studio-cards.json (bounded: OPEN_MAX, and in practice the few being made
   * when Lattice Aspect stopped) whose run is not being made now gets its run-end revision, from the stored run, or, when
   * Creative Studio has no run of that id, from its kept record or saying that. It reads one conversation's components for
   * each such card, never every conversation's. Writes records, sends nothing.
   */
  startPass(): number {
    const managed = this.ctx.agents.managed, studio = this.ctx.localMedia?.studio;
    if (!managed || !studio) return 0;
    let n = 0;
    for (const card of [...this.opened().values()]) {
      let stored: ReturnType<typeof managed.componentStore.get>;
      try { stored = managed.componentStore.get(card.sessionId, card.componentId); } catch { stored = undefined; }
      if (!stored?.drawable || stored.record.type !== STUDIO_RESULT_TYPE) { this.noteEnded(card.sessionId, card.componentId); continue; }
      const item = studio.item((stored.record.body as StudioResultBody).runId);
      if (item && MAKING.has(item.state)) continue;
      try { if (this.complete(stored.record, item)) n++; } catch { /* left for the next start */ }
    }
    return n;
  }

  // ------------------------------------------------------------------------------------------------ the card's read

  /**
   * GET /api/local-media/studio/results/:id: the run now, the ComfyUI, its recipe's files, whether Make again would go, and
   * whether Share can be offered for the card's conversation (sessionId) from where the request came (door).
   */
  live(runId: string, recipeId?: string, from: { sessionId?: string; door?: boolean } = {}): StudioResultLive {
    const media = this.ctx.localMedia;
    if (!media) throw this.ctx.modules.offError('local-media');
    const item = media.studio.item(runId), report = media.studio.report();
    const recipe = media.studio.recipeOf(item?.recipe ?? recipeId);
    const view = recipe ? report.recipes.find((v) => v.recipe.id === recipe.id) : undefined;
    const no = recipe ? liveRefusal(this.ctx, recipe, report) : { error: coded('That model is not in Creative Studio any more, so this cannot be made again.', 'CONFLICT'), openStudio: false };
    return { ...(item ? { item } : {}), comfy: report.comfy, recipeReady: view?.readiness === 'ready', again: no ? { ok: false, why: no.error.message, openStudio: no.openStudio } : { ok: true }, share: this.shareOffer(from) };
  }

  /** Whether Share can be offered: the conversation's project is a shared project here that takes files, and not the remote door. */
  private shareOffer(from: { sessionId?: string; door?: boolean }): StudioResultLive['share'] {
    if (from.door) return { ok: false, why: DOOR };
    let session;
    try { session = from.sessionId ? this.ctx.agents.managed?.get(from.sessionId) : undefined; } catch { session = undefined; }
    const projectId = session ? sharedProjectOf(this.ctx, session) : undefined;
    if (!projectId) return { ok: false, why: 'This conversation\'s project is not a shared project on this PC.' };
    let choice: { name: string; canShare: boolean; why?: string } | undefined;
    try { choice = studioShare(this.ctx).report().projects.find((p) => p.projectId === projectId); } catch { choice = undefined; }
    if (!choice) return { ok: false, why: 'This conversation\'s shared project is not open on this PC now.' };
    return choice.canShare ? { ok: true, project: choice.name } : { ok: false, why: choice.why ?? 'That shared project does not take files from here.' };
  }

  // ------------------------------------------------------------------------------------------------ the port

  readonly port: ComponentActionPort = {
    precheck: (p) => this.precheck(p),
    run: (p) => this.run(p),
    live: (record) => this.liveSnapshot(record),
  };

  private liveSnapshot(record: ComponentRecord): ComponentSnapshot | undefined {
    const item = this.ctx.localMedia?.studio.item((record.body as StudioResultBody).runId);
    const e = item && ENDED.has(item.state) ? studioEvidenceOf(item) : undefined;
    return e ? { kind: STUDIO_EVIDENCE_KIND, value: e } : undefined;
  }

  private precheck(p: ComponentPress): ComponentPrecheck {
    const media = this.ctx.localMedia;
    if (!media) return refuse(this.ctx.modules.offError('local-media'));
    const body = p.record.body as StudioResultBody;
    // the press acts on the run its own record names (review M2): only the service writes that record, in this conversation
    if (p.action === 'make-again') { const a = this.again(p.record, p.kept); return a.ok ? { ok: true } : refuse(a.error, a.body); }
    if (p.action === 'cancel') {
      const item = media.studio.item(body.runId);
      return item && MAKING.has(item.state) ? { ok: true } : refuse(coded('It has already ended, so there is nothing to cancel.', 'CONFLICT'));
    }
    if (p.action === 'share') {
      const share = this.shareTo(p);
      if ('error' in share) return refuse(share.error);
      try { media.studio.fileOnDisk(body.runId); } catch (error) { return refuse(error as Error); }
      return { ok: true };
    }
    return refuse(coded('A Creative Studio result has no such action.', 'BAD_REQUEST'));
  }

  /** Share's project: the conversation's shared project, never through the remote door. */
  private shareTo(p: ComponentPress): { projectId: string } | { error: Error } {
    if (p.place.door) return { error: coded(DOOR, 'FORBIDDEN') };
    let session;
    try { session = this.ctx.agents.managed?.get(p.record.sessionId); } catch { session = undefined; }
    const projectId = session ? sharedProjectOf(this.ctx, session) : undefined;
    return projectId ? { projectId } : { error: coded('This conversation\'s project is not a shared project on this PC, so there is nowhere to share it. Nothing was shared.', 'FORBIDDEN') };
  }

  /**
   * Make again's request from the record: its recipe, its values from the run (or its kept record once Creative Studio no
   * longer has it) with a new seed, and its starting picture when the run had one; or why not, with what changed for the card.
   */
  private again(record: ComponentRecord, kept: ComponentKept): { ok: true; request: StudioCreateInput } | { ok: false; error: Error; body?: StudioResultBody } {
    const media = this.ctx.localMedia!, body = record.body as StudioResultBody;
    const notice = (words: string, code: string) => ({ ok: false as const, error: coded(words, code), body: { ...body, notice: words } });
    const recipe = media.studio.recipeOf(body.recipe);
    if (!recipe) return notice(`The model ${body.recipeName} is not in Creative Studio any more, so this cannot be made again.`, 'CONFLICT');
    const item = media.studio.item(body.runId);
    let values: StudioValues, picture: { strength: number } | undefined;
    if (item) {
      values = item.values;
      if (item.picture) {
        if (item.state !== 'done') return { ok: false, error: coded('Its starting picture is kept only with a finished result. Open Creative Studio to choose a picture again.', 'CONFLICT') };
        picture = { strength: item.picture.strength };
      }
    } else {
      const e = kept()?.value as Partial<StudioRunEvidence> | undefined;
      if (!e || typeof e !== 'object' || !e.values || typeof e.values !== 'object') return { ok: false, error: coded('Creative Studio no longer has this run, and its kept record could not be read, so it cannot be made again from the card. Open Creative Studio to make it anew.', 'CONFLICT') };
      if (e.cut || e.rewritten) return { ok: false, error: coded(`The kept record of this result holds ${e.cut ? 'shortened' : 'changed'} words (${e.cut ? 'it was too long to keep whole' : 'something in them looked like a secret and was hidden'}), so it is not made again from the card. Open Creative Studio to make it anew.`, 'CONFLICT') };
      if (e.pictureStrength !== undefined) return { ok: false, error: coded('Creative Studio no longer has this run, and its starting picture went with it. Open Creative Studio to choose a picture again.', 'CONFLICT') };
      values = e.values;
    }
    const fresh: StudioValues = { ...values };
    for (const c of recipe.controls) if (c.kind === 'seed') delete fresh[c.id];
    const checked = studioValues(recipe, fresh);
    if ('problem' in checked) return notice(`The settings of this result are not ones ${recipe.name} takes now: ${checked.problem}`, 'CONFLICT');
    const no = liveRefusal(this.ctx, recipe, media.studio.report());
    if (no) return { ok: false, error: no.error };
    return { ok: true, request: { recipe: recipe.id, values: checked.values, ...(picture ? { picture: { reuse: body.runId }, strength: picture.strength } : {}) } };
  }

  private async run(p: ComponentPress): Promise<ComponentActionResult> {
    const media = this.ctx.localMedia;
    if (!media) return { status: 'refused', reason: this.ctx.modules.offError('local-media').message };
    const body = p.record.body as StudioResultBody;
    if (p.action === 'make-again') {
      // the checks and Create in one tick: Create reads ComfyUI's state before its first wait, as the check just did
      const a = this.again(p.record, p.kept);
      if (!a.ok) return { status: 'refused', reason: a.error.message };
      const created = await media.studio.create(a.request);
      // once Create has a run, the press is done with that run whatever else fails (review L5); what failed is noted
      const problems: string[] = [];
      try { ownMediaRun(this.dataDir(), created.id, p.record.sessionId); } catch (error) { problems.push(`its owner was not noted (${String((error as Error)?.message).slice(0, 100)})`); }
      let componentId: string | undefined;
      try { componentId = this.place({ sessionId: p.record.sessionId, item: created, madeBy: { by: 'again', from: p.record.id }, source: 'person' }).id; } catch (error) { problems.push(`its card was not shown (${String((error as Error)?.message).slice(0, 120)})`); }
      return { status: 'done', outcome: { runId: created.id, ...(componentId ? { componentId } : {}), ...(problems.length ? { problem: cut(`It was started, but ${problems.join(' and ')}.`, 300) } : {}) } };
    }
    if (p.action === 'cancel') { await media.studio.cancel(body.runId); return { status: 'done', outcome: { runId: body.runId } }; }
    if (p.action === 'share') {
      const share = this.shareTo(p);
      if ('error' in share) return { status: 'refused', reason: share.error.message };
      const r = await studioShare(this.ctx).share(body.runId, { projectId: share.projectId, by: { kind: 'owner' } });
      return { status: 'done', outcome: { artifactId: r.artifactId, projectName: cut(r.projectName, 200) } };
    }
    return { status: 'refused', reason: 'A Creative Studio result has no such action.' };
  }
}

const services = new WeakMap<AppContext, StudioCards>();
/** The context's one StudioCards. */
export function studioCards(ctx: AppContext): StudioCards {
  let s = services.get(ctx);
  if (!s) { s = new StudioCards(ctx); services.set(ctx, s); }
  return s;
}

const following = new WeakSet<object>();
/** Follows the run store's ends and runs the start pass (the module's start; tests call it for a replaced service). */
export function attachStudioCards(ctx: AppContext): void {
  const gen = ctx.localMedia?.generate;
  if (!gen || following.has(gen)) return;
  following.add(gen);
  const cards = studioCards(ctx);
  gen.onFinished((r) => { if (r.studio) cards.ended(r.id); });
  try { cards.startPass(); } catch { /* the next start tries again */ }
}

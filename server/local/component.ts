import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { catalogDownload, hubDownload, hubSavedOpen, hubTarget, localDetector, localHardware } from './routes.js';
import { componentShortId, type ComponentRecord, type ComponentView } from '../../shared/components.js';
import { MODEL_ENDED_MAX, MODEL_EVIDENCE_BYTES, MODEL_EVIDENCE_KIND, MODEL_TYPES, candidateOf, fitModelBody, modelCardType, type ModelCandidate, type ModelChoiceBody, type ModelEnded, type ModelMadeBy, type ModelSource } from '../../shared/components-model.js';
import { launchChoice, type AssessmentView } from '../../shared/local-assessment-view.js';
import { downloadActive, setActive } from '../../shared/local-models.js';
import { oneClickActive, type OneClickChoice, type OneClickPlan } from '../../shared/local-oneclick.js';
import type { HubOpen } from '../../shared/local-hub-search.js';
import type { ManagedAction } from '../../shared/unified.js';
import type { ComponentActionPort, ComponentActionResult, ComponentPrecheck, ComponentPress, ComponentSnapshot } from '../agents/managed/component-actions.js';

/**
 * The model comparison card, the server side (Phase 2, component 4, 2026-11-26; docs/COMPONENTS.md "Model comparison card";
 * shared/components-model.ts is the record). Model Intelligence (Nebula's) is used unchanged: a Hugging Face candidate shows
 * what hubCompare (or hubOpened, for one) answered; a catalog model or the one-press pick shows the one-press setup's own plan
 * (OneClick.report). Its presses go through hubDownload / catalogDownload and the one-press setup's begin, each kind with what
 * is right for it, as the owner's page (ownerPage: true: the act route is his page).
 *
 * - Placement (place): a card for one to three candidates in the calling conversation and turn, with the evidence snapshot
 *   (per candidate: a Hugging Face pin, or the plan's pin), as a model-compare card (a comparison: does not wait) or a
 *   model-choice card (a download or set-up proposal: waits). Nothing is placed on a turn woken by a Watcher outside source; a
 *   graphics card that is not this PC's refuses the placement. Called by Model Intelligence's three tools (B4).
 * - The port: precheck refuses with nothing recorded (module off, paused, a download, set or setup running, judged
 *   differently now, the file on this PC already, not enough free space, a window to pick first); run downloads or sets up
 *   with every argument from the record, the window only as the press's checked option. The window rule holds from every
 *   caller because the one-press setup enforces it: a tight window passes only as the owner's page's own pick, a window that
 *   does not fit is refused whoever asks.
 *
 * Two seams take Model Intelligence's interfaces (for-nebula-interfaces.md; connected in defaultModelCardDeps), never worked around:
 * - hubSavedOpen (B1): a press on a Hugging Face candidate is judged again only from the kept reading, never online. Without
 *   the read every such press is refused as out of date (MODEL_NO_SAVED_READ); with no kept copy, refused (MODEL_NO_KEPT_READING).
 * - onSetFinished / onRunFinished (B3): how a job a press started ended. Until a hook says so, the card says the job was
 *   started and where to see it, never that it finished.
 */

/** A strict saved-only read (Model Intelligence's hubSavedOpen, B1): only the kept copy, never the network; null with none. */
export type ModelSavedRead = (repo: string, opts: { options?: { card?: string; choice?: string } }) => Promise<{ opened: HubOpen; assessment: AssessmentView } | null>;
/** A download set's end (B3, ModelLibrary.onSetFinished). */
export interface ModelSetFinished { id: string; state: string; repo: string; revision: string; detail?: string }
/** A one-press set-up's end (B3, OneClickSetup.onRunFinished). */
export interface ModelRunFinished { id: string; state: string; model: { id: string; name: string }; window?: number; detail?: string }

/** What the card uses of Model Intelligence and the local services, each through ctx by default (tests stand in for them). */
export interface ModelCardDeps {
  /** Seam 1: one repository judged from the kept reading alone, for the graphics card asked for. Absent (until B1 is merged):
   * a Hugging Face press is refused as out of date. Never replaced by a read that may go online. */
  hubSavedOpen?: ModelSavedRead;
  /** The one-press setup's plan for a catalog model or its own pick, on the card asked for, as an agent's (no tight window). */
  plan(choice: { model?: string; card?: string }): Promise<OneClickPlan>;
  download(ref: { repo: string; revision: string; choice: string }): Promise<{ id: string }>;
  catalogDownload(id: string): Promise<{ id: string }>;
  setup(args: OneClickChoice): Promise<{ id: string }>;
  freeSpace(): Promise<{ drive: string; freeBytes: number | null }>;
  /** Why nothing may start now because a download, set or setup runs; undefined when none does. */
  busy(): string | undefined;
  paused(): string | undefined;
  /** Local models is on and its services are here. */
  on(): boolean;
  /** Seam 2: subscribe to how download sets and one-press set-ups end (each answers its unsubscribe). Absent (until B3 is
   * merged): the card never says a job finished. */
  onSetFinished?(fn: (e: ModelSetFinished) => void): () => void;
  onRunFinished?(fn: (e: ModelRunFinished) => void): () => void;
  /** Optional local-only warm-up when hardware or backend detection has not been read yet in this process (zero network). */
  prepare?(): Promise<void>;
}

export function defaultModelCardDeps(ctx: AppContext): ModelCardDeps {
  const oneClick = () => { if (!ctx.localOneClick) throw coded('The one-click setup is not available in this service.', 'UNAVAILABLE'); return ctx.localOneClick; };
  return {
    // seam 1, Model Intelligence's strict saved-only read (routes.ts, B1): the kept copy alone, ownerPage false, never online
    hubSavedOpen: (repo, opts) => hubSavedOpen(ctx, repo, opts),
    // seam 2, its end hooks (models.ts and oneclick.ts, B3); with the service absent there is nothing to hear, so no end is said
    onSetFinished: (fn) => ctx.localModels?.onSetFinished?.(fn) ?? (() => {}),
    onRunFinished: (fn) => ctx.localOneClick?.onRunFinished?.(fn) ?? (() => {}),
    plan: async (choice) => (await oneClick().report({ ...choice, another: true }, undefined, { ownerPage: false })).plan,
    download: (ref) => hubDownload(ctx, ref, { ownerPage: true }),
    catalogDownload: (id) => catalogDownload(ctx, id, { ownerPage: true }),
    setup: (args) => oneClick().begin(args, { ownerPage: true }),
    freeSpace: () => hubTarget(ctx),
    busy: () => {
      const lib = ctx.localModels;
      if (lib && (downloadActive(lib.download()) || setActive(lib.setView()))) return 'A model download is running. One at a time: press again once it ends.';
      if (oneClickActive(ctx.localOneClick?.view())) return 'A setup is already running. One at a time: press again once it ends.';
      return undefined;
    },
    paused: () => ctx.pause.holding(),
    on: () => !!ctx.localModels && !!ctx.localOneClick,
    prepare: async () => {
      if (ctx.pause.holding()) return;
      const reads: Promise<unknown>[] = [];
      if (!localHardware(ctx).latest()) reads.push(localHardware(ctx).read(false));
      if (!localDetector(ctx).latest()) reads.push(localDetector(ctx).check(false));
      if (!reads.length) return;
      let t: NodeJS.Timeout | undefined;
      try { await Promise.race([Promise.allSettled(reads), new Promise<void>((r) => { t = setTimeout(r, 8_000); })]); }
      finally { if (t) clearTimeout(t); }
    },
  };
}

/** One candidate as Model Intelligence answered it: a CompareItemView from hubCompare, or { rank: 1, opened, assessment } from hubOpened. */
export interface ModelCardItem { rank: number; opened?: HubOpen; assessment?: AssessmentView }
/** The pin the card keeps for a Hugging Face candidate (its evidence). */
export interface ModelPin {
  kind: 'hub';
  repo: string; revision: string; choice: string; card: string | null; cardId?: string | null;
  author?: string; name?: string; page?: string; licence?: string | null;
  architecture?: string | null; parameters?: number | null; contextTokens?: number | null;
  files: Array<{ path: string; bytes: number | null; sha256?: string | null }>;
  hardwareAt: string | null;
  fresh: { status: string; commit: string | null; at: string | null };
  verdict: string; says: string; detail?: string; why?: string;
  signal?: AssessmentView['signal']; style?: AssessmentView['style'];
  how?: AssessmentView['how'];
  howWell?: { kind: AssessmentView['howWell']['kind']; says: string; figure: string | null; atWindow: number | null; source: string | null; url: string | null; date: string | null; differs?: string[] };
  memory: { needGiB: number | null; freeGiB: number | null; weightsGiB?: number | null; basis: string; window: number | null; lines?: string[] };
  ladder: Array<{ tokens: number; fits: boolean; tight?: true; known: string; how?: string; needGiB?: number | null; chosen?: boolean; short?: boolean; own?: boolean }>;
  launch: AssessmentView['launch'];
  sources: Array<{ kind: string; title: string; date?: string; card?: string; source?: string; url?: string; differs?: string[]; lines?: string[] }>;
}
/** The pin the card keeps for a catalog model or the one-press pick: the plan it was judged by. */
export interface ModelPlanPin {
  kind: 'plan'; source: 'catalog' | 'pick'; model: string; name: string; fullName?: string; repo?: string;
  figure?: string; phrase?: string; engine?: string; flashAttention?: 'on' | 'off' | 'auto';
  bytes: number; missingBytes: number; present: string | null;
  window: number; windowNeedsChoice: boolean;
  windows: Array<{ tokens: number; fits: boolean; tight?: true; known: boolean; needBytes?: number | null; basis?: string; short?: boolean; own?: boolean }>;
  card: string | null; cardName: string | null;
}
export interface ModelEvidence { candidates: Array<ModelPin | ModelPlanPin> }

const GIB = 1024 ** 3;
const tokens = (n: number) => n.toLocaleString('en-US');
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const ENDED: ReadonlyArray<ModelEnded['state']> = ['done', 'failed', 'cancelled', 'stopped'];
/** The line a tool gets on a turn woken by a Watcher outside source (design §4): no card, nothing downloaded. */
export const MODEL_OUTSIDE_NO_CARD = 'Not shown: this turn was woken by an outside event; nothing was downloaded.';
/** A refusal in the tool's answer: the reason in its own words, without its full stop. */
export const modelNotShown = (reason: string): string => `Not shown to the person as a card (${cut(reason.trim().replace(/\.$/, ''), 160)}); nothing was downloaded.`;
/** The press refused while no strict saved-only read is given (seam 1's default): out of date, never a network call. */
export const MODEL_NO_SAVED_READ = (repo: string, done: string): string => `This press cannot be checked against a kept reading of ${repo} without going online, so it is treated as out of date and nothing was ${done}. Ask the agent to compare again.`;
/** The press refused when the saved-only read has no kept copy (C1). */
export const MODEL_NO_KEPT_READING = (repo: string): string => `Lattice Aspect has no kept reading of ${repo} to check this press against. Ask the agent to compare again.`;

/** Resolve the concrete graphics card id from a one-press plan when the agent named none. */
function planCardId(plan: OneClickPlan): string | undefined {
  if (plan.cardChosen) return plan.cardChosen;
  if (plan.card) {
    const match = plan.cards.find((c) => c.id === plan.card || c.name === plan.card || c.short === plan.card);
    if (match) return match.id;
  }
  if (plan.cards.length === 1) return plan.cards[0]!.id;
  return plan.card || undefined;
}

/** Whether a live reading's graphics card still matches the card pinned on the record. */
function cardMatches(stored: string, liveId: string | null | undefined, liveName: string | null | undefined, keptId?: string | null): boolean {
  if (!liveId && !liveName) return false;
  if (liveId && liveId === stored) return true;
  if (keptId && liveId && keptId !== liveId) return false;
  if (liveName && (liveName === stored || liveName.toLowerCase().includes(stored.toLowerCase()))) return true;
  return false;
}

/** The candidate a card keeps for one Hugging Face item, with the choice named (else the launch's, else Model Intelligence's
 * pick), the graphics card pinned (asked, else the judged card id), and the deployment settings shown (engine, flash attention).
 * The launch window is never a tight one; the windows never one that does not fit. */
export function candidateFrom(item: ModelCardItem, chosen?: string, card?: string): { candidate: ModelCandidate; pin: ModelPin } | undefined {
  const o = item.opened, a = item.assessment ?? (o as { assessment?: AssessmentView } | undefined)?.assessment;
  if (!o || !a) return undefined;
  const id = chosen ?? a.launch?.choice ?? a.how?.choice ?? o.pick?.id;
  const c = id ? o.choices.find((x) => x.id === id) : undefined;
  if (!c) return undefined;
  const l = a.launch && a.launch.choice === c.id ? a.launch : null;
  const rows = a.ladder.filter((r) => r.fits || r.tight), tight = rows.filter((r) => r.tight).map((r) => r.tokens);
  const launch = l && !l.needsChoice && !l.blocked && l.window && !tight.includes(l.window) && rows.some((r) => r.tokens === l.window) ? l.window : null;
  const resolvedCard = l?.cardId ?? a.how?.cardId ?? undefined;
  const pinnedCard = card ?? resolvedCard;
  const engine = [a.how?.engine, a.how?.backend].filter(Boolean).join(' · ') || undefined;
  const flashAttention = l?.flashAttention;
  const candidate: ModelCandidate = {
    source: { kind: 'hub', repo: o.repo, revision: o.sha, choice: c.id, ...(pinnedCard ? { card: pinnedCard } : {}) }, name: o.repo,
    label: c.label, rank: Math.max(1, Math.min(3, item.rank)), verdict: a.verdict, launchWindow: launch, windows: rows.map((r) => r.tokens), tight,
    ...(l?.blocked ? { blocked: l.says } : !l ? { blocked: 'Download and set up is not offered for this file here.' } : {}), ...(l?.needsChoice ? { needsChoice: true as const } : {}), ...(c.here ? { here: c.here } : {}),
    ...(engine ? { engine } : {}), ...(flashAttention ? { flashAttention } : {}),
  };
  const pin: ModelPin = {
    kind: 'hub', repo: o.repo, revision: o.sha, choice: c.id, card: pinnedCard ?? null, ...(resolvedCard ? { cardId: resolvedCard } : {}),
    ...(o.author ? { author: o.author } : {}), ...(o.name ? { name: o.name } : {}), ...(o.page ? { page: o.page } : {}), licence: o.licence ?? null,
    ...(o.stated?.architecture ? { architecture: o.stated.architecture } : {}), ...(o.stated?.parameters ? { parameters: o.stated.parameters } : {}), ...(o.max?.tokens ?? o.stated?.contextTokens ? { contextTokens: o.max?.tokens ?? o.stated?.contextTokens ?? null } : {}),
    files: c.files.map((f) => ({ path: f.path, bytes: f.bytes, ...(f.sha256 ? { sha256: f.sha256 } : {}) })), hardwareAt: o.hardwareAt,
    fresh: { status: a.fresh.status, commit: a.fresh.commit, at: a.fresh.at },
    verdict: a.verdict, says: cut(a.says, 600), ...(a.detail ? { detail: cut(a.detail, 240) } : {}), ...(a.why ? { why: cut(a.why, 400) } : {}),
    signal: a.signal, style: a.style, ...(a.how ? { how: a.how } : {}),
    ...(a.howWell ? { howWell: { kind: a.howWell.kind, says: cut(a.howWell.says, 240), figure: a.howWell.figure, atWindow: a.howWell.atWindow, source: a.howWell.source, url: a.howWell.url, date: a.howWell.date, ...(a.howWell.differs?.length ? { differs: a.howWell.differs.slice(0, 4).map((d) => cut(d, 160)) } : {}) } } : {}),
    memory: { needGiB: a.memory.needGiB, freeGiB: a.memory.freeGiB, ...(a.memory.weightsGiB !== undefined ? { weightsGiB: a.memory.weightsGiB } : {}), basis: a.memory.basis, window: a.memory.window, ...(a.memory.lines?.length ? { lines: a.memory.lines.slice(0, 6).map((x) => cut(x, 200)) } : {}) },
    ladder: a.ladder.map((r) => ({ tokens: r.tokens, fits: r.fits, ...(r.tight ? { tight: true as const } : {}), known: r.known, ...(r.how ? { how: cut(r.how, 120) } : {}), ...(r.needGiB !== undefined ? { needGiB: r.needGiB } : {}), ...(r.chosen ? { chosen: true } : {}), ...(r.short ? { short: true } : {}), ...(r.own ? { own: true } : {}) })),
    launch: l,
    sources: a.sources.map((s) => ({
      kind: s.kind, title: cut(s.title, 200), ...(s.date ? { date: s.date } : {}), ...(s.card ? { card: cut(s.card, 100) } : {}), ...(s.source ? { source: cut(s.source, 100) } : {}), ...(s.url ? { url: cut(s.url, 240) } : {}),
      ...(s.differs?.length ? { differs: s.differs.slice(0, 4).map((d) => cut(d, 160)) } : {}), ...(s.lines?.length ? { lines: s.lines.slice(0, 5).map((x) => cut(x, 220)) } : {}),
    })),
  };
  return { candidate, pin };
}

/** The candidate a card keeps for a catalog model or the one-press pick, from the one-press setup's plan (C4): its windows
 * (rows that fit or are tight), its launch window (the plan's own, never tight), what is still to fetch, whether it is here,
 * the pinned graphics card id and displayed deployment settings (engine, flash attention). */
export function planCandidate(kind: 'catalog' | 'pick', plan: OneClickPlan, card?: string, rank = 1): { candidate: ModelCandidate; pin: ModelPlanPin } | undefined {
  const m = plan.model;
  if (!m) return undefined;
  const rows = m.windows.filter((w) => w.fits || w.tight), tight = rows.filter((w) => w.tight).map((w) => w.tokens), windows = rows.map((w) => w.tokens);
  const plain = windows.filter((w) => !tight.includes(w));
  const blocked = rows.length ? undefined : 'No window fits this model on this PC.';
  const needsChoice = !blocked && (m.windowNeedsChoice || !plain.length) ? true as const : undefined;
  const pinnedCard = card ?? planCardId(plan);
  const engine = plan.engine ? (plan.engine.have ? plan.engine.label : plan.engine.name) : undefined;
  const flashAttention = m.flashAttention?.value;
  const source: ModelSource = kind === 'catalog' ? { kind: 'catalog', id: m.id, ...(pinnedCard ? { card: pinnedCard } : {}) } : { kind: 'pick', model: m.id, ...(m.present ? { present: m.present } : {}), ...(pinnedCard ? { card: pinnedCard } : {}) };
  const candidate: ModelCandidate = {
    source, name: m.name, label: m.fullName || m.name, rank: Math.max(1, Math.min(3, rank)), verdict: blocked ? 'does not fit here' : needsChoice ? 'only a tight window fits' : 'fits this PC',
    launchWindow: !needsChoice && !blocked && plain.includes(m.window) ? m.window : null, windows, tight,
    ...(blocked ? { blocked } : {}), ...(needsChoice ? { needsChoice } : {}), ...(m.present ? { here: m.present } : {}), missing: m.missingBytes,
    ...(engine ? { engine } : {}), ...(flashAttention ? { flashAttention } : {}),
  };
  const pin: ModelPlanPin = {
    kind: 'plan', source: kind, model: m.id, name: m.name, ...(m.fullName ? { fullName: m.fullName } : {}), ...(m.source ? { repo: m.source.repo } : {}),
    ...(m.figure ? { figure: cut(m.figure, 120) } : {}), ...(m.phrase ? { phrase: cut(m.phrase, 160) } : {}), ...(engine ? { engine: cut(engine, 120) } : {}), ...(flashAttention ? { flashAttention } : {}),
    bytes: m.bytes, missingBytes: m.missingBytes, present: m.present ?? null,
    window: m.window, windowNeedsChoice: !!m.windowNeedsChoice,
    windows: m.windows.map((w) => ({ tokens: w.tokens, fits: w.fits, ...(w.tight ? { tight: true as const } : {}), known: w.known, ...(w.needBytes !== undefined ? { needBytes: w.needBytes } : {}), ...(w.basis ? { basis: w.basis } : {}), ...(w.short ? { short: true } : {}), ...(w.own ? { own: true } : {}) })),
    card: pinnedCard ?? null, cardName: plan.card ?? null,
  };
  return { candidate, pin };
}

/** The evidence within the type's cap: sources, then ladders, dropped from the end until it fits; undefined when it cannot. */
function fitEvidence(e: ModelEvidence, cap = MODEL_EVIDENCE_BYTES - 512): ModelEvidence | undefined {
  const size = (x: ModelEvidence) => Buffer.byteLength(JSON.stringify(x));
  if (size(e) <= cap) return e;
  const lean: ModelEvidence = {
    candidates: e.candidates.map((p) => (p.kind === 'hub'
      ? { ...p, memory: { needGiB: p.memory.needGiB, freeGiB: p.memory.freeGiB, ...(p.memory.weightsGiB !== undefined ? { weightsGiB: p.memory.weightsGiB } : {}), basis: p.memory.basis, window: p.memory.window }, sources: p.sources.slice(0, 3).map((s) => ({ kind: s.kind, title: s.title, ...(s.date ? { date: s.date } : {}), ...(s.card ? { card: s.card } : {}) })) }
      : p)),
  };
  if (size(lean) <= cap) return lean;
  const leaner: ModelEvidence = { candidates: lean.candidates.map((p) => (p.kind === 'hub' ? { ...p, sources: [], ladder: p.ladder.filter((r) => r.fits || r.tight) } : { ...p, windows: p.windows.filter((w) => w.fits || w.tight) })) };
  return size(leaner) <= cap ? leaner : undefined;
}
/** The words for a candidate judged differently now. */
const nowWords = (n: ModelCandidate) => `Now: ${n.verdict}${n.launchWindow ? `, at ${tokens(n.launchWindow)} tokens` : n.needsChoice ? ', a window must be picked' : n.blocked ? `, ${n.blocked.replace(/\.$/, '')}` : ''}. This PC was judged again since the card was made.`;
const cardChangedWords = (card?: string | null) => `Now: runs on ${card || 'another graphics card'} instead of the card shown before. This PC was judged again since the card was made.`;
const settingsChangedWords = (n: ModelCandidate) => {
  const parts = [n.engine, n.flashAttention ? `flash attention ${n.flashAttention}` : undefined].filter(Boolean);
  return `Now: deployment settings changed${parts.length ? ` (${parts.join(', ')})` : ''}. This PC was judged again since the card was made.`;
};
const unpinnedCardWords = 'This card did not pin a graphics card when it was made. Look at the updated card before pressing.';
const fitCandidate = (c: ModelCandidate): ModelCandidate => fitModelBody({ candidates: [c], rankedBy: '', madeBy: { tool: 'compare' } }).candidates[0]!;
const reviseWithNotice = (body: ModelChoiceBody, notice: string): ModelChoiceBody => fitModelBody({ ...body, notice });
const reviseWithCandidate = (body: ModelChoiceBody, index: number, next: ModelCandidate, notice: string, nextCardName?: string | null): ModelChoiceBody => fitModelBody({
  ...body,
  ...(nextCardName && body.candidates.length === 1 ? { cardName: nextCardName } : {}),
  candidates: body.candidates.map((x, i) => (i === index ? next : x)),
  notice,
});
/** A card asked for that is not this PC's: the plan's sentence, ending with what was not done (a press) or with nothing (a
 * placement, whose line says it). */
const cardRefusal = (problem: string, done?: string) => problem.replace(/, so the card was chosen as usual\.$/, done ? `. Nothing was ${done}.` : '');

/** What the placement takes (B4, for-nebula-interfaces.md): Model Intelligence's three tools call it with this shape. */
export interface ModelPlaceInput {
  sessionId: string; action: Pick<ManagedAction, 'id' | 'key'>; callId: string; tool: string;
  madeBy: { tool: 'compare' | 'download' | 'setup'; window?: number };
  hub?: ModelCardItem[]; catalog?: string; pick?: true; card?: string; choices?: Record<string, string>;
  rankedBy: string; cardName?: string;
}

export class ModelCards {
  /** What a precheck read live for a press, by record id, for its run and its second snapshot (same press, same tick). */
  private readonly pressing = new Map<string, { assessment?: AssessmentView; evidence?: ComponentSnapshot }>();
  /** The card each job a press started belongs to, by `set:<id>` or `run:<id>`, until the end hooks say how it ended. */
  private readonly jobs = new Map<string, { sessionId: string; componentId: string }>();
  /** Ends heard before their press's run returned the job's id (a job that ended at once), at most 16. */
  private readonly early = new Map<string, ModelEnded>();
  private readonly unhook: Array<() => void> = [];

  constructor(private readonly ctx: AppContext, private readonly deps: ModelCardDeps = defaultModelCardDeps(ctx)) {
    // seam 2: only when Model Intelligence's end hooks are given; until then nothing ever says a job finished
    const set = deps.onSetFinished?.((e) => this.finished(`set:${e.id}`, e));
    const run = deps.onRunFinished?.((e) => this.finished(`run:${e.id}`, e));
    for (const off of [set, run]) if (off) this.unhook.push(off);
  }

  /** Lets go of the end hooks. */
  close(): void { for (const off of this.unhook.splice(0)) { try { off(); } catch { /* already gone */ } } }

  /**
   * A card in the calling conversation and turn (Model Intelligence's local_models_compare, local_models_download and
   * local_models_setup call this, B4): its candidates from Model Intelligence's answer (hub, each with the choice the agent
   * named) or the one-press setup's plan (catalog: that model; pick: its own pick), each with the graphics card asked for,
   * and the line the tool returns. A comparison places a model-compare card (it does not wait), a proposal a model-choice
   * card (it waits). Nothing is placed on a turn woken by a Watcher outside source; a card that is not this PC's, or a
   * refused card, leaves the tool's answer saying so. It downloads and starts nothing. Asynchronous: the plan is read.
   */
  async place(input: ModelPlaceInput): Promise<{ view?: ComponentView; line: string }> {
    let outside = false;
    try { outside = !!this.ctx.rooms?.teams.outsideWoken(input.action); } catch { outside = false; }
    if (outside) return { line: MODEL_OUTSIDE_NO_CARD };
    const managed = this.ctx.agents.managed;
    if (!managed) return { line: modelNotShown('agents are not available in this service') };
    const card = input.card?.trim() || undefined;
    const made: Array<{ candidate: ModelCandidate; pin: ModelPin | ModelPlanPin }> = [];
    let planned: OneClickPlan | undefined;
    try {
      for (const item of (input.hub ?? []).slice(0, 3)) { const m = candidateFrom(item, input.choices?.[item.opened?.repo ?? ''], card); if (m) made.push(m); }
      const asked: Array<['catalog' | 'pick', string | undefined]> = [...(input.catalog ? [['catalog', input.catalog] as ['catalog', string]] : []), ...(input.pick ? [['pick', undefined] as ['pick', undefined]] : [])];
      for (const [kind, id] of asked) {
        if (made.length >= 3) break;
        const plan = planned = await this.deps.plan({ ...(id ? { model: id } : {}), ...(card ? { card } : {}) });
        if (card && plan.cardProblem) return { line: modelNotShown(cardRefusal(plan.cardProblem)) };
        if (plan.state !== 'offer' || !plan.model) return { line: modelNotShown(plan.why ?? 'this PC has not been read yet') };
        if (kind === 'catalog' && plan.model.id !== id) return { line: modelNotShown(`${id} is not one of the models offered in one click on this PC`) };
        const m = planCandidate(kind, plan, card, made.length + 1);
        if (m) made.push(m);
      }
      // a graphics card that is not this PC's refuses the placement, never silently dropped (C5); the plan says which are
      if (card && !planned) {
        const plan = await this.deps.plan({ card });
        if (plan.cardProblem) return { line: modelNotShown(cardRefusal(plan.cardProblem)) };
      }
    } catch (error) {
      return { line: modelNotShown((error as Error).message) };
    }
    if (!made.length) return { line: 'Not shown to the person as a card: none of these could be judged for this PC; nothing was downloaded.' };
    const hubPin = made.find((m) => m.pin.kind === 'hub')?.pin as ModelPin | undefined;
    const chosenCard = planned?.cardChosen ? planned.cards.find((c) => c.id === planned!.cardChosen)?.name : undefined;
    const cardName = input.cardName ?? chosenCard ?? planned?.card ?? hubPin?.launch?.card ?? hubPin?.how?.card ?? undefined;
    const madeBy: ModelMadeBy = input.madeBy.tool === 'compare' ? { tool: 'compare' } : { tool: input.madeBy.tool, ...(input.madeBy.window !== undefined ? { window: input.madeBy.window } : {}) };
    // fitModelBody keeps the agent's window only when the card offers it plainly (never tight, never one that does not fit)
    const body = fitModelBody({ candidates: made.map((m, i) => ({ ...m.candidate, rank: i + 1 })), rankedBy: input.rankedBy, ...(cardName ? { cardName } : {}), madeBy });
    const evidence = fitEvidence({ candidates: made.map((m) => m.pin) });
    try {
      const view = managed.placeComponent({ sessionId: input.sessionId, type: modelCardType(madeBy), body, turn: { actionId: input.action.id, callId: input.callId, tool: input.tool }, ...(evidence ? { evidence: { kind: MODEL_EVIDENCE_KIND, value: evidence } } : {}) });
      return { view, line: `Shown to the person as model card ${componentShortId(view.id)}. Nothing downloads or is set up until they press it there; local_models_status shows what they started.` };
    } catch (error) {
      return { line: modelNotShown((error as Error).message) };
    }
  }

  readonly port: ComponentActionPort = {
    precheck: (p) => this.precheck(p),
    run: (p) => this.run(p),
    live: (record) => this.pressing.get(record.id)?.evidence,
  };

  private async precheck(p: ComponentPress): Promise<ComponentPrecheck> {
    this.pressing.delete(p.record.id);
    if (!this.deps.on()) return { ok: false, error: this.ctx.modules.offError('local-models') };
    const body = p.record.body as ModelChoiceBody, at = candidateOf(body, p.action);
    if (!at) return { ok: false, error: coded('That model is not one of this card\'s.', 'BAD_REQUEST') };
    const setup = p.action.startsWith('setup-'), done = setup ? 'set up' : 'downloaded';
    const held = this.deps.paused();
    if (held) return { ok: false, error: coded(`${held} Nothing was ${done}.`, 'PAUSED') };
    const busy = this.deps.busy();
    if (busy) return { ok: false, error: coded(busy, 'CONFLICT') };
    if (this.deps.prepare) await this.deps.prepare();
    return at.c.source.kind === 'hub' ? this.precheckHub(p, body, at.index, setup) : this.precheckPlan(p, body, at.index, setup);
  }

  /** A Hugging Face candidate, judged again from the kept reading alone (seam 1), never online. */
  private async precheckHub(p: ComponentPress, body: ModelChoiceBody, index: number, setup: boolean): Promise<ComponentPrecheck> {
    const c = body.candidates[index]!, s = c.source as Extract<ModelSource, { kind: 'hub' }>, done = setup ? 'set up' : 'downloaded';
    if (!this.deps.hubSavedOpen) return { ok: false, error: coded(MODEL_NO_SAVED_READ(s.repo, done), 'STALE') };
    let live: { opened: HubOpen; assessment: AssessmentView } | null;
    const savedOpts = { ...(s.card ? { card: s.card } : {}), ...(s.choice ? { choice: s.choice } : {}) };
    try { live = await this.deps.hubSavedOpen(s.repo, { options: savedOpts }); } catch (error) { return { ok: false, error: error as Error }; }
    if (!live) return { ok: false, error: coded(MODEL_NO_KEPT_READING(s.repo), 'STALE') };
    const now = candidateFrom({ rank: c.rank, opened: live.opened, assessment: live.assessment }, s.choice);
    const liveCardId = live.assessment.launch?.cardId ?? live.assessment.how?.cardId ?? undefined;
    const liveCardName = live.assessment.launch?.card ?? live.assessment.how?.card ?? undefined;
    // the commit moved on Hugging Face (or the choice is gone): Download would refuse; the card says to compare again
    if (!now || live.opened.sha !== s.revision) return { ok: false, error: coded(`${s.repo} changed on Hugging Face since this card was made. Ask the agent to compare again.`, 'STALE'), body: reviseWithNotice(body, `${s.repo} changed on Hugging Face since; ask the agent to compare again.`) };
    // hardware has not been read yet in this process (e.g. after a restart while paused): refuse without wiping the card
    if (s.card && !liveCardId && !liveCardName && live.assessment.verdict === 'unknown-missing-evidence') {
      return { ok: false, error: coded(`This PC's graphics card has not been read yet. Open Local models or press again in a moment. Nothing was ${done}.`, 'CONFLICT') };
    }
    const n = fitCandidate(now.candidate);
    // records written before GPU pinning (no stored card) fail closed: refuse STALE and revise with the pinned card
    if (!s.card && (setup || n.source.card)) {
      return { ok: false, error: coded(unpinnedCardWords, 'STALE'), body: reviseWithCandidate(body, index, { ...n, rank: c.rank }, 'Updated to pin this PC\'s graphics card. Look at the card again before pressing.', liveCardName) };
    }
    const keptPin = (p.kept()?.value as { candidates?: Array<ModelPin | ModelPlanPin> } | undefined)?.candidates?.[index];
    const keptCardId = keptPin?.kind === 'hub' && keptPin.card === s.card ? (keptPin.cardId ?? keptPin.launch?.cardId ?? keptPin.how?.cardId) : undefined;
    const cardChanged = !!s.card && !cardMatches(s.card, liveCardId, liveCardName, keptCardId);
    const settingsChanged = n.engine !== c.engine || n.flashAttention !== c.flashAttention;
    // judged differently now (a newer hardware reading, card change, engine/flash-attention drift): refused STALE, card revised
    const changed = cardChanged || settingsChanged || n.verdict !== c.verdict || n.launchWindow !== c.launchWindow || !!n.blocked !== !!c.blocked || !!n.needsChoice !== !!c.needsChoice;
    if (changed) {
      const notice = cardChanged ? cardChangedWords(liveCardName ?? liveCardId) : settingsChanged ? settingsChangedWords(n) : nowWords(n);
      return { ok: false, error: coded(`${s.repo} is judged differently on this PC now. Look at the card again before pressing.`, 'STALE'), body: reviseWithCandidate(body, index, { ...n, rank: c.rank }, notice, liveCardName) };
    }
    // on this PC already: Download is not needed, Set it up is
    if (!setup && n.here) return { ok: false, error: coded(`Already on this PC: ${n.here}. Set it up instead.`, 'STALE'), body: reviseWithCandidate(body, index, { ...c, here: n.here }, `Already on this PC: ${n.here}.`) };
    if (setup && p.option === undefined && n.needsChoice) return { ok: false, error: coded('Only a tight window fits this model here: pick the window first.', 'BAD_REQUEST') };
    if (!n.here) {
      const bytes = now.pin.files.reduce((sum, f) => sum + (f.bytes ?? 0), 0), short = await this.spaceProblem(bytes, s.repo, done);
      if (short) return { ok: false, error: short };
    }
    this.keep(p, body, index, now.pin, live.assessment);
    return { ok: true };
  }

  /** A catalog model or the one-press pick, judged again by the one-press setup's plan on the pinned graphics card. */
  private async precheckPlan(p: ComponentPress, body: ModelChoiceBody, index: number, setup: boolean): Promise<ComponentPrecheck> {
    const c = body.candidates[index]!, s = c.source as Extract<ModelSource, { kind: 'catalog' | 'pick' }>, done = setup ? 'set up' : 'downloaded';
    if (s.kind === 'pick' && !setup) return { ok: false, error: coded('The one-press pick has no Download of its own: set it up instead.', 'BAD_REQUEST') };
    let plan: OneClickPlan;
    try { plan = await this.deps.plan({ ...(s.kind === 'catalog' ? { model: s.id } : {}), ...(s.card ? { card: s.card } : {}) }); } catch (error) { return { ok: false, error: error as Error }; }
    // records written before GPU pinning (no stored card) fail closed: refuse STALE and revise with the pinned card
    if (!s.card) {
      const pinned = plan.state === 'offer' && plan.model ? planCandidate(s.kind, plan, undefined, c.rank) : undefined;
      if (setup || pinned?.candidate.source.card) {
        const nextBody = pinned
          ? reviseWithCandidate(body, index, pinned.candidate, 'Updated to pin this PC\'s graphics card. Look at the card again before pressing.', plan.card)
          : reviseWithNotice(body, unpinnedCardWords);
        return { ok: false, error: coded(unpinnedCardWords, 'STALE'), body: nextBody };
      }
    }
    if (s.card && plan.cardProblem) {
      const msg = cardRefusal(plan.cardProblem, done);
      return { ok: false, error: coded(msg, 'STALE'), body: reviseWithCandidate(body, index, { ...c, verdict: 'does not fit here', launchWindow: null, windows: [], tight: [], blocked: msg }, msg) };
    }
    if (plan.state === 'none' && s.card && plan.cards.length > 0) {
      const why = plan.why ?? `${c.name} no longer fits on the graphics card shown.`;
      return { ok: false, error: coded(`${c.name} is judged differently on this PC now. Look at the card again before pressing.`, 'STALE'), body: reviseWithCandidate(body, index, { ...c, verdict: 'does not fit here', launchWindow: null, windows: [], tight: [], blocked: why }, why) };
    }
    if (plan.state !== 'offer' || !plan.model) return { ok: false, error: coded(`${(plan.why ?? 'This PC has not been read yet.').replace(/\.$/, '')}. Nothing was ${done}.`, 'CONFLICT') };
    if (s.kind === 'catalog' && plan.model.id !== s.id) return { ok: false, error: coded(`${c.name} is not offered in one click on this PC now. Ask the agent to compare again.`, 'STALE'), body: reviseWithNotice(body, `${c.name} is not offered in one click on this PC now; ask the agent to compare again.`) };
    if (s.kind === 'pick' && plan.model.id !== s.model) return { ok: false, error: coded(`The one-press pick for this PC is now ${plan.model.name}, not ${c.name}. Ask the agent again.`, 'STALE'), body: reviseWithNotice(body, `The one-press pick for this PC is now ${plan.model.name}; ask the agent again.`) };
    const now = planCandidate(s.kind, plan, undefined, c.rank)!, n = fitCandidate(now.candidate);
    const keptPin = (p.kept()?.value as { candidates?: Array<ModelPin | ModelPlanPin> } | undefined)?.candidates?.[index];
    const keptCardId = keptPin?.kind === 'plan' && keptPin.card === s.card ? keptPin.card : undefined;
    const liveCardId = planCardId(plan);
    const cardChanged = !!s.card && !cardMatches(s.card, liveCardId, plan.card, keptCardId);
    const settingsChanged = n.engine !== c.engine || n.flashAttention !== c.flashAttention;
    // judged differently now: card, engine/flash attention, window, needs-a-choice, blocked, or (a catalog model not on this PC) what is still to fetch
    const changed = cardChanged || settingsChanged || n.launchWindow !== c.launchWindow || !!n.blocked !== !!c.blocked || !!n.needsChoice !== !!c.needsChoice || (s.kind === 'catalog' && !n.here && n.missing !== c.missing);
    if (changed) {
      const notice = cardChanged ? cardChangedWords(plan.card ?? liveCardId) : settingsChanged ? settingsChangedWords(n) : nowWords(n);
      return { ok: false, error: coded(`${c.name} is judged differently on this PC now. Look at the card again before pressing.`, 'STALE'), body: reviseWithCandidate(body, index, n, notice, plan.card) };
    }
    if (!setup && n.here) return { ok: false, error: coded(`Already on this PC: ${n.here}. Set it up instead.`, 'STALE'), body: reviseWithCandidate(body, index, { ...c, here: n.here }, `Already on this PC: ${n.here}.`) };
    if (setup && p.option === undefined && n.needsChoice) return { ok: false, error: coded('Only a tight window fits this model here: pick the window first.', 'BAD_REQUEST') };
    // free space counts what the plan still has to fetch (catalog files included)
    if (!n.here) { const short = await this.spaceProblem(plan.model.missingBytes, c.name, done); if (short) return { ok: false, error: short }; }
    this.keep(p, body, index, now.pin);
    return { ok: true };
  }

  private async spaceProblem(bytes: number, name: string, done: string): Promise<Error | undefined> {
    const space = await this.deps.freeSpace().catch(() => ({ drive: '', freeBytes: null }));
    return space.freeBytes !== null && bytes + GIB > space.freeBytes ? coded(`There is not enough free space on ${space.drive || 'the models drive'} for ${name}: it needs ${(bytes / GIB + 1).toFixed(1)} GiB with 1 GiB kept spare. Nothing was ${done}.`, 'CONFLICT') : undefined;
  }

  /** What the press was made on, for the second snapshot when it differs from the one kept (the pressed candidate's pin now). */
  private keep(p: ComponentPress, body: ModelChoiceBody, index: number, pin: ModelPin | ModelPlanPin, assessment?: AssessmentView) {
    const kept = p.kept()?.value as { candidates?: Array<ModelPin | ModelPlanPin> } | undefined;
    const pins = Array.isArray(kept?.candidates) && kept.candidates.length === body.candidates.length ? kept.candidates.map((x, i) => (i === index ? pin : x)) : [pin];
    const evidence = fitEvidence({ candidates: pins });
    this.pressing.set(p.record.id, { ...(assessment ? { assessment } : {}), ...(evidence ? { evidence: { kind: MODEL_EVIDENCE_KIND, value: evidence } } : {}) });
  }

  private async run(p: ComponentPress): Promise<ComponentActionResult> {
    const body = p.record.body as ModelChoiceBody, at = candidateOf(body, p.action), live = this.pressing.get(p.record.id);
    this.pressing.delete(p.record.id);
    if (!at) return { status: 'refused', reason: 'That model is not one of this card\'s.' };
    const s = at.c.source, card = s.card ? { card: s.card } : {}, window = p.option !== undefined ? { window: p.option } : {};
    if (p.action.startsWith('download-')) {
      if (s.kind === 'pick') return { status: 'refused', reason: 'The one-press pick has no Download of its own: set it up instead.' };
      const set = s.kind === 'hub' ? await this.deps.download({ repo: s.repo, revision: s.revision, choice: s.choice }) : await this.deps.catalogDownload(s.id);
      this.started(`set:${set.id}`, p.record);
      return { status: 'done', outcome: { set: set.id } };
    }
    // Download and set up, each kind with what is right for it (item 5): a Hugging Face choice with the launch Model
    // Intelligence would run, a catalog model by its id, the one-press pick with no model named; always pinned to the graphics
    // card stored on the record, and the person's window when they picked one.
    if (!s.card) return { status: 'refused', reason: unpinnedCardWords };
    const args: OneClickChoice = s.kind === 'hub' ? { ...launchChoice({ repo: s.repo, revision: s.revision, choice: s.choice }, live?.assessment), ...card, ...window }
      : s.kind === 'catalog' ? { model: s.id, another: true, ...card, ...window } : { another: true, ...card, ...window };
    const run = await this.deps.setup(args);
    this.started(`run:${run.id}`, p.record);
    return { status: 'done', outcome: { run: run.id } };
  }

  /** A job a press started, kept until its end is heard (seam 2); an end heard already is written now. */
  private started(key: string, record: ComponentRecord) {
    const where = { sessionId: record.sessionId, componentId: record.id }, end = this.early.get(key);
    if (end) { this.early.delete(key); this.writeEnd(where, end); } else this.jobs.set(key, where);
  }

  private finished(key: string, e: { id: string; state: string; detail?: string }) {
    const state = ENDED.find((x) => x === e.state);
    if (!state) return;
    const end: ModelEnded = { job: e.id, state, ...(e.detail ? { detail: e.detail } : {}) }, where = this.jobs.get(key);
    if (!where) { this.early.set(key, end); while (this.early.size > 16) this.early.delete(this.early.keys().next().value!); return; }
    this.jobs.delete(key);
    this.writeEnd(where, end);
  }

  /** The end written on the card as a revision; a card that cannot take it keeps saying the job was started. */
  private writeEnd(where: { sessionId: string; componentId: string }, end: ModelEnded) {
    const managed = this.ctx.agents.managed;
    if (!managed) return;
    try {
      const body = managed.component(where.sessionId, where.componentId).body as ModelChoiceBody;
      managed.reviseComponent({ ...where, body: fitModelBody({ ...body, ended: [...(body.ended ?? []).filter((x) => x.job !== end.job), end].slice(-MODEL_ENDED_MAX) }) });
    } catch (error) {
      console.warn(`[model card] the end of job ${end.job} could not be written on card ${componentShortId(where.componentId)}; it still says the job was started: ${cut((error as Error)?.message ?? '', 200)}`);
    }
  }
}

const services = new WeakMap<AppContext, ModelCards>();
/** The context's one ModelCards (its port is bound in app.ts; Model Intelligence's tools call place through it). */
export function modelCards(ctx: AppContext): ModelCards {
  let s = services.get(ctx);
  if (!s) { s = new ModelCards(ctx); services.set(ctx, s); }
  return s;
}

/** Whether a record is a model card, either type (for callers that look through a conversation's components). */
export const isModelCard = (r: Pick<ComponentRecord, 'type'>): boolean => MODEL_TYPES.includes(r.type);

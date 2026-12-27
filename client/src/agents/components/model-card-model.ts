import type { ComponentActionInteraction, ComponentView } from '@shared/components';
import { MODEL_COMPARE_TYPE, MODEL_PRESS_WORDS, type ModelCandidate, type ModelChoiceBody, type ModelEnded } from '@shared/components-model';
import { VERDICT_WORDS, type AssessmentView, type CompareItemView, type LadderRow, type SheetStyle, type Signal, type SourceKind, type SourceSheet } from '@shared/local-assessment-view';
import { TIGHT_LABEL } from '@shared/local-hardware';
import type { HubOpen, HubOpenChoice } from '@shared/local-hub-search';
import { downloadActive, setActive, type DownloadView, type SetView } from '@shared/local-models';
import { ONECLICK_STEP_WORDS, oneClickActive, sizeText, type OneClickRunView } from '@shared/local-oneclick';
import type { ComponentActInput, ComponentReplyInput, ModelCardAction } from '../managed-api';

/**
 * The model comparison and model choice card's pure parts (Milestone 2, 2026-11-28; docs/COMPONENTS.md "Model comparison
 * card"): converting each stored candidate and its evidence pin into CompareColumnFace's item shape, extracting exact
 * deployment settings, separating measured results from estimates, tracking window picks without ever auto-selecting a tight
 * window, reading real job progress and terminal state without ever claiming success early, and building exact act/reply
 * payloads. Nothing here fetches or renders.
 */

export type ModelCardView = Extract<ComponentView, { drawable: true }> & { body: ModelChoiceBody };

/** Client-side shape of a Hugging Face pin stored in evidence (mirrors server/local/component.ts ModelPin). */
export interface ModelPinView {
  kind: 'hub';
  repo: string; revision: string; choice: string; card: string | null;
  author?: string; name?: string; page?: string; licence?: string | null;
  architecture?: string | null; parameters?: number | null; contextTokens?: number | null;
  files: Array<{ path: string; bytes: number | null }>;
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

/** Client-side shape of a catalog/pick plan pin stored in evidence (mirrors server/local/component.ts ModelPlanPin). */
export interface ModelPlanPinView {
  kind: 'plan'; source: 'catalog' | 'pick'; model: string; name: string; fullName?: string; repo?: string;
  figure?: string; phrase?: string; engine?: string; flashAttention?: 'on' | 'off' | 'auto';
  bytes: number; missingBytes: number; present: string | null;
  window: number; windowNeedsChoice: boolean;
  windows: Array<{ tokens: number; fits: boolean; tight?: true; known: boolean; needBytes?: number | null; basis?: string; short?: boolean; own?: boolean }>;
  card: string | null; cardName: string | null;
}

export interface ModelEvidenceView { candidates: Array<ModelPinView | ModelPlanPinView> }

/** Reading the card's kept evidence snapshot (zero network). */
export type EvidenceRead = { kind: 'none' } | { kind: 'unread' } | { kind: 'reading' } | { kind: 'read'; value: ModelEvidenceView } | { kind: 'failed' };

/** Reading live transfer state for a job started from this card. */
export type TransferRead =
  | { kind: 'idle' }
  | { kind: 'reading' }
  | { kind: 'read'; set?: SetView | null; download?: DownloadView | null; run?: OneClickRunView | null }
  | { kind: 'off' }
  | { kind: 'failed'; message: string };

export const MODEL_OFF_WORDS = 'Local models is off. Turn it on in Settings to download or set up a model.';
export const MODEL_PRESS_NOTE = MODEL_PRESS_WORDS;

const GIB = 1024 ** 3;
const tokens = (n: number) => n.toLocaleString('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const SOURCE_KINDS: ReadonlySet<string> = new Set(['measured', 'measured-elsewhere', 'started', 'estimate', 'repository']);

/** The card's header title: a comparison vs a download/setup proposal. */
export const cardTitle = (view: Pick<ModelCardView, 'type' | 'body'>): string =>
  view.type === MODEL_COMPARE_TYPE ? 'Model comparison' : view.body.madeBy.tool === 'download' ? 'Model download proposal' : 'Model setup proposal';

/** The tool reason shown beside who asked (no agent-written field). */
export const madeByWords = (madeBy: ModelChoiceBody['madeBy']): string =>
  madeBy.tool === 'compare' ? 'Compared models for this PC' : madeBy.tool === 'download' ? 'Proposed a download' : 'Suggested a one-click setup';

/** Signal and sheet style derived from VERDICT_WORDS or a plan verdict when the evidence pin has not loaded yet. */
function verdictLook(verdict: string, blocked?: string, needsChoice?: true): { signal: Signal; style: SheetStyle; says: string } {
  const known = VERDICT_WORDS[verdict as keyof typeof VERDICT_WORDS];
  if (known) return known;
  if (blocked || /does not fit|insufficient|incompatible|cannot/i.test(verdict)) return { signal: 'danger', style: 'plain', says: verdict === 'does not fit here' ? 'Too large for this PC' : verdict };
  if (needsChoice || /tight|changes|caution|limited|partial/i.test(verdict)) return { signal: 'warn', style: 'plain', says: verdict === 'only a tight window fits' ? 'Only a tight window fits' : verdict };
  if (/verified|exact/i.test(verdict)) return { signal: 'ok', style: 'filled', says: verdict };
  if (/fits|compatible|likely/i.test(verdict)) return { signal: 'info', style: 'dashed', says: verdict === 'fits this PC' ? 'Should run here (estimate)' : verdict };
  return { signal: 'none', style: 'plain', says: verdict };
}

/** Find the evidence pin matching a candidate (by index when counts align, else by source identity). */
export function pinFor(body: ModelChoiceBody, index: number, evidence: EvidenceRead): ModelPinView | ModelPlanPinView | undefined {
  if (evidence.kind !== 'read' || !Array.isArray(evidence.value?.candidates)) return undefined;
  const list = evidence.value.candidates, c = body.candidates[index];
  if (!c) return undefined;
  const direct = list.length === body.candidates.length ? list[index] : undefined;
  if (direct) {
    if (c.source.kind === 'hub' && direct.kind === 'hub' && direct.repo === c.source.repo) return direct;
    if (c.source.kind === 'catalog' && direct.kind === 'plan' && direct.model === c.source.id) return direct;
    if (c.source.kind === 'pick' && direct.kind === 'plan' && direct.model === c.source.model) return direct;
  }
  return list.find((p) =>
    (c.source.kind === 'hub' && p.kind === 'hub' && p.repo === c.source.repo && p.choice === c.source.choice)
    || (c.source.kind === 'catalog' && p.kind === 'plan' && p.model === c.source.id)
    || (c.source.kind === 'pick' && p.kind === 'plan' && p.model === c.source.model),
  );
}

/** Reconstruct SourceSheets for "Show the working" so measured results (solid) stay visibly distinct from estimates (dashed). */
export function candidateSources(c: ModelCandidate, pin?: ModelPinView | ModelPlanPinView): SourceSheet[] {
  if (pin?.kind === 'hub') {
    return pin.sources.map((s): SourceSheet => ({
      kind: (SOURCE_KINDS.has(s.kind) ? s.kind : 'estimate') as SourceKind,
      title: s.title,
      ...(s.card ? { card: s.card } : {}),
      ...(s.date ? { date: s.date } : {}),
      ...(s.source ? { source: s.source } : {}),
      ...(s.url ? { url: s.url } : {}),
      ...(s.differs?.length ? { differs: s.differs } : {}),
      lines: s.lines?.length ? s.lines : [s.kind === 'estimate' ? 'Estimated from the file size, the model’s layers and free memory. Not tried on this PC yet.' : 'Recorded with this comparison.'],
    }));
  }
  if (pin?.kind === 'plan') {
    const sheets: SourceSheet[] = [];
    if (pin.figure) {
      sheets.push({
        kind: 'measured-elsewhere',
        title: 'Catalog benchmark',
        ...(pin.cardName ? { card: pin.cardName } : {}),
        lines: [`${pin.figure}${pin.phrase ? ` — ${pin.phrase}` : ''}`],
      });
    }
    const estRows = pin.windows.filter((w) => w.fits || w.tight);
    sheets.push({
      kind: 'estimate',
      title: 'One-click plan estimate',
      ...(pin.cardName ? { card: pin.cardName } : {}),
      lines: [
        `Size: ${sizeText(pin.bytes)}${pin.present ? ' (already on this PC)' : `, ${sizeText(pin.missingBytes)} to download`}.`,
        ...(estRows.length ? [`Fitting windows: ${estRows.map((w) => `${tokens(w.tokens)}${w.tight ? ' (tight)' : ''}`).join(', ')} tokens.`] : ['No window fits this card.']),
        'Estimated from the file size and the card’s memory. Not tried on this PC yet.',
      ],
    });
    return sheets;
  }
  return [];
}

/** Normalized ladder rows for "Show the working". */
export function candidateLadder(c: ModelCandidate, pin?: ModelPinView | ModelPlanPinView): LadderRow[] {
  if (pin?.kind === 'hub' && pin.ladder.length) {
    return pin.ladder.map((r) => ({
      tokens: r.tokens, fits: r.fits, ...(r.tight ? { tight: true as const } : {}),
      known: (r.known === 'measured' || r.known === 'estimate' ? r.known : 'not known') as LadderRow['known'],
      how: r.how ?? (r.known === 'measured' ? 'measured' : r.known === 'estimate' ? 'estimate' : 'not known'),
      needGiB: r.needGiB ?? null, chosen: r.chosen ?? (c.launchWindow === r.tokens), short: !!r.short, own: !!r.own,
    }));
  }
  if (pin?.kind === 'plan' && pin.windows.length) {
    return pin.windows.map((w) => ({
      tokens: w.tokens, fits: w.fits, ...(w.tight ? { tight: true as const } : {}),
      known: (w.basis === 'measured' ? 'measured' : w.known ? 'estimate' : 'not known') as LadderRow['known'],
      how: w.basis === 'measured' ? 'measured' : w.known ? 'estimate' : 'not known',
      needGiB: w.needBytes !== undefined && w.needBytes !== null ? Number((w.needBytes / GIB).toFixed(1)) : null,
      chosen: c.launchWindow === w.tokens, short: !!w.short, own: !!w.own,
    }));
  }
  return c.windows.map((w) => {
    const tight = c.tight.includes(w);
    return { tokens: w, fits: !tight, ...(tight ? { tight: true as const } : {}), known: 'estimate' as const, how: 'estimate', needGiB: null, chosen: c.launchWindow === w, short: false, own: false };
  });
}

/**
 * Build a CompareItemView for CompareColumnFace (reusing the Local models Compare tab's shared face with showMemory=true),
 * handling Hugging Face, catalog and one-press pick candidates alike with zero network calls.
 */
export function buildCompareItem(c: ModelCandidate, pin?: ModelPinView | ModelPlanPinView, cardName?: string): CompareItemView {
  const s = c.source;
  const repo = s.kind === 'hub' ? s.repo : pin?.kind === 'plan' && pin.repo ? pin.repo : c.name;
  const look = verdictLook(c.verdict, c.blocked, c.needsChoice);
  const sources = candidateSources(c, pin);
  const ladder = candidateLadder(c, pin);
  if (pin?.kind === 'hub') {
    const totalBytes = pin.files.reduce<number | null>((acc, f) => (acc === null || f.bytes === null ? null : acc + f.bytes), 0);
    const choiceObj: HubOpenChoice = {
      id: pin.choice, label: c.label, folder: '', files: pin.files, parts: null, totalBytes,
      offered: true, window: c.launchWindow, how: pin.memory.basis, short: false, weightsFit: !c.blocked,
      says: pin.says, basedOn: '', ...(c.here ? { here: c.here } : {}),
      ...(pin.how?.card ? { card: pin.how.card } : cardName ? { card: cardName } : {}),
    };
    const opened: HubOpen = {
      repo: pin.repo, author: pin.author ?? (pin.repo.includes('/') ? pin.repo.split('/')[0]! : 'Hugging Face'),
      name: pin.name ?? (pin.repo.includes('/') ? pin.repo.slice(pin.repo.indexOf('/') + 1) : pin.repo),
      sha: pin.revision, licence: pin.licence ?? null, gated: false,
      page: pin.page ?? `https://huggingface.co/${pin.repo}`, header: null, max: pin.contextTokens ? { tokens: pin.contextTokens, from: 'header' } : null,
      choices: [choiceObj], pick: { id: pin.choice, why: '' }, projectors: 0, target: null, notes: [], hardwareAt: pin.hardwareAt,
    };
    const assessment = {
      repo: pin.repo, verdict: pin.verdict as AssessmentView['verdict'], says: pin.says || look.says,
      ...(pin.detail ? { detail: pin.detail } : {}), ...(pin.why ? { why: pin.why } : {}),
      signal: pin.signal ?? look.signal, style: pin.style ?? look.style, failure: 'none',
      how: pin.how ?? { choice: pin.choice, label: c.label, window: c.launchWindow, card: cardName ?? pin.card, cardId: pin.card, engine: 'llama.cpp', backend: null, says: '' },
      howWell: pin.howWell
        ? { ...pin.howWell, differs: pin.howWell.differs ?? [] }
        : { kind: 'not-measured', says: 'Speed is not measured on this PC.', figure: null, atWindow: null, source: null, url: null, date: null, differs: [] },
      memory: { lines: pin.memory.lines ?? [], weightsGiB: pin.memory.weightsGiB ?? null, needGiB: pin.memory.needGiB, freeGiB: pin.memory.freeGiB, basis: (pin.memory.basis === 'measured' || pin.memory.basis === 'estimated' ? pin.memory.basis : 'unknown') as AssessmentView['memory']['basis'], window: pin.memory.window },
      ladder, ladderNote: null, constraints: [], sources, selectors: {} as never, changed: false,
      launch: pin.launch ?? { choice: pin.choice, window: c.launchWindow, cardId: pin.card, card: cardName ?? pin.card, kv: 'f16', says: c.blocked ?? (c.needsChoice ? 'Only a tight window fits: pick a window before pressing.' : ''), notes: [], ...(c.blocked ? { blocked: true as const } : {}), ...(c.needsChoice ? { needsChoice: true as const } : {}) },
      fresh: { status: (pin.fresh.status as AssessmentView['fresh']['status']) || 'saved', at: pin.fresh.at, commit: pin.fresh.commit, says: '' }, missing: [],
    } as AssessmentView;
    return { rank: c.rank, target: pin.repo, repo: pin.repo, opened: { ...opened, assessment }, assessment };
  }
  const plan = pin?.kind === 'plan' ? pin : undefined;
  const totalBytes = plan ? plan.bytes : (c.missing ?? null);
  const chosenWindow = c.launchWindow ?? c.windows[0] ?? null;
  const winRow = plan?.windows.find((w) => w.tokens === chosenWindow);
  const needGiB = winRow?.needBytes !== undefined && winRow.needBytes !== null ? Number((winRow.needBytes / GIB).toFixed(1)) : null;
  const basis: AssessmentView['memory']['basis'] = winRow?.basis === 'measured' ? 'measured' : needGiB !== null ? 'estimated' : 'unknown';
  const cardLabel = plan?.cardName ?? s.card ?? cardName ?? null;
  const choiceId = s.kind === 'hub' ? s.choice : s.kind === 'catalog' ? s.id : s.model;
  const choiceObj: HubOpenChoice = {
    id: choiceId, label: c.label, folder: '', files: [], parts: null, totalBytes, offered: true,
    window: c.launchWindow, how: basis, short: false, weightsFit: !c.blocked, says: look.says, basedOn: '',
    ...(c.here ? { here: c.here } : {}), ...(cardLabel ? { card: cardLabel } : {}),
  };
  const opened: HubOpen = {
    repo, author: s.kind === 'hub' ? (s.repo.includes('/') ? s.repo.split('/')[0]! : 'Hugging Face') : s.kind === 'catalog' ? 'Catalog model' : 'One-click pick',
    name: s.kind === 'hub' ? (s.repo.includes('/') ? s.repo.slice(s.repo.indexOf('/') + 1) : s.repo) : c.name,
    sha: s.kind === 'hub' ? s.revision : '', licence: s.kind === 'hub' ? null : (s.kind === 'catalog' ? 'See catalog' : 'Local setup pick'),
    gated: false, page: s.kind === 'hub' ? `https://huggingface.co/${s.repo}` : (plan?.repo ? `https://huggingface.co/${plan.repo}` : ''),
    header: null, max: null, choices: [choiceObj], pick: { id: choiceId, why: '' }, projectors: 0, target: null, notes: [], hardwareAt: null,
  };
  const speedSays = plan?.figure ? `${plan.figure}${plan.phrase ? ` (${plan.phrase})` : ''} · catalog benchmark` : 'Speed is not measured on this PC.';
  const planSays = plan?.figure && !c.blocked && !c.needsChoice && c.verdict === 'fits this PC' ? 'Fits this PC' : look.says;
  const assessment = {
    repo, verdict: c.verdict as AssessmentView['verdict'], says: planSays,
    signal: plan?.figure && !c.blocked && !c.needsChoice ? 'ok' : look.signal,
    style: plan?.figure && !c.blocked && !c.needsChoice ? 'outline' : look.style, failure: 'none',
    why: c.blocked ?? (c.needsChoice ? 'Only a small context window fits on this card. Choose one to go on.' : c.here ? 'Model files are already on this PC.' : ''),
    how: { choice: choiceId, label: c.label, window: c.launchWindow, card: cardLabel, cardId: plan?.card ?? s.card ?? null, engine: plan?.engine ?? 'llama.cpp', backend: null, says: '' },
    howWell: { kind: plan?.figure ? 'measured-other-card' : 'not-measured', says: speedSays, figure: plan?.figure ?? null, atWindow: null, source: plan?.figure ? 'Catalog' : null, url: null, date: null, differs: [] },
    memory: { lines: [], weightsGiB: totalBytes !== null ? Number((totalBytes / GIB).toFixed(1)) : null, needGiB, freeGiB: null, basis, window: chosenWindow },
    ladder, ladderNote: null, constraints: [], sources, selectors: {} as never, changed: false,
    launch: { choice: choiceId, window: c.launchWindow, cardId: plan?.card ?? s.card ?? null, card: cardLabel, kv: 'f16', says: c.blocked ?? (c.needsChoice ? 'Only a tight window fits: pick a window before pressing.' : ''), notes: [], ...(c.blocked ? { blocked: true as const } : {}), ...(c.needsChoice ? { needsChoice: true as const } : {}) },
    fresh: { status: 'saved', at: null, commit: s.kind === 'hub' ? s.revision : null, says: '' }, missing: [],
  } as AssessmentView;
  return { rank: c.rank, target: repo, repo, opened: { ...opened, assessment }, assessment };
}

/**
 * The recommendation's anatomy (2026-12-01, slice 2: Beautiful UI's RecommendationCard; docs/UI-STANDARD.md "Decisions and
 * questions"). The card shows one candidate as the recommendation, the best ranked by default; the others are its
 * alternatives, and picking one shows it in the recommendation's place with its own buttons, exactly as its column's
 * buttons did when every column was shown.
 */
/** The candidate shown first: the best ranked (the lowest rank), else the first. */
export const bestCandidate = (body: Pick<ModelChoiceBody, 'candidates'>): number => body.candidates.reduce((best, c, i, all) => (c.rank < all[best]!.rank ? i : best), 0);
/** The candidate the card shows: the one picked, when it is one of the card's, else the best ranked. */
export const shownCandidate = (body: Pick<ModelChoiceBody, 'candidates'>, picked?: number): number => (picked !== undefined && Number.isInteger(picked) && picked >= 0 && picked < body.candidates.length ? picked : bestCandidate(body));

/** The card's heading: its primary action's own words as a question, about the candidate shown. */
export function recommendationQuestion(view: Pick<ModelCardView, 'type' | 'body'>, c: ModelCandidate): string {
  if (c.blocked) return c.source.kind !== 'pick' && !c.here ? 'Download this model?' : cardTitle(view);
  return c.here ? 'Set up this model?' : 'Download and set up this model?';
}

/** The figure the sentence leads with: the window it would run at (the person's pick, else its launch window), else what is
 * left to download; undefined when it has neither. */
export function leadFigure(c: ModelCandidate, picked: number | undefined): string | undefined {
  const w = picked ?? c.launchWindow ?? undefined;
  if (w !== undefined && w !== null) return `${tokens(w)} tokens`;
  if (!c.here && c.missing !== undefined && c.missing > 0) return `${sizeText(c.missing)} to download`;
  return undefined;
}

/** The sentence's opening words: where the candidate stands among the card's, in the card's own words ("the best fit",
 * as its spoken form says it). */
export function standingWords(body: Pick<ModelChoiceBody, 'candidates'>, c: ModelCandidate): string {
  if (body.candidates.length < 2) return 'For this PC:';
  return c.rank === 1 && !c.blocked ? 'The best fit for this PC is' : `Ranked ${c.rank} of ${body.candidates.length} for this PC:`;
}

/**
 * The fit meter: the candidate's own fit judgement for this PC (the signal and words its column already shows, from its
 * assessment or its plan) as one to three bars, never a judgement of the card's own. Verified or measured here (ok) is
 * three; should run here, an estimate (info), two; only a tight window fits (warn) one; does not fit (danger) one, in the
 * danger signal. No judgement (none, or no words): no meter.
 */
export function fitMeter(item: Pick<CompareItemView, 'assessment'>): { level: 1 | 2 | 3; tone: 'ok' | 'info' | 'warn' | 'danger'; words: string } | undefined {
  const a = item.assessment;
  if (!a || !a.says || a.signal === 'none') return undefined;
  const level = a.signal === 'ok' ? 3 : a.signal === 'info' ? 2 : 1;
  return { level, tone: a.signal, words: a.says };
}

/** Exact configuration details shown on the card before the person presses Download or Download and set up. */
export interface CandidateSpec {
  architecture?: string;
  revision?: string;
  quantization: string;
  card?: string;
  engine?: string;
  kv?: string;
  notes: string[];
  toFetch?: string;
  here?: string;
}

export function candidateSpecs(c: ModelCandidate, pin?: ModelPinView | ModelPlanPinView, cardName?: string): CandidateSpec {
  const s = c.source;
  const archParts: string[] = [];
  if (pin?.kind === 'hub') {
    if (pin.architecture) archParts.push(pin.architecture);
    if (pin.parameters) archParts.push(`${compact.format(pin.parameters)} params`);
    if (pin.contextTokens) archParts.push(`max ${tokens(pin.contextTokens)} ctx`);
  }
  const pinCardMatches = !s.card || !pin?.card || pin.card === s.card;
  const card = (pinCardMatches ? (pin?.kind === 'plan' ? pin.cardName : pin?.how?.card ?? pin?.launch?.card) : undefined) ?? cardName ?? s.card ?? undefined;
  const engine = c.engine ?? (pin?.kind === 'hub'
    ? [pin.how?.engine, pin.how?.backend].filter(Boolean).join(' · ') || undefined
    : pin?.engine);
  const fa = c.flashAttention ?? (pin?.kind === 'hub' ? pin.launch?.flashAttention : pin?.flashAttention);
  const kvParts = [
    pin?.kind === 'hub' && pin.launch?.kv ? `KV cache ${pin.launch.kv}` : undefined,
    fa ? `Flash attention ${fa}` : undefined,
  ].filter(Boolean);
  const kv = kvParts.length ? kvParts.join(' · ') : undefined;
  const notes = pin?.kind === 'hub' && pin.launch?.notes?.length ? pin.launch.notes : [];
  const toFetch = !c.here && c.missing !== undefined && c.missing > 0 ? `${sizeText(c.missing)} to download` : undefined;
  return {
    ...(archParts.length ? { architecture: archParts.join(' · ') } : {}),
    ...(s.kind === 'hub' ? { revision: s.revision.slice(0, 8) } : {}),
    quantization: c.label,
    ...(card ? { card } : {}),
    ...(engine ? { engine } : {}),
    ...(kv ? { kv } : {}),
    notes,
    ...(toFetch ? { toFetch } : {}),
    ...(c.here ? { here: c.here } : {}),
  };
}

/**
 * Initial selected window per candidate (0-based index -> tokens or undefined).
 * Tight windows and non-fitting windows are NEVER pre-selected; a tight-only candidate starts unselected so the owner
 * explicitly picks the tight window.
 */
export function defaultWindows(body: ModelChoiceBody): Record<number, number | undefined> {
  const out: Record<number, number | undefined> = {};
  body.candidates.forEach((c, i) => {
    out[i] = !c.blocked && !c.needsChoice && c.launchWindow !== null && c.windows.includes(c.launchWindow) && !c.tight.includes(c.launchWindow)
      ? c.launchWindow
      : undefined;
  });
  return out;
}

/** One candidate's window selection, distinguishing the owner's explicit pick from the app's default. */
export interface WindowPick {
  value: number;
  /** True only when the owner explicitly chose this window in this card's picker. */
  explicit: boolean;
  /** True only when the owner explicitly chose this window while it was already marked tight in the candidate. */
  pickedAsTight: boolean;
}
export type WindowSelection = Record<number, WindowPick | undefined>;

export function initWindowSelection(body: ModelChoiceBody): WindowSelection {
  const defaults = defaultWindows(body);
  const out: WindowSelection = {};
  body.candidates.forEach((_c, i) => {
    const def = defaults[i];
    out[i] = def !== undefined ? { value: def, explicit: false, pickedAsTight: false } : undefined;
  });
  return out;
}

export function pickWindow(prev: WindowSelection, body: ModelChoiceBody, index: number, value: number | undefined): WindowSelection {
  const c = body.candidates[index];
  if (value === undefined || !c || !c.windows.includes(value)) return { ...prev, [index]: undefined };
  return { ...prev, [index]: { value, explicit: true, pickedAsTight: c.tight.includes(value) } };
}

/**
 * Re-sync selected windows when a new revision of the card arrives (e.g. after a STALE precheck revision).
 * Keeps a prior selection only when it is still not tight in the new candidate (and was explicitly picked), or when the
 * owner explicitly picked it in this card after the revision it was offered as tight; otherwise falls back to the new
 * plain default (or undefined when only tight windows remain). The app never silently selects a tight window.
 */
export function resyncWindowSelection(prev: WindowSelection, body: ModelChoiceBody): WindowSelection {
  const defaults = defaultWindows(body);
  const next: WindowSelection = {};
  body.candidates.forEach((c, i) => {
    const cur = prev[i];
    const def = defaults[i];
    const fallback: WindowPick | undefined = def !== undefined ? { value: def, explicit: false, pickedAsTight: false } : undefined;
    if (!cur || !cur.explicit || !c.windows.includes(cur.value)) {
      next[i] = fallback;
    } else if (!c.tight.includes(cur.value)) {
      next[i] = { value: cur.value, explicit: true, pickedAsTight: false };
    } else if (cur.pickedAsTight) {
      next[i] = cur;
    } else {
      next[i] = fallback;
    }
  });
  return next;
}

export function windowValues(sel: WindowSelection): Record<number, number | undefined> {
  const out: Record<number, number | undefined> = {};
  for (const [k, v] of Object.entries(sel)) out[Number(k)] = v?.value;
  return out;
}

/** The agent's suggested window from madeBy, if plain and offered for this candidate (never pre-selected, shown as a note). */
export function agentSuggestedWindow(body: ModelChoiceBody, c: ModelCandidate): number | undefined {
  const w = 'window' in body.madeBy ? body.madeBy.window : undefined;
  return w !== undefined && c.windows.includes(w) && !c.tight.includes(w) ? w : undefined;
}

/** Whether a candidate's Download and set up button can be armed right now (given the person's selected window). */
export function canArmSetup(c: ModelCandidate, pickedWindow: number | undefined): { ok: boolean; why?: string } {
  if (c.blocked) return { ok: false, why: c.blocked };
  if (c.needsChoice && pickedWindow === undefined) return { ok: false, why: `Only a tight window fits (${TIGHT_LABEL}): pick a window first.` };
  if (pickedWindow !== undefined && !c.windows.includes(pickedWindow)) return { ok: false, why: 'That window is not offered for this model.' };
  return { ok: true };
}

/** The card's newest press, its started job id (set or run), and any durable end recorded by the end hooks. */
export interface LastModelPress {
  press: ComponentActionInteraction;
  running: boolean;
  cutOff: boolean;
  job?: string;
  jobKind?: 'set' | 'run';
  ended?: ModelEnded;
}

export function lastModelPress(view: Pick<ModelCardView, 'interactions' | 'acting' | 'body'>): LastModelPress | undefined {
  const press = [...view.interactions].reverse().find((i): i is ComponentActionInteraction => i.kind === 'action');
  if (!press) return undefined;
  const running = press.status === 'recorded' && view.acting === press.id;
  const cutOff = press.status === 'recorded' && !running;
  const setId = typeof press.outcome?.set === 'string' ? press.outcome.set : undefined;
  const runId = typeof press.outcome?.run === 'string' ? press.outcome.run : undefined;
  const job = setId ?? runId;
  const jobKind = setId ? 'set' : runId ? 'run' : undefined;
  const ended = job ? view.body.ended?.find((e) => e.job === job) : undefined;
  return { press, running, cutOff, ...(job ? { job } : {}), ...(jobKind ? { jobKind } : {}), ...(ended ? { ended } : {}) };
}

export type ModelCardState = 'open' | 'running' | 'started' | 'done' | 'failed' | 'cancelled' | 'stopped' | 'cutOff' | 'refused' | 'off';

export interface CardProgress {
  doneBytes: number;
  totalBytes: number | null;
  pct: number | null;
  speed?: string;
  file?: string;
  step?: string;
  steps?: OneClickRunView['steps'];
}

export interface ModelCardStatus {
  state: ModelCardState;
  chip: string;
  headline?: string;
  detail?: string;
  tone: 'quiet' | 'ok' | 'warn' | 'bad';
  canCancel: boolean;
  cancelKind?: 'set' | 'run';
  progress?: CardProgress;
}

const ENDED_CHIP: Readonly<Record<ModelEnded['state'], { chip: string; headline: string; tone: 'ok' | 'warn' | 'bad' }>> = {
  done: { chip: 'Finished', headline: 'Finished on this PC.', tone: 'ok' },
  failed: { chip: 'Failed', headline: 'Did not finish.', tone: 'bad' },
  cancelled: { chip: 'Cancelled', headline: 'Cancelled.', tone: 'warn' },
  stopped: { chip: 'Stopped', headline: 'Stopped before it finished.', tone: 'warn' },
};

/**
 * Derive the card's truthful status from the durable record (interactions + body.ended) and any live transfer read.
 * Never claims success before a real terminal 'done' is recorded or observed on the matching job id.
 */
export function cardStatus(view: Pick<ModelCardView, 'state' | 'interactions' | 'acting' | 'body'>, transfer: TransferRead): ModelCardStatus {
  if (transfer.kind === 'off') return { state: 'off', chip: 'Switched off', headline: MODEL_OFF_WORDS, tone: 'warn', canCancel: false };
  const last = lastModelPress(view);
  if (!last) return { state: 'open', chip: view.state === 'acted' ? 'Acted' : 'Open', tone: 'quiet', canCancel: false };
  const what = last.press.action.startsWith('setup-') ? 'Setup' : 'Download';
  if (last.running) return { state: 'running', chip: 'Starting', headline: `${what}: starting…`, tone: 'quiet', canCancel: false };
  if (last.cutOff) {
    const detail = last.press.action.startsWith('setup-')
      ? 'Lattice Aspect stopped while setup was starting. Local models › Recommended shows its state, and Try again continues it.'
      : 'Lattice Aspect stopped while this download was starting. Click Download again. It carries on from the files already checked.';
    return { state: 'cutOff', chip: 'Interrupted', headline: `${what} was interrupted.`, detail, tone: 'warn', canCancel: false };
  }
  if (last.press.status === 'refused') {
    return { state: 'refused', chip: 'Refused', headline: `${what} was refused.`, detail: last.press.reason ?? 'It could not be started.', tone: 'warn', canCancel: false };
  }
  // Durable terminal outcome from the end hooks (persists across refresh and restart)
  if (last.ended) {
    const meta = ENDED_CHIP[last.ended.state];
    return {
      state: last.ended.state, chip: meta.chip,
      headline: `${what} ${last.ended.state === 'done' ? 'finished' : last.ended.state === 'failed' ? 'failed' : last.ended.state === 'cancelled' ? 'was cancelled' : 'stopped'}.`,
      ...(last.ended.detail ? { detail: last.ended.detail } : {}),
      tone: meta.tone, canCancel: false,
    };
  }
  // Live transfer state for the exact job id this card started
  if (last.job && transfer.kind === 'read') {
    if (last.jobKind === 'set' && transfer.set?.id === last.job) {
      const s = transfer.set;
      if (setActive(s)) {
        const dl = transfer.download && downloadActive(transfer.download) ? transfer.download : undefined;
        const done = s.doneBytes + (dl && s.current !== null && s.files[s.current]?.state === 'downloading' ? dl.receivedBytes : 0);
        const pct = s.totalBytes > 0 ? Math.min(100, Math.round((done / s.totalBytes) * 100)) : null;
        const file = s.current !== null ? s.files[s.current]?.path : undefined;
        return {
          state: 'running', chip: 'Downloading', headline: `Downloading ${s.repo}`,
          ...(file ? { detail: `File ${(s.current ?? 0) + 1} of ${s.files.length}: ${file}` } : {}),
          tone: 'quiet', canCancel: true, cancelKind: 'set',
          progress: { doneBytes: done, totalBytes: s.totalBytes, pct, ...(dl?.bytesPerSecond ? { speed: `${sizeText(dl.bytesPerSecond)}/s` } : {}), ...(file ? { file } : {}) },
        };
      }
      const st = (s.state === 'done' || s.state === 'failed' || s.state === 'cancelled' || s.state === 'stopped' ? s.state : 'stopped') as ModelEnded['state'];
      const meta = ENDED_CHIP[st];
      return { state: st, chip: meta.chip, headline: `${what} ${st === 'done' ? 'finished' : st === 'failed' ? 'failed' : st === 'cancelled' ? 'was cancelled' : 'stopped'}.`, ...(s.detail ? { detail: s.detail } : {}), tone: meta.tone, canCancel: false };
    }
    if (last.jobKind === 'run' && transfer.run?.id === last.job) {
      const r = transfer.run;
      if (oneClickActive(r)) {
        const cur = r.steps.find((x) => x.id === r.step);
        const p = cur?.progress;
        const pct = p && p.totalBytes && p.totalBytes > 0 ? Math.min(100, Math.round((p.doneBytes / p.totalBytes) * 100)) : null;
        return {
          state: 'running', chip: 'Setting up', headline: `Setting up ${r.model.name}`,
          ...(r.step ? { detail: ONECLICK_STEP_WORDS[r.step] } : {}),
          tone: 'quiet', canCancel: true, cancelKind: 'run',
          progress: { doneBytes: p?.doneBytes ?? 0, totalBytes: p?.totalBytes ?? null, pct, ...(r.step ? { step: ONECLICK_STEP_WORDS[r.step] } : {}), steps: r.steps },
        };
      }
      const st = (r.state === 'done' || r.state === 'failed' || r.state === 'cancelled' || r.state === 'stopped' ? r.state : 'stopped') as ModelEnded['state'];
      const meta = ENDED_CHIP[st];
      return { state: st, chip: meta.chip, headline: `${what} ${st === 'done' ? 'finished' : st === 'failed' ? 'failed' : st === 'cancelled' ? 'was cancelled' : 'stopped'}.`, ...(r.detail ? { detail: r.detail } : {}), tone: meta.tone, canCancel: false };
    }
  }
  return { state: 'started', chip: 'Started', headline: `${what} was started.`, detail: 'Local models shows how it goes.', tone: 'quiet', canCancel: false };
}

/** Exact act payload for Download or Download and set up. option is only included for setup-* when a window was picked. */
export const actModelCall = (view: Pick<ModelCardView, 'rev'>, action: ModelCardAction, interactionId: string, option?: number): ComponentActInput => ({
  rev: view.rev, interactionId, action, ...(action.startsWith('setup-') && option !== undefined ? { option } : {}),
});

/** Exact reply payload for Tell the agent (starts nothing, does not close the card). */
export const chosenReplyCall = (view: Pick<ModelCardView, 'rev'>, candidate: number, window: number | undefined, interactionId: string): ComponentReplyInput => ({
  rev: view.rev, interactionId, reply: 'chosen', value: { candidate, ...(window !== undefined ? { window } : {}) },
});

/** Map an action key ('setup-2', 'download-1', 'chosen-3') to its 0-based candidate index, or undefined for card-level actions. */
export function problemCandidateIndex(key: string | undefined): number | undefined {
  const m = key ? /^(?:setup|download|chosen)-([1-3])$/.exec(key) : null;
  return m ? Number(m[1]) - 1 : undefined;
}

/** What a refusal of the act or reply route means for the card. */
export function modelPressOutcome(error: unknown): { view?: ComponentView; message: string; keepPress: boolean; refresh?: boolean } {
  const e = (error ?? {}) as { message?: string; status?: number; code?: string; issues?: string[]; payload?: { current?: unknown } };
  const current = e.payload?.current && typeof e.payload.current === 'object' && typeof (e.payload.current as ComponentView).id === 'string' ? (e.payload.current as ComponentView) : undefined;
  const rawMessage = typeof e.message === 'string' ? e.message.trim() : '';
  if (e.code === 'STALE' && current) return { view: current, message: rawMessage || 'This model card changed since it was shown. Check it, then click again.', keepPress: false };
  if (e.code === 'STALE') return { message: rawMessage || 'This model card changed since it was shown. Check it, then click again.', keepPress: false, refresh: true };
  if (e.code === 'CONFLICT' && current) return { view: current, message: rawMessage || 'Another click on this model card is still being handled.', keepPress: false };
  if (e.code === 'CONFLICT') return { message: rawMessage || 'Nothing was started because another action or check got in the way.', keepPress: false, refresh: true };
  if (e.code === 'MODULE_OFF') return { message: MODEL_OFF_WORDS, keepPress: false };
  if (e.code === 'BAD_REQUEST' && Array.isArray(e.issues) && e.issues.length) {
    return { message: `${rawMessage || 'The click couldn’t be read'}: ${e.issues.slice(0, 2).join('; ')}.`, keepPress: false };
  }
  if (!e.status) return { message: `No answer came back${rawMessage ? ` (${rawMessage})` : ''}. Press again to send the same press; it is not done twice.`, keepPress: true };
  return { message: rawMessage || `The press was refused (HTTP ${e.status}). Nothing was started.`, keepPress: false };
}

/** Read the kept evidence snapshot once when visible, and again if a newer snapshot (e2) was recorded. Never off-screen. */
export const evidenceReadDue = (visible: boolean, view: Pick<ModelCardView, 'evidence'>, readCount: number): boolean =>
  visible && (view.evidence?.length ?? 0) > readCount;

/** Whether to poll live transfer state: ONLY while visible AND a started job from this card has not reached a terminal state. */
export function transferPollDue(visible: boolean, view: Pick<ModelCardView, 'state' | 'interactions' | 'acting' | 'body'>, transfer: TransferRead): boolean {
  if (!visible || transfer.kind === 'off') return false;
  const last = lastModelPress(view);
  if (!last || last.press.status !== 'done' || !last.job || last.ended) return false;
  if (transfer.kind === 'read') {
    if (last.jobKind === 'set' && transfer.set?.id === last.job) return setActive(transfer.set);
    if (last.jobKind === 'run' && transfer.run?.id === last.job) return oneClickActive(transfer.run);
    // Transfer was read and does not hold this job (e.g. a later job or restart cleared it): stop polling
    return false;
  }
  return transfer.kind === 'idle';
}

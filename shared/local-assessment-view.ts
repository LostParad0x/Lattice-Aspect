import { z } from 'zod';
import { DEFAULT_SLOTS, TIGHT_LABEL, TIGHT_WORDS, assumedDesktopFor, cardRoomFor, displayReserveFor, type HardwareProfile, type FitCard } from './local-hardware.js';
import { planFlashAttention } from './local-calibration-runs.js';
import type { FlashAttention } from './local-catalog.js';
import type { CatalogReport } from './local-catalog.js';
import { isRepoName } from './local-catalog.js';
import { repoFolderName } from './local-hub.js';
import type { FailureCategory, UserModelAssessment, UserVerdict } from './local-assessment.js';
import type { AnalyzeRepoOptions } from './local-hf-analyzer.js';
import type { BenchmarkRecord, IntelBackend, IntelGpuVendor } from './local-intelligence.js';
import { stemOf, type HubHeader, type HubOpen, type HubOpenChoice } from './local-hub-search.js';
import { chooseCard, countedCards, projectorBytesIn, resolveCard, shortCardName, windowLadder, type WindowChoice, type WindowLadder } from './local-setup.js';

/**
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24; the plan qa/plans/model-intelligence-screens-plan-2026-11-24.md,
 * approved by the owner that day "as recommended"; docs/LOCAL-MODELS.md §29). Pure: the one table of words the panel, the
 * agents' local_models_open and the voice read, and the view an opened Hugging Face repository is answered with: three plain
 * answers (Can it run here? How it would run. How well.) and the working behind them (the memory arithmetic, each source as
 * its own sheet, the window ladder with how each window is known, the constraints and the selectors).
 *
 * The rules it keeps:
 *  - The window is the window ladder's (shared/local-setup.ts windowLadder) on the card chooseCard picks: the largest that
 *    fits, never a fixed 131,072 and never 32,768 when a longer one fits. Where the ladder and the analyser's own figure
 *    differ, the ladder wins, because it is what Set it up saves.
 *  - An estimate is never worded or marked as measured: likely-compatible says "(estimate)" and is drawn dashed; an estimate
 *    sheet carries ESTIMATE_LINE; a window worked out is "estimate", never "measured".
 *  - Only a record Lattice Aspect wrote itself counts as measured on this PC (none yet: slice 4 writes them). The server
 *    passes every other record's this-PC claim as measured elsewhere (server/local/assess.ts elsewhereOnly).
 *  - The words a person or an agent reads carry no "GPU-resident", "tok/s" or evidence "Level" (plain()); those stay in the
 *    working's raw lines, if anywhere.
 * Nothing here reads a file, asks the network or starts anything.
 */

export const ASSESS_BODY_MAX = 4 * 1024;
/** The fixed line under every estimate sheet. */
export const ESTIMATE_LINE = 'Worked out from the repository\'s files, not run. Your PC will differ.';
export const EMPTY_WORDS = 'Paste a link from huggingface.co, or search by name.';
export const LOADING_WORDS = 'Reading its files from Hugging Face… (up to 15 seconds)';

export type Signal = 'ok' | 'info' | 'warn' | 'danger' | 'none';
export type SheetStyle = 'filled' | 'outline' | 'dashed' | 'plain';

/** The plan's verdict table, word for word: what the panel heads the answer with, its signal and how it is drawn. */
export const VERDICT_WORDS: Readonly<Record<UserVerdict, { says: string; signal: Signal; style: SheetStyle }>> = Object.freeze({
  'verified-working': { says: 'Verified on this PC', signal: 'ok', style: 'filled' },
  'measured-same-card': { says: 'Measured on your card, on another PC', signal: 'ok', style: 'outline' },
  'likely-compatible': { says: 'Should run here (estimate)', signal: 'info', style: 'dashed' },
  'compatible-with-changes': { says: 'Runs here with a change', signal: 'warn', style: 'plain' },
  'unsupported-runtime': { says: 'Lattice Aspect\'s engine can\'t run this', signal: 'danger', style: 'plain' },
  'insufficient-resources': { says: 'Too large for this PC', signal: 'danger', style: 'plain' },
  'unknown-missing-evidence': { says: 'Can\'t tell yet', signal: 'none', style: 'plain' },
});

/** The three changes "Runs here with a change" names. */
export const CHANGE_WORDS = Object.freeze({ window: 'a shorter window', processor: 'part on the processor, slower', split: 'split across both cards', projector: 'without the vision projector' });

/** The file's layout (its GGUF header) was not read, so no window can be judged on the page (MG2, the review of d39a9f57). */
export const LAYOUT_UNREAD_WHY = 'Lattice Aspect could not read this file\'s layout, so whether a window fits your card is not known yet.';

export interface WhyFacts {
  architecture?: string | null;
  missing?: readonly string[];
  needGiB?: number | null;
  freeGiB?: number | null;
  base?: string | null;
  format?: string | null;
  notFound?: boolean;
  savedAt?: string | null;
  commit?: string | null;
  /** The need as the window ladder judged it (W1, 2026-11-25): its estimate against the card's room after the margin, the
   * display reserve and an assumed desktop. When given, "insufficient-memory" is said from it. */
  room?: RoomFacts;
}

/** One window the ladder says does not fit, as the ladder judged it (roomFacts). */
export interface RoomFacts { tokens: number; needBytes: number; roomBytes: number; haveBytes: number; freeRead: boolean; marginBytes: number; reserveBytes: number; desktopBytes: number; spilledAt?: number }

/** The facts for a window that does not fit, from the estimator's own figures: the need its fit counted (FitAnswer.needBytes),
 * the room cardRoomFor leaves after that fit's margin, and the reserves it takes off (displayReserveFor, assumedDesktopFor). */
export function roomFacts(w: WindowChoice, card: FitCard): RoomFacts | null {
  if (w.fit.needBytes === null) return null;
  return { tokens: w.tokens, needBytes: w.fit.needBytes, roomBytes: cardRoomFor(card, w.fit.marginBytes), haveBytes: card.freeBytes ?? card.totalBytes ?? 0, freeRead: card.freeBytes !== null, marginBytes: w.fit.marginBytes, reserveBytes: displayReserveFor(card), desktopBytes: assumedDesktopFor(card), ...(w.spilled ? { spilledAt: w.spilled.tokens } : {}) };
}

/** "Needs" and "has room for" said so they can never read as fitting: the need rounded up, the room rounded down. */
function roomWords(r: RoomFacts): string {
  const G = 1024 ** 3, n = (b: number) => String(Number((b / G).toFixed(1)));
  const up = (b: number) => (Math.ceil((b / G) * 10) / 10).toFixed(1), down = (b: number) => (Math.floor((b / G) * 10) / 10).toFixed(1);
  const at = r.tokens.toLocaleString('en-US');
  if (r.needBytes <= r.roomBytes) return r.spilledAt ? `At ${at} tokens it does not fit your card: it went over the card's memory when measured at ${r.spilledAt.toLocaleString('en-US')} tokens, on another PC.` : `At ${at} tokens it does not fit your card by the runs measured on it.`;
  const kept = [`${n(r.marginBytes)} GiB kept spare`, ...(r.reserveBytes ? [`${n(r.reserveBytes)} GiB for the display`] : []), ...(r.desktopBytes ? [`${n(r.desktopBytes)} GiB for the desktop (free memory not read)`] : [])];
  const list = kept.length > 1 ? `${kept.slice(0, -1).join(', ')} and ${kept.at(-1)}` : kept[0];
  return `At ${at} tokens it needs about ${up(r.needBytes)} GiB, more than the ${down(r.roomBytes)} GiB your card has room for (${n(r.haveBytes)} GiB ${r.freeRead ? 'free' : 'in all'}, less ${list}).`;
}

/** Where a model too large for the card could still run with part of it on the processor (W1): the page and Download and set
 * up never set that up, so the verdict does not offer it; it is said as what it is, a setting made by hand. */
export const PROCESSOR_BY_HAND = 'Part of it on the processor, slower, can be set up by hand under Advanced › Servers.';

const gibText = (n: number | null | undefined) => (n === null || n === undefined ? '?' : n >= 10 ? n.toFixed(0) : n.toFixed(1));
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : 'an earlier day');
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'unknown');

/** The plan's failure table, word for word: the "why" line for each failure category. */
export function failureWhy(cat: FailureCategory, f: WhyFacts = {}): string {
  switch (cat) {
    case 'unknown-architecture': return `Lattice Aspect doesn't know this model's design (${f.architecture ?? 'not named'}) yet. The memory figure is rough, and whether llama.cpp runs it is unknown.`;
    case 'missing-metadata': return `The repository doesn't list what's needed to judge it: ${(f.missing?.length ? f.missing.slice(0, 2).map((m) => plain(m).replace(/\.$/, '')).join('; ') : 'its layer facts and sizes')}.`;
    case 'unsupported-runtime': return f.format === 'mlx' ? 'This is an MLX model, made for Apple computers. Lattice Aspect runs GGUF files.' : f.format === 'diffusers' ? 'This is an image or video model. Local models runs GGUF language models.' : 'This is a Safetensors model. Lattice Aspect runs GGUF files.';
    case 'insufficient-memory': return f.room ? roomWords(f.room) : `Needs about ${gibText(f.needGiB)} GiB; your card has ${gibText(f.freeGiB)} GiB free.`;
    case 'non-standalone': return `This is an add-on for ${f.base ?? 'another model'}, not a model on its own.`;
    case 'gated-access': return 'Hugging Face hides its files until you accept its terms.';
    case 'unavailable-or-offline': return f.notFound ? 'Not found on Hugging Face.' : `Couldn't reach Hugging Face; showing what was read on ${day(f.savedAt)} at commit ${short(f.commit)}.`;
    case 'none': return 'Nothing found that stops it.';
  }
}

/** Plain words in what a person or an agent reads: no "GPU-resident", "tok/s" or evidence "Level N". */
export function plain(s: string): string {
  return s
    .replace(/\bLevel [1-5]\s*[—–-]\s*[^.;)]*/g, '')
    .replace(/fully GPU-resident|GPU-resident/gi, 'with every layer on the card')
    .replace(/\btok\/s\b/g, 'tokens a second')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .trim();
}

// ------------------------------------------------------------------------------------------------ the request

export const ASSESS_BACKENDS = ['vulkan', 'cuda', 'hip', 'cpu'] as const;
export type AssessBackend = (typeof ASSESS_BACKENDS)[number];
export const KV_TYPES = ['f16', 'q8_0', 'q4_0'] as const;

/** The selectors behind Show the working, as a request carries them: each optional, the default when left out. */
export const assessOptionsSchema = z.object({
  card: z.string().max(80).optional(),
  backend: z.enum(ASSESS_BACKENDS).optional(),
  choice: z.string().max(600).optional(),
  window: z.number().int().min(512).max(4_194_304).optional(),
  kv: z.enum(KV_TYPES).optional(),
  projector: z.boolean().optional(),
}).strict();
export type AssessOptions = z.infer<typeof assessOptionsSchema>;

/** POST /api/local/models/hub/assess's body. */
export const assessBodySchema = z.object({ target: z.string().min(1).max(400), options: assessOptionsSchema.optional(), refresh: z.boolean().optional() }).strict();
/** How many repositories Compare takes at once (Model Intelligence slice 3, 2026-11-25). */
export const COMPARE_MAX_TARGETS = 3;
export const COMPARE_RANKED_BY = 'Ranked by fit, longest window that fits plainly, measured speed on this card, and file size.';
/** POST /api/local/models/hub/compare's body. */
export const compareBodySchema = z.object({
  targets: z.array(z.string().min(1).max(400)).min(1).max(COMPARE_MAX_TARGETS),
  options: assessOptionsSchema.optional(),
  refresh: z.boolean().optional(),
}).strict();

/** A Hugging Face link or owner/name: the repository, and the GGUF file a link names (/blob/… or /resolve/…), if any. */
export function targetOf(input: unknown): { repo: string; file?: string } | { problem: string } {
  if (typeof input !== 'string' || !input.trim()) return { problem: 'Give a Hugging Face link, or the repository as owner/name.' };
  const s = input.trim();
  if (s.length > 400) return { problem: 'A link is at most 400 characters.' };
  if (isRepoName(s)) return { repo: s };
  let u: URL;
  try { u = new URL(/^(www\.)?(huggingface\.co|hf\.co)\//i.test(s) ? `https://${s}` : s); } catch { return { problem: 'That is neither a Hugging Face link nor owner/name.' }; }
  if (u.protocol !== 'https:' || !/^(www\.)?(huggingface\.co|hf\.co)$/i.test(u.hostname)) return { problem: 'Only links to huggingface.co are opened here.' };
  const parts = u.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (parts[0] === 'datasets' || parts[0] === 'spaces') return { problem: 'That is a dataset or a Space, not a model.' };
  const repo = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
  if (!isRepoName(repo)) return { problem: 'That link does not name a model repository (owner/name).' };
  const file = (parts[2] === 'blob' || parts[2] === 'resolve') && parts.length > 4 ? parts.slice(4).join('/') : undefined;
  return { repo, ...(file && /\.gguf$/i.test(file) ? { file } : {}) };
}

/** Whether what was typed in the box is a link or owner/name, so Enter opens it instead of searching. */
export const looksLikeTarget = (s: string): boolean => { const t = s.trim(); return /^https?:\/\//i.test(t) || /^(www\.)?(huggingface\.co|hf\.co)\//i.test(t) || (isRepoName(t) && t.includes('/')); };

// ------------------------------------------------------------------------------------------------ how it would run

/** How it would run, worked out from the opened result (pure): the choice (asked, else the pick), the card (asked, else
 * chooseCard's), the window ladder on it, and the window (asked, else the ladder's: the largest that fits). */
export interface RunPlan {
  choice: HubOpenChoice | null;
  card: FitCard | null;
  ladder: WindowLadder | null;
  window: number | null;
  projectorBytes: number | null;
  /** What Download and set up will be handed (M3, review of 2026-11-24): the one-press launches the file alone (no
   * projector) at the standard KV cache (f16), so the window it carries is judged on that launch's own ladder. Since the
   * merge with the estimator (MG1, 2026-11-25) it is only ever a window the person chose on the page that fits that way
   * (plainly or tight), or the largest that fits plainly: a default that does not fit plainly is never handed over. null
   * otherwise (and then launchBlock says why, when the press is not offered). */
  launchWindow: number | null;
  /** At launchWindow the launch's own ladder says "tight, may spill" (a window the person chose). */
  launchTight?: true;
  /** Why Download and set up is not offered (MG1), judged on the launch's own ladder as one-click judges it: 'tight' only a
   * tight window fits and none was chosen (choosing it offers the press); 'none' no window down to 4,096 fits, not even
   * tightly; 'asked' the window the person chose does not fit. window: the window it names. */
  launchBlock?: { kind: 'tight' | 'none' | 'asked'; window: number };
  /** A vision projector already beside where the model is or lands, which set-up will load with it (besideProjector): the
   * launch's window is judged with it. */
  besideProjectorBytes?: number;
  /** Some window fits the launch's own ladder, plainly or only tightly (what set-up loads, at f16). */
  launchCanFit?: true;
  /** Only a "tight, may spill" window fits (the estimator's needsChoice) and none was asked: no window is preset, and
   * Download and set up waits for the person to choose one (2026-11-25, the estimator's branch). */
  needsChoice: boolean;
  /** The flash-attention setting the estimator's surfaces plan for this build (planFlashAttention), and the parallel slots
   * the ladder resolves (an applicable catalog profile's, else DEFAULT_SLOTS): the analyser is asked with the same. */
  flashAttention?: FlashAttention;
  slots: number;
}

export function runPlan(i: { open: HubOpen; header: HubHeader | null; hardware: HardwareProfile | null; catalog: CatalogReport | null; options: AssessOptions; projectorBytes?: number | null; file?: string; capabilities?: { flashAttention: boolean } | null; beside?: BesideInput | null }): RunPlan {
  const { open, hardware: hw, options: o } = i;
  const offered = open.choices.filter((c) => c.offered);
  const byFile = i.file ? open.choices.find((c) => c.files.some((f) => f.path.toLowerCase() === i.file!.toLowerCase())) : undefined;
  const choice = (o.choice ? open.choices.find((c) => c.id === o.choice) : undefined) ?? byFile ?? (open.pick ? open.choices.find((c) => c.id === open.pick!.id) : undefined) ?? offered[0] ?? open.choices[0] ?? null;
  const projector = o.projector && i.projectorBytes ? i.projectorBytes : 0;
  // the same flash-attention decision every estimator surface makes (planFlashAttention, carried from plan to launch)
  const fa = planFlashAttention({ capabilities: i.capabilities ?? null }).value;
  if (!choice || choice.totalBytes === null || !hw) return { choice, card: null, ladder: null, window: o.window ?? null, projectorBytes: i.projectorBytes ?? null, launchWindow: null, needsChoice: false, ...(fa ? { flashAttention: fa } : {}), slots: DEFAULT_SLOTS };
  const bytes = choice.totalBytes + projector;
  const card = (o.card ? resolveCard(hw, o.card) : undefined) ?? chooseCard({ header: null }, bytes, hw, undefined).card ?? null;
  const facts = i.header?.facts && stemOf(choice.files[0]!.path) === stemOf(i.header.file) ? i.header.facts : null;
  const profiles = choice.catalog ? (i.catalog?.catalog.profiles ?? []).filter((p) => p.model === choice.catalog!.id) : [];
  // a verified single file's hash for measured runs, the slots the ladder resolves and the planned flash attention, as
  // openView judges; and the step-down one-click uses (MG1, 2026-11-25): the page judges a window as the press it offers
  // does, so a model that fits only a short window shows that window (with the ladder's note), never 32,768
  const single = !choice.parts && choice.files.length === 1 && choice.files[0]?.sha256 ? { bytes: choice.totalBytes, sha256: choice.files[0].sha256 } : undefined;
  const slots = Math.max(1, Math.floor(profiles.filter((p) => p.verdict.applies !== false).map((p) => p.settings.concurrentRequests).find((n): n is number => typeof n === 'number' && n >= 1) ?? DEFAULT_SLOTS));
  const base = { facts, ...(open.max && open.max.from !== 'header' ? { catalogMax: open.max.tokens } : {}), profiles, ...(card ? { card } : {}), hw, ...(single ? { file: single } : {}), ...(fa ? { flashAttention: fa } : {}), slots, stepDown: true };
  const kvAsked = !!o.kv && o.kv !== 'f16';
  const ladder = windowLadder({ bytes, ...base, ...(kvAsked ? { kvCacheType: o.kv } : {}) });
  // a tight window is never preset (the estimator's D1): with only a tight one fitting, the window waits for the person
  const needsChoice = o.window === undefined && !!ladder.needsChoice;
  const window = o.window ?? (ladder.needsChoice ? null : ladder.chosen);
  // as Download and set up launches it, on one-click's own ladder: f16, and the file with what loads beside it. One-click's
  // profile step turns image input on when exactly one vision projector already lies beside the model (serverDraft), so a
  // projector the person fetched there first is counted; otherwise the file alone (the review of d39a9f57)
  const besideProjectorBytes = besideProjector(choice, open.repo, i.beside);
  const at = kvAsked || projector > 0 || besideProjectorBytes > 0 ? windowLadder({ bytes: choice.totalBytes + besideProjectorBytes, ...base }) : ladder;
  // the window the person chose: handed over only when it fits the launch (plainly or tightly); one that reads "does not
  // fit" is never handed to a start, and neither is one whose fit is not known (MG2: the file's layout was not read), so
  // one-click then chooses by its own ladder and rules
  const askedRow = o.window !== undefined ? ladder.options.find((w) => w.tokens === o.window) : undefined;
  const askedAt = o.window !== undefined ? at.options.find((w) => w.tokens === o.window && w.fits) : undefined;
  const askedAtNo = o.window !== undefined ? at.options.find((w) => w.tokens === o.window && w.known && !w.fits) : undefined;
  let launchWindow: number | null = null, launchTight: true | undefined, launchBlock: RunPlan['launchBlock'];
  if (askedAt) { launchWindow = askedAt.tokens; if (askedAt.tight) launchTight = true; }
  else if (askedRow && askedRow.known && !askedRow.fits && (askedAtNo || !at.options.some((w) => w.tokens === o.window))) launchBlock = { kind: 'asked', window: askedRow.tokens };
  // else the largest that fits plainly; with none, one-click's own block (windowNeedsChoice) on its own chosen window
  else if (at.fits) launchWindow = at.chosen;
  else {
    const row = at.options.find((w) => w.tokens === at.chosen);
    if (row?.known) launchBlock = { kind: row.tight ? 'tight' : 'none', window: row.tokens };
  }
  const launchCanFit = at.fits || !!at.needsChoice;
  return { choice, card, ladder, window, projectorBytes: i.projectorBytes ?? null, launchWindow, ...(launchTight ? { launchTight } : {}), ...(launchBlock ? { launchBlock } : {}), ...(launchCanFit ? { launchCanFit } : {}), ...(besideProjectorBytes ? { besideProjectorBytes } : {}), needsChoice, ...(fa ? { flashAttention: fa } : {}), slots };
}

/** The library's files and the folder Download puts a Hugging Face model in (hubTarget's), for besideProjector. */
export interface BesideInput { models: ReadonlyArray<{ path: string; role: string; bytes: number }>; folder: string | null }

/** The size of the vision projector set-up would load with this choice: exactly one projector in the folder the model is in
 * (already here) or lands in (the directory of <folder>\<repo folder>\<choice file>, matching beginSet and serverDraft
 * for both root and subfolder quantisations); 0 otherwise. */
export function besideProjector(choice: HubOpenChoice, repo: string, beside: BesideInput | null | undefined): number {
  if (!beside) return 0;
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const dirOf = (p: string) => norm(p).replace(/\\[^\\]*$/, '');
  const first = choice.files[0]?.path;
  const landsIn = choice.here
    ? dirOf(choice.here)
    : beside.folder
      ? (first ? dirOf(`${beside.folder}\\${repoFolderName(repo)}\\${first}`) : norm(`${beside.folder}\\${repoFolderName(repo)}`))
      : null;
  return projectorBytesIn(beside.models, landsIn);
}

/** The analyser's options for that plan: its card, its file, its window and the ladder's windows, the KV type, the backend,
 * and (2026-11-25) the same build capabilities, flash attention and slots the ladder was judged with. */
export function analyzeOptionsOf(plan: RunPlan, o: AssessOptions, capabilities?: { flashAttention: boolean } | null): AnalyzeRepoOptions {
  return {
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(plan.flashAttention ? { flashAttention: plan.flashAttention } : {}),
    concurrentRequests: plan.slots,
    ...(plan.card ? { gpuId: plan.card.id } : {}),
    ...(plan.choice ? { requestedQuantization: plan.choice.label.split(' · ')[0]! } : {}),
    ...(plan.window ? { requestedContextTokens: plan.window } : {}),
    ...(plan.ladder ? { contextWindows: plan.ladder.options.map((w) => w.tokens).slice(0, 8) } : {}),
    ...(o.kv ? { kvCacheType: o.kv } : {}),
    ...(o.backend ? { requestedBackend: o.backend as IntelBackend, requestedEngine: 'llama-cpp' as const } : {}),
    ...(o.projector ? { includeVisionProjector: true } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ the view

export type WindowKnown = 'measured' | 'estimate' | 'not known';
/** measured-your-card-otherwise: on this kind of card, but another build or set up differently, so not this run's own figure. */
export type HowWellKind = 'measured-here' | 'measured-your-card' | 'measured-your-card-otherwise' | 'measured-other-card' | 'not-measured';
export type SourceKind = 'measured' | 'measured-elsewhere' | 'started' | 'estimate' | 'repository';

export interface FreshView {
  /** live: read from Hugging Face just now; saved: the copy read earlier (a selector changed); offline: Hugging Face could not
   * be reached, so the saved copy; paused: Lattice Aspect is paused, so the saved copy and nothing sent. */
  status: 'live' | 'saved' | 'offline' | 'paused';
  at: string | null;
  commit: string | null;
  says: string;
}

export interface SourceSheet {
  kind: SourceKind;
  title: string;
  /** measured: the card it ran on; measured-elsewhere: the card it ran on. */
  card?: string;
  date?: string;
  /** measured-elsewhere: what differs from this PC. */
  differs?: string[];
  source?: string;
  url?: string;
  lines: string[];
}

export interface LadderRow { tokens: number; fits: boolean; known: WindowKnown; how: string; needGiB: number | null; chosen: boolean; short: boolean; own: boolean; /** "Tight, may spill" (the estimator's TIGHT_LABEL): offered, never chosen for the person. */ tight?: true }

export interface Selector<T> { value: T; options: Array<{ value: T; label: string }> }

export interface AssessmentView {
  repo: string;
  verdict: UserVerdict;
  /** The verdict's words (VERDICT_WORDS), then its own tail where the plan gives one. */
  says: string;
  detail?: string;
  /** The window shown fits by the estimate with less than its error to spare (the estimator's "Tight, may spill"), or only
   * a tight one fits and the window waits for the person. */
  tight?: true;
  signal: Signal;
  style: SheetStyle;
  failure: FailureCategory;
  why: string;
  /** A Safetensors repository: offer to find a GGUF version of it (a search). */
  findGguf?: string;
  how: { choice: string | null; label: string | null; window: number | null; card: string | null; cardId: string | null; engine: string; backend: string | null; says: string } | null;
  howWell: { kind: HowWellKind; says: string; figure: string | null; atWindow: number | null; source: string | null; url: string | null; date: string | null; differs: string[] };
  memory: { lines: string[]; weightsGiB: number | null; needGiB: number | null; freeGiB: number | null; basis: 'measured' | 'estimated' | 'unknown'; window: number | null };
  ladder: LadderRow[];
  ladderNote: string | null;
  constraints: string[];
  sources: SourceSheet[];
  selectors: {
    card: Selector<string> | null;
    backend: Selector<AssessBackend>;
    choice: Selector<string> | null;
    window: Selector<number> | null;
    kv: Selector<string>;
    projector: { value: boolean; offered: boolean };
  };
  /** Whether the person changed any selector. */
  changed: boolean;
  /** What Download and set up will run (M3): always the file, card and window carried, at the standard KV cache; notes say
   * what the selectors asked that the launch does not take, before the press. null when it cannot run here. */
  launch: { choice: string; window: number | null; cardId: string | null; card: string | null; kv: 'f16'; flashAttention?: FlashAttention; says: string; notes: string[]; /** Only a tight window fits and none is chosen: Download and set up waits for a choice (the estimator's windowNeedsChoice). */ needsChoice?: true; /** Download and set up is not offered (MG1): no window fits plainly or tightly, the window chosen does not fit, or the page says "Too large for this PC". says says why. */ blocked?: true } | null;
  fresh: FreshView;
  missing: string[];
}

const GIB = 1024 ** 3;
const tokens = (n: number) => n.toLocaleString('en-US');
const backendLabel: Record<AssessBackend, string> = { vulkan: 'llama.cpp (Vulkan)', cuda: 'llama.cpp (CUDA)', hip: 'llama.cpp (ROCm)', cpu: 'llama.cpp (processor only)' };
const knownOf = (w: WindowChoice): WindowKnown => (w.spilled ? 'measured' : w.basis === 'measured' ? 'measured' : w.basis === 'unknown' || !w.known ? 'not known' : 'estimate');
/** How a window's need is known, in plain words: a catalog run is always on another PC (the app writes no this-PC run yet). */
const windowWords = (w: WindowChoice): string => (w.spilled ? `went over your card's memory when measured at ${tokens(w.spilled.tokens)} tokens, on another PC` : w.basis === 'measured' ? (w.measured?.here ? 'measured on your card, on another PC' : 'measured on another card') : w.basis === 'between' ? 'estimate between two measurements' : w.basis === 'estimate' ? 'estimate' : 'not known');

export function freshWords(status: FreshView['status'], at: string | null, commit: string | null, reason?: string): string {
  switch (status) {
    case 'live': return `Read from Hugging Face just now, at commit ${short(commit)}.`;
    case 'saved': return `From the copy read on ${day(at)} at commit ${short(commit)}; nothing new was asked of Hugging Face.`;
    case 'offline': return `Couldn't reach Hugging Face${reason ? ` (${reason.replace(/\.$/, '')})` : ''}; showing what was read on ${day(at)} at commit ${short(commit)}.`;
    case 'paused': return `Lattice Aspect is paused, so nothing was sent to Hugging Face: this is the copy read on ${day(at)} at commit ${short(commit)}.`;
  }
}

export interface ViewInput {
  assessment: UserModelAssessment;
  open: HubOpen;
  plan: RunPlan;
  hardware: HardwareProfile | null;
  options: AssessOptions;
  fresh: FreshView;
  /** The owner's own page (agents and the voice are not: a gated repository then needs the owner). */
  owner: boolean;
  /** The owner has a token, and Hugging Face refused it the gated file (2026-11-24): his account has not accepted the terms. */
  termsNotAccepted?: boolean;
  /** App-recorded llama.cpp server starts (review H1, 2026-11-25): shown only as evidence sheets under Show the working,
   * never raising the verdict or altering the fit judgement. */
  starts?: readonly StartMatch[];
}

/** The owner has a token but his account has not accepted a gated model's terms (2026-11-24). */
export const TERMS_NOT_ACCEPTED_WHY = 'Your Hugging Face account has not accepted this model\'s terms yet: accept them on its page on Hugging Face, then open it again.';

/**
 * The view of one opened repository: the verdict reconciled with the window ladder (the ladder wins on whether and at what
 * window it fits, since Set it up saves its window), the run, how well (measured only, never worked out), the working.
 */
export function buildAssessmentView(i: ViewInput): AssessmentView {
  const a = i.assessment, raw = a.provenance.rawAssessment, plan = i.plan, hw = i.hardware;
  const cards = hw ? countedCards(hw) : [];
  const ladder = plan.ladder;
  const asked = plan.window !== null ? ladder?.options.find((w) => w.tokens === plan.window) : undefined;
  const freeGiB = plan.card ? ((plan.card.freeBytes ?? plan.card.totalBytes) ?? 0) / GIB : a.howToRun.expectedMemory.availableVramGiB;
  const needGiB = asked?.needBytes ? asked.needBytes / GIB : a.howToRun.expectedMemory.totalMaxGiB;
  let verdict: UserVerdict = a.canRun.verdict;
  let failure: FailureCategory = a.canRun.failureCategory;
  let detail: string | undefined;
  let byHand = false;
  const constraints = [...a.howToRun.constraintsAndRisks.map(plain)];
  const memoryRuled = verdict === 'likely-compatible' || verdict === 'compatible-with-changes' || verdict === 'insufficient-resources';
  const gguf = raw?.format === 'gguf';
  // the ladder wins (it is what Set it up saves) where it knows the answer
  if (gguf && ladder && asked?.known && memoryRuled && a.canRun.failureCategory !== 'unknown-architecture') {
    const runtimeSetup = raw?.runtimeSupport.status === 'conditional-setup';
    if (asked.fits) {
      if (verdict !== 'likely-compatible' && !runtimeSetup) constraints.push(`Two estimates differ: the analyser's figure says it is tight, and the window ladder says ${tokens(asked.tokens)} tokens fit ${plan.card ? `your ${shortCardName(plan.card.name)}` : 'the card'} with every layer on it. The ladder is what Set it up saves, so it is the one shown.`);
      verdict = runtimeSetup ? 'compatible-with-changes' : 'likely-compatible';
      failure = 'none';
    } else if (ladder.fits) {
      verdict = 'compatible-with-changes';
      failure = 'insufficient-memory';
      detail = CHANGE_WORDS.window;
    } else if (raw?.hardwareFit.status === 'cpu-offload' && raw.hardwareFit.practicallyUsable !== false) {
      // W1 (2026-11-25): nothing fits on the card, and the page never sets up a run with part on the processor, so it is not
      // "Runs here with a change": too large for the card, and the processor route said as a setting made by hand
      verdict = 'insufficient-resources';
      failure = 'insufficient-memory';
      byHand = true;
    } else if (raw?.hardwareFit.status === 'multi-gpu-split') {
      verdict = 'compatible-with-changes';
      failure = 'none';
      detail = CHANGE_WORDS.split;
    } else {
      verdict = 'insufficient-resources';
      failure = 'insufficient-memory';
    }
  } else if (verdict === 'compatible-with-changes' && raw?.hardwareFit.status === 'cpu-offload') {
    // the analyser alone says part on the processor (the ladder does not know the window): the same as above (W1)
    verdict = 'insufficient-resources';
    failure = 'insufficient-memory';
    byHand = raw.hardwareFit.practicallyUsable !== false;
  } else if (verdict === 'compatible-with-changes') {
    detail = raw?.hardwareFit.status === 'multi-gpu-split' ? CHANGE_WORDS.split : ladder?.fits && asked && !asked.fits ? CHANGE_WORDS.window : undefined;
  }
  // MG2 (the review of d39a9f57): the file's layout was not read (no header facts), so the window table cannot judge the
  // window shown. The analyser's figure (from config.json) does not decide a fit the table cannot show: whether it fits is
  // not known yet, and set-up is handed no window, so one-click chooses by its own ladder and rules
  const memNo = verdict === 'insufficient-resources' || failure === 'insufficient-memory' || ['cpu-offload', 'ram-only', 'exceeds-resources'].includes(raw?.hardwareFit.status ?? '');
  const layoutUnread = gguf && !!ladder && !!plan.card && !!asked && !asked.known && (memNo || verdict === 'likely-compatible') && a.canRun.failureCategory !== 'unknown-architecture';
  if (layoutUnread) { verdict = 'unknown-missing-evidence'; failure = 'missing-metadata'; detail = undefined; byHand = false; }
  // the vision projector selected (the review of d39a9f57): counted with it nothing fits, but set-up loads the file alone
  // (no projector lies beside it) and that fits, or fits only tightly: the change is leaving the projector out, which is what
  // set-up does, so it is "Runs here with a change", never "Too large" above a set-up that starts
  const withoutProjector = verdict === 'insufficient-resources' && !!i.options.projector && !plan.besideProjectorBytes && !!plan.launchCanFit;
  if (withoutProjector) { verdict = 'compatible-with-changes'; failure = 'insufficient-memory'; detail = CHANGE_WORDS.projector; byHand = false; }
  // "Tight, may spill" (the estimator's branch, the owner 2026-11-24): the verdict stays a fit, marked tight; with only a tight
  // window fitting and none chosen, the window waits for the person (never preset)
  const tightOnly = gguf && plan.needsChoice && memoryRuled && a.canRun.failureCategory !== 'unknown-architecture';
  if (tightOnly) { verdict = raw?.runtimeSupport.status === 'conditional-setup' ? 'compatible-with-changes' : 'likely-compatible'; failure = 'none'; detail = undefined; }
  const tight = tightOnly || (!!asked?.fits && !!asked.tight);
  // the owner's token was refused the gated file (2026-11-24): his account has not accepted the terms, so it is not judged
  if (i.owner && i.termsNotAccepted) { verdict = 'unknown-missing-evidence'; failure = 'gated-access'; detail = undefined; }
  // only a record the app wrote counts as this PC's (the server passes none yet): measured-same-card for anything else
  if (verdict === 'verified-working' && a.howWell.exactMeasured?.evidenceTier !== 'first-party-local') verdict = 'measured-same-card';
  const words = VERDICT_WORDS[verdict];
  const base = a.howToRun.dependencies.find((d) => d.kind === 'base-model')?.name ?? null;
  const unread = !hw;
  const notFound = a.provenance.cacheStatus === 'unavailable' && /\b404\b|not found/i.test(`${a.canRun.headline} ${a.canRun.explanation}`);
  // the need as the window table judged it (W1): the ladder's own figure against the card's room, margin and reserves taken off
  const room = gguf && asked?.known && !asked.fits && plan.card ? roomFacts(asked, plan.card) : null;
  const whyFacts: WhyFacts = { architecture: a.provenance.architecture, missing: a.provenance.missingEvidence, needGiB, freeGiB, base, format: raw?.format ?? null, notFound, savedAt: i.fresh.at, commit: i.fresh.commit, ...(room ? { room } : {}) };
  let why = failure !== 'none' ? failureWhy(failure, whyFacts) : '';
  if (byHand && failure === 'insufficient-memory') why = `${why} ${PROCESSOR_BY_HAND}`;
  if (layoutUnread) why = LAYOUT_UNREAD_WHY;
  if (withoutProjector) why = `${why} That counts the vision projector; Download and set up loads the model file alone, which fits${plan.launchBlock?.kind === 'tight' || plan.launchTight ? ' only tightly' : ''}${plan.launchBlock?.kind === 'asked' ? ' at a shorter window' : ''}.`;
  if (unread && verdict === 'unknown-missing-evidence') why = 'Lattice Aspect hasn\'t read this PC\'s graphics card yet, so whether it fits is not known.';
  if (failure === 'gated-access' && !i.owner) why = `${failureWhy('gated-access')} The owner must accept its terms on Hugging Face first.`;
  if (failure === 'gated-access' && i.owner && i.termsNotAccepted) why = TERMS_NOT_ACCEPTED_WHY;
  if (!why && verdict === 'compatible-with-changes' && !detail && raw?.runtimeSupport.status === 'conditional-setup') why = plain(raw.runtimeSupport.summary);
  // a measured verdict says what was measured, never the estimate beside it
  const ran = a.howWell.exactMeasured;
  if (!why && verdict === 'measured-same-card' && ran) why = `A recorded run on your card${ran.servedContextTokens ? ` held ${tokens(ran.servedContextTokens)} tokens` : ' worked'}; this PC itself has not run it.`;
  if (!why) why = verdict === 'likely-compatible' || (verdict === 'compatible-with-changes' && detail !== CHANGE_WORDS.window) || verdict === 'measured-same-card' ? (ladder ? plain(ladder.note) : plain(a.canRun.explanation)) : plain(a.canRun.explanation);
  if (verdict === 'compatible-with-changes' && detail === CHANGE_WORDS.window && ladder) {
    const fit = ladder.options.find((w) => w.fits);
    if (fit) why = `${why} ${tokens(fit.tokens)} tokens fit with every layer on the card.`;
  }
  if (tight && failure === 'none') {
    const top = ladder?.options.find((w) => w.tight);
    why = tightOnly ? `Only a tight window fits${top ? ` (${tokens(top.tokens)} tokens)` : ''}. ${TIGHT_WORDS} Choose a window under Show the working to set it up.` : `${why} ${TIGHT_WORDS}`;
  }

  // how it would run
  const backend: AssessBackend = (i.options.backend ?? (['vulkan', 'cuda', 'hip', 'cpu'].includes(a.howToRun.recommendedBackend ?? '') ? a.howToRun.recommendedBackend : a.howToRun.recommendedBackend === 'rocm' ? 'hip' : 'vulkan')) as AssessBackend;
  // the three answers agree (M1): nothing is said of how it would run when it cannot run, or cannot be read (gated without
  // the owner's token); a window whose fit is not known is said so
  const runnable = verdict !== 'unsupported-runtime' && failure !== 'gated-access' && !!plan.choice;
  const cardShort = plan.card ? shortCardName(plan.card.name) : null;
  const unknownWindow = !!asked && !asked.known;
  const how = runnable && plan.choice ? {
    choice: plan.choice.id, label: plan.choice.label, window: plan.window, card: plan.card?.name ?? null, cardId: plan.card?.id ?? null, engine: 'llama.cpp', backend,
    says: [plan.choice.label, plan.window ? `${tokens(plan.window)} tokens${unknownWindow ? ' (whether it fits is not known)' : asked?.tight ? ` (${TIGHT_LABEL.toLowerCase()})` : asked?.known && !asked.fits ? ' (does not fit)' : ''}` : plan.needsChoice ? 'a window for you to choose (only a tight one fits)' : 'window not known', cardShort ?? 'no graphics card read', backendLabel[backend]].join(' · '),
  } : null;
  // what Download and set up runs (M3): the file, the card and the window carried, at f16; anything else said first. MG1
  // (2026-11-25): the verdict, the window said here and what the press then does give one answer. The press is not offered
  // when the launch's own ladder blocks it as one-click would (plan.launchBlock), or when the page says "Too large".
  const kvNote = !!i.options.kv && i.options.kv !== 'f16';
  const beside = plan.besideProjectorBytes ?? 0;
  const block: { kind: 'tight' | 'none' | 'asked' | 'large'; window: number } | undefined = plan.launchBlock ?? (verdict === 'insufficient-resources' ? { kind: 'large', window: plan.window ?? 0 } : undefined);
  const launchWindow = block ? null : plan.launchWindow;
  const on = plan.card ? `your ${plan.card.name}` : 'this card';
  const launchNotes: string[] = [];
  // a projector already beside where the model is or lands: one-click's profile step loads it, so its window counts it
  if (how && beside) launchNotes.push(`Download and set up also loads the vision projector already beside the model (${(beside / GIB).toFixed(1)} GiB), so its window is judged with it.`);
  if (how && block) {
    // with no set-up offered there is no "afterwards": the KV type is a server set up by hand (the review of d39a9f57)
    if (kvNote && block.kind === 'tight') launchNotes.push(`Download and set up runs the standard KV cache (f16), not ${i.options.kv}, so its window is judged that way. The KV cache can be changed afterwards under Advanced › Servers.`);
    else if (kvNote && block.kind === 'none') launchNotes.push(`Download and set up runs the standard KV cache (f16), not ${i.options.kv}, so its window is judged that way. A server with the ${i.options.kv} KV cache can be set up by hand under Advanced › Servers.`);
  } else if (how && launchWindow !== null && launchWindow !== plan.window) {
    const why = [...(kvNote ? [`the standard KV cache (f16), not ${i.options.kv}`] : []), ...(i.options.projector && !beside ? ['the model file alone, without the vision projector'] : []), ...(beside && !i.options.projector ? ['the model file with the vision projector beside it'] : [])].join(' and ');
    if (why) launchNotes.push(`Download and set up runs ${why}, so it saves ${tokens(launchWindow)} tokens, ${i.options.window === launchWindow ? 'the window you chose' : 'the largest window that fits that way'}.${kvNote ? ' The KV cache can be changed afterwards under Advanced › Servers.' : ''}`);
  } else if (how && kvNote) launchNotes.push(`Download and set up runs the standard KV cache (f16), not ${i.options.kv}${launchWindow !== null ? ', at the same window' : ''}. The KV cache can be changed afterwards under Advanced › Servers.`);
  // the window chosen fits the launch only tightly where the page's own ladder did not say so (another KV type, the projector)
  if (how && !block && plan.launchTight && launchWindow !== null && !(asked?.tokens === launchWindow && asked.tight)) launchNotes.push(`As Download and set up loads it, ${tokens(launchWindow)} tokens is ${TIGHT_LABEL.toLowerCase()}.`);
  if (how && i.options.projector && !beside && launchWindow === plan.window) launchNotes.push('Download and set up fetches the model file alone, not the vision projector: Advanced › Models › From Hugging Face fetches it.');
  else if (how && i.options.projector && !beside) launchNotes.push('The vision projector is not fetched by Download and set up: Advanced › Models › From Hugging Face fetches it.');
  if (how && backend !== 'vulkan') launchNotes.push(`Download and set up uses the llama.cpp build it finds or installs (Vulkan when none is installed), not necessarily ${backendLabel[backend]}; a build is chosen afterwards under Advanced › Servers.`);
  // one-click's own words where it would block (shared/local-oneclick.ts, windowNeedsChoice): verbatim for a tight window,
  // which choosing offers the press; where no window fits, its first sentence, and the page's own end, since a window that
  // reads "does not fit" is never handed to a start from here
  const blockSays = !block ? '' : block.kind === 'tight'
    ? `No window fits ${on} plainly: only ${tokens(block.window)} tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.`
    : block.kind === 'none'
      ? `No window fits ${on} plainly: ${tokens(block.window)} tokens is unlikely to fit, so Download and set up is not offered. Choose a smaller file or a smaller model.`
      : block.kind === 'asked'
        ? ladder?.fits || ladder?.needsChoice
          ? `${tokens(block.window)} tokens does not fit ${on} by the estimate, so Download and set up is not offered at that window. Choose one that fits under Show the working.`
          : `${tokens(block.window)} tokens does not fit ${on}, and no window fits it plainly, so Download and set up is not offered. Choose a smaller file or a smaller model.`
        : 'It is too large for this PC, so Download and set up is not offered. Choose a smaller file or a smaller model.';
  const launch: AssessmentView['launch'] = how ? {
    choice: how.choice!, window: launchWindow, cardId: how.cardId, card: how.card, kv: 'f16', ...(plan.flashAttention ? { flashAttention: plan.flashAttention } : {}), notes: launchNotes,
    ...(block?.kind === 'tight' ? { needsChoice: true as const } : block ? { blocked: true as const } : {}),
    says: block
      ? blockSays
      : launchWindow !== null
        ? `Download and set up runs ${how.label} at ${tokens(launchWindow)} tokens${cardShort ? ` on your ${cardShort}` : ''}${launchNotes.length ? ', as said below' : ', as shown above'}.`
        : `Download and set up runs ${how.label}${cardShort ? ` on your ${cardShort}` : ''} and picks the window itself${i.options.window !== undefined ? ', not the one chosen here' : ''}, by its own rules, since no window can be judged here${launchNotes.length ? ' (as said below)' : ''}.`,
  } : null;

  // how well: measured only; a figure worked out from the files is never given
  const ex = a.howWell.exactMeasured, cmp = a.howWell.comparableEvidence;
  const rate = (n: number | null | undefined) => (n === null || n === undefined ? null : `about ${Math.round(n)} tokens a second`);
  let howWell: AssessmentView['howWell'];
  if (ex && (ex.decodeTokPerSec !== null || ex.evidenceTier)) {
    const here = ex.evidenceTier === 'first-party-local' && verdict === 'verified-working';
    const spd = rate(ex.decodeTokPerSec);
    howWell = { kind: here ? 'measured-here' : 'measured-your-card', figure: spd, atWindow: ex.servedContextTokens || null, source: ex.sourceName, url: ex.sourceUrl ?? null, date: ex.recordedAt?.slice(0, 10) ?? null, differs: [],
      says: here && !spd
        ? `Verified on this PC${ex.servedContextTokens ? ` at ${tokens(ex.servedContextTokens)} tokens` : ''}; speed not measured.`
        : `${here ? 'Measured on this PC' : 'Measured on your card, on another PC'}${spd ? `: ${spd}` : ''}${ex.servedContextTokens ? ` at ${tokens(ex.servedContextTokens)} tokens` : ''}.` };
  } else if (plan.choice?.measured) {
    // the catalog run's own window (the choice's, which its figure was read at), never the window asked (L6)
    howWell = { kind: 'measured-your-card', figure: plain(plan.choice.measured), atWindow: plan.choice.window, source: 'Lattice Aspect\'s catalog', url: null, date: null, differs: [], says: `Measured on your card, on another PC: ${plain(plan.choice.measured)}.` };
  } else if (cmp) {
    const spd = rate(cmp.decodeTokPerSec), build = cmp.otherBuild ? `the ${cmp.otherBuild} version` : 'it';
    howWell = { kind: cmp.sameCard ? 'measured-your-card-otherwise' : 'measured-other-card', figure: spd, atWindow: null, source: cmp.sourceName, url: cmp.sourceUrl ?? null, date: cmp.recordedAt?.slice(0, 10) ?? null, differs: cmp.differingAxes.map(plain),
      says: cmp.sameCard
        ? `${cmp.otherBuild ? 'This version is not measured' : 'Not measured set up like this'}. On your card, on another PC, ${build} ran${spd ? ` at ${spd}` : ''}; yours will differ.`
        : `Not measured on this card. On another card (${cmp.gpuName}) ${build} ran${spd ? ` at ${spd}` : ''}; yours will differ.` };
  } else {
    howWell = { kind: 'not-measured', figure: null, atWindow: null, source: null, url: null, date: null, differs: [], says: 'Not measured on this card.' };
  }

  // the working: memory, sources, ladder, constraints, selectors
  const mem = a.howToRun.expectedMemory;
  // the ladder's own arithmetic first (it is what Set it up saves), then the analyser's lines that add something
  const memLines = [
    ...(plan.projectorBytes && i.options.projector ? [`With the vision projector loaded for picture input: ${(plan.projectorBytes / GIB).toFixed(2)} GiB more (Download and set up does not fetch it).`] : []),
    ...(asked?.needBytes ? [`At ${tokens(asked.tokens)} tokens it needs about ${(asked.needBytes / GIB).toFixed(1)} GiB in all (${windowWords(asked)}), with ${asked.basis === 'measured' && asked.measured?.here ? '0.5' : '1'} GiB kept spare.`] : []),
    ...(plan.card ? [`Your ${plan.card.name}: ${((plan.card.totalBytes ?? 0) / GIB).toFixed(1)} GiB, ${plan.card.freeBytes !== null ? `${(plan.card.freeBytes / GIB).toFixed(1)} GiB free when it was read` : 'its free memory not read'}.`] : []),
    ...(asked?.fit.lines ?? []).map(plain),
    ...mem.lines.filter((l) => !(asked?.fit.lines.length && /^(Model weights|Weights)\b/i.test(l))),
  ];
  const sources: SourceSheet[] = [];
  if (ex) {
    const here = ex.evidenceTier === 'first-party-local' && verdict === 'verified-working';
    const spd = rate(ex.decodeTokPerSec);
    sources.push({ kind: 'measured', title: here ? (spd ? 'Measured on this PC' : 'Verified on this PC') : 'Measured on your card, on another PC', ...(raw?.targetGpu ? { card: raw.targetGpu.name } : {}), ...(ex.recordedAt ? { date: ex.recordedAt.slice(0, 10) } : {}), source: ex.sourceName, ...(ex.sourceUrl ? { url: ex.sourceUrl } : {}),
      lines: [...(spd ? [`Writes ${spd}.`] : here ? ['Started here and confirmed healthy; speed not measured.'] : []), ...(ex.prefillTokPerSec ? [`Reads prompts at ${rate(ex.prefillTokPerSec)}.`] : []), ...(ex.servedContextTokens ? [`At ${tokens(ex.servedContextTokens)} tokens.`] : []), ...(ex.peakVramGiB !== null ? [`Used ${ex.peakVramGiB} GiB of video memory.`] : []), plain(ex.runtimeSummary)] });
  }
  if (cmp) sources.push({ kind: 'measured-elsewhere', title: cmp.sameCard ? 'Measured on your card, on another PC' : 'Measured on another card', card: cmp.gpuName, ...(cmp.recordedAt ? { date: cmp.recordedAt.slice(0, 10) } : {}), differs: cmp.differingAxes.map(plain), source: cmp.sourceName, ...(cmp.sourceUrl ? { url: cmp.sourceUrl } : {}),
    lines: [...(rate(cmp.decodeTokPerSec) ? [`Wrote ${rate(cmp.decodeTokPerSec)}.`] : []), plain(cmp.runtimeSummary)] });
  if (asked || needGiB !== null) {
    sources.push({ kind: 'estimate', title: 'Estimate', lines: [
      ...(asked ? [`${asked.fits ? 'Fits' : asked.known ? 'Does not fit' : 'Not known whether it fits'} at ${tokens(asked.tokens)} tokens${plan.card ? ` on your ${shortCardName(plan.card.name)}` : ''}${asked.needBytes ? `: about ${(asked.needBytes / GIB).toFixed(1)} GiB needed` : ''}.`] : []),
      ...(a.howToRun.expectedMemory.basis === 'estimated' && mem.totalMaxGiB !== null ? [`The analyser's own figure at that window: about ${gibText(mem.totalMaxGiB)} GiB.`] : []),
      ESTIMATE_LINE,
    ] });
  }
  if (i.starts?.length) {
    for (const m of i.starts.slice(0, 3)) sources.push(startSourceSheet(m));
  }
  sources.push({ kind: 'repository', title: 'Read from Hugging Face', date: i.fresh.at?.slice(0, 10), source: i.open.repo, url: i.open.page,
    lines: [`Commit ${short(i.open.sha)}.`, ...(i.open.header?.read ? [`The layer facts, from the first megabyte of ${i.open.header.file}.`] : i.open.header?.problem ? [`The layer facts could not be read: ${i.open.header.problem.replace(/\.$/, '')}.`] : []), ...a.provenance.metadataSources.filter((m) => /config\.json|params\.json|adapter_config|model_index/.test(m)).map((m) => `${m.replace(/^hf-file:/, '')}, read at that commit.`)] });

  const rows: LadderRow[] = (ladder?.options ?? []).map((w) => ({ tokens: w.tokens, fits: w.fits, known: knownOf(w), how: w.tight ? `${TIGHT_LABEL} (${windowWords(w)})` : windowWords(w), needGiB: w.needBytes !== null ? Number((w.needBytes / GIB).toFixed(1)) : null, chosen: w.tokens === plan.window && (w.fits || !w.known), short: w.short, own: w.own, ...(w.tight ? { tight: true as const } : {}) }));
  const offered = i.open.choices.filter((c) => c.offered);
  const vendors = new Set(cards.map((c) => c.vendor));
  const backends: AssessBackend[] = ['vulkan', ...(vendors.has('nvidia') ? ['cuda' as const] : []), ...(vendors.has('amd') ? ['hip' as const] : []), 'cpu'];
  const selectors: AssessmentView['selectors'] = {
    card: cards.length ? { value: plan.card?.id ?? cards[0]!.id, options: cards.map((c) => ({ value: c.id, label: `${shortCardName(c.name)} · ${Math.round(((c.freeBytes ?? c.totalBytes) ?? 0) / GIB)} GiB` })) } : null,
    backend: { value: backend, options: backends.map((b) => ({ value: b, label: backendLabel[b] })) },
    choice: offered.length ? { value: plan.choice?.id ?? offered[0]!.id, options: offered.map((c) => ({ value: c.id, label: c.label })) } : null,
    window: rows.length ? { value: plan.window ?? rows[0]!.tokens, options: rows.map((r) => ({ value: r.tokens, label: `${tokens(r.tokens)} tokens${r.tight ? ` · ${TIGHT_LABEL.toLowerCase()}` : r.fits ? '' : r.known === 'not known' ? ' · not known' : ' · does not fit'}` })) } : null,
    kv: { value: i.options.kv ?? 'f16', options: [{ value: 'f16', label: 'f16 (standard)' }, { value: 'q8_0', label: 'q8_0 (half the memory)' }, { value: 'q4_0', label: 'q4_0 (a quarter)' }] },
    projector: { value: !!i.options.projector, offered: i.open.projectors > 0 },
  };
  const ranWindow = howWell.atWindow ?? how?.window;
  return {
    repo: i.open.repo, verdict, says: words.says, ...(tight ? { tight: true as const } : {}), ...(detail ? { detail } : tight ? { detail: TIGHT_LABEL.toLowerCase() } : verdict === 'verified-working' && ranWindow ? { detail: `Lattice Aspect ran it here (${howWell.date ?? 'date not recorded'}, ${tokens(ranWindow)} tokens)` } : {}),
    signal: words.signal, style: words.style, failure, why: plain(why), ...(failure === 'unsupported-runtime' && (raw?.format === 'safetensors-transformers' || raw?.format === 'quantized-vllm') ? { findGguf: `${i.open.name} GGUF` } : {}),
    how, howWell, memory: { lines: memLines, weightsGiB: mem.weightsGiB, needGiB: needGiB ?? null, freeGiB: freeGiB ?? null, basis: asked?.basis === 'measured' ? 'measured' : asked?.needBytes || mem.basis === 'estimated' ? 'estimated' : 'unknown', window: plan.window },
    ladder: rows, ladderNote: ladder ? plain(ladder.note) : null, constraints: [...new Set(constraints)].slice(0, 12), sources, selectors,
    changed: Object.values(i.options).some((v) => v !== undefined), launch, fresh: i.fresh, missing: a.provenance.missingEvidence.map(plain).slice(0, 8),
  };
}

/** What Download and set up is handed for the file chosen (M3): the run the answer shows, its window and card. The window is
 * the launch's (MG1): one the person chose that fits, or the largest that fits plainly; never a default that does not fit
 * plainly, and none while the press waits or is not offered (one-click then refuses in its own words if called anyway).
 * Without an answer (an older service), the file alone. */
export function launchChoice(ref: { repo: string; revision: string; choice: string }, v: Pick<AssessmentView, 'launch'> | undefined): { hub: { repo: string; revision: string; choice: string }; another: true; window?: number; card?: string } {
  const l = v?.launch && v.launch.choice === ref.choice ? v.launch : null;
  const window = l && !l.needsChoice && !l.blocked && l.window ? l.window : undefined;
  return { hub: ref, another: true, ...(window ? { window } : {}), ...(l?.cardId ? { card: l.cardId } : {}) };
}

// ------------------------------------------------------------------------------------------------ for agents and the voice

/** The verdict's why for agents and the voice, at most n characters: cut at the last full sentence that fits, so advice is
 * never cut mid-sentence (the review of d39a9f57); an ellipsis only when not even one sentence fits. */
export function clipWhy(t: string, n = 300): string {
  if (t.length <= n) return t;
  const head = t.slice(0, n);
  const end = Math.max(head.lastIndexOf('. '), head.endsWith('.') ? head.length - 1 : -1);
  return end > 0 ? t.slice(0, end + 1) : `${t.slice(0, n - 1)}…`;
}

/** What local_models_open adds for an agent (about 1.5 KB at most): the verdict, the run, set-up block when blocked or
 * waiting for a window choice, how well, the sources, freshness. */
export function agentAnswer(v: AssessmentView, redact: (s: string) => string = (s) => s): Record<string, unknown> {
  // every text from a repository or a record is redacted (the server passes its MCP redaction) and clipped (L7)
  const clip = (s: string | null | undefined, n: number) => { if (s === null || s === undefined) return null; const t = redact(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
  const setup = v.launch?.blocked
    ? { blocked: true, why: clipWhy(redact(v.launch.says)) }
    : v.launch?.needsChoice
      ? { needs_window_choice: true, why: clipWhy(redact(v.launch.says)) }
      : undefined;
  return {
    can_run: { verdict: v.verdict, says: v.detail ? `${v.says}: ${v.detail}` : v.says, why: clipWhy(redact(v.why)) },
    how: v.how ? { choice: clip(v.how.choice, 300), label: clip(v.how.label, 80), window: v.how.window, card: clip(v.how.card, 80), engine: v.how.engine, backend: v.how.backend } : null,
    ...(setup ? { setup } : {}),
    how_well: { kind: v.howWell.kind, figure: clip(v.howWell.figure, 120), at_window: v.howWell.atWindow, source: clip(v.howWell.source, 120), url: clip(v.howWell.url, 200) },
    sources: v.sources.slice(0, 4).map((s) => ({ kind: s.kind, title: s.title, ...(s.card ? { card: clip(s.card, 80) } : {}), ...(s.date ? { date: s.date } : {}), ...(s.differs?.length ? { differs: s.differs.slice(0, 3).map((d) => clip(d, 80)) } : {}), ...(s.url ? { url: clip(s.url, 200) } : {}) })),
    fresh: { status: v.fresh.status, at: v.fresh.at, commit: v.fresh.commit },
  };
}

/** The words an agent and the voice are given for a repository Hugging Face does not list without a sign-in, or does not
 * have (L1, review of 2026-11-24). They never use the owner's token, and Hugging Face answers a private repository and a
 * missing one alike, so the words are the same whatever is saved: not found, check the name. A gated repository it does
 * list is judged as gated instead ("accept its terms"). */
export const NOT_FOUND_WHY = 'Not found on Hugging Face: no public repository has that name. Check the spelling; a private repository can be opened only by the owner, in Local models on the PC.';
export function notFoundAnswer(): Record<string, unknown> {
  return {
    can_run: { verdict: 'unknown-missing-evidence', says: VERDICT_WORDS['unknown-missing-evidence'].says, why: NOT_FOUND_WHY },
    how: null, how_well: { kind: 'not-measured', figure: null, at_window: null, source: null, url: null }, sources: [], fresh: null,
  };
}

/** The voice's sentence: "It should run on your RTX 4080 SUPER at 131,072 tokens. That's an estimate: nobody has measured it
 * on this card." When set-up is blocked or waiting for a tight-window choice, the voice carries the page's own sentence. */
export function spokenAnswer(v: AssessmentView, redact: (s: string) => string = (s) => s): string {
  const on = v.how?.card ? `your ${shortCardName(v.how.card)}` : 'this PC';
  const at = v.how?.window ? ` at ${tokens(v.how.window)} tokens` : '';
  const ranWin = v.howWell.atWindow ?? v.how?.window;
  const atRan = ranWin ? ` at ${tokens(ranWin)} tokens` : '';
  const why = clipWhy(redact(v.why));
  const block = v.launch?.blocked || v.launch?.needsChoice ? clipWhy(redact(v.launch.says)) : null;
  switch (v.verdict) {
    case 'verified-working': return `It's verified on this PC: Lattice Aspect ran it here${atRan}.${block ? ` ${block}` : ''}`;
    case 'measured-same-card': return `It should run on ${on}${at}: it was measured on your card, on another PC.${block ? ` ${block}` : ''}`;
    case 'likely-compatible': return block ?? `It should run on ${on}${at}. That's an estimate: nobody has measured it on this card.`;
    case 'compatible-with-changes': return `It runs here with a change${v.detail ? `: ${v.detail}` : ''}. ${why}${block ? ` ${block}` : ''}`;
    case 'unsupported-runtime': return `Lattice Aspect's engine can't run this. ${why}`;
    case 'insufficient-resources': return `It's too large for this PC. ${why}`;
    case 'unknown-missing-evidence': return `I can't tell yet. ${why}`;
  }
}

// ------------------------------------------------------------------------------------------------ Compare (Model Intelligence slice 3)

export interface CompareItemView {
  target: string;
  repo: string;
  rank: number;
  opened?: HubOpen & { assessment: AssessmentView; termsNotAccepted?: true };
  assessment?: AssessmentView;
  error?: string;
}

export interface CompareResultView {
  items: CompareItemView[];
  card?: string;
  rankedBy: string;
}

const COMPARE_VERDICT_RANK: Readonly<Record<UserVerdict, number>> = Object.freeze({
  'verified-working': 0,
  'measured-same-card': 1,
  'likely-compatible': 2,
  'compatible-with-changes': 3,
  'unknown-missing-evidence': 4,
  'insufficient-resources': 5,
  'unsupported-runtime': 6,
});

/** Numeric decode tok/s ONLY when measured on this PC or this card elsewhere; never another card or an estimate. */
function measuredThisCardSpeed(v: AssessmentView | undefined): number {
  if (!v) return -1;
  if (v.howWell.kind !== 'measured-here' && v.howWell.kind !== 'measured-your-card') return -1;
  const f = v.howWell.figure ?? '';
  const m = /(\d+(?:\.\d+)?)\s*(?:tokens?\s+a\s+second|tok\/s)/i.exec(f);
  return m ? Number(m[1]) : -1;
}

/** Longest window that fits plainly (neither blocked nor waiting on a tight-window choice). */
function plainFitWindow(v: AssessmentView | undefined): number {
  const l = v?.launch;
  if (!l || l.blocked || l.needsChoice || !l.window) return 0;
  return l.window;
}

/** Chosen choice's total size in bytes, for the final tie-breaker (larger file first when fit, window and speed tie). */
function chosenFileBytes(item: Pick<CompareItemView, 'opened' | 'assessment'>): number {
  const o = item.opened;
  if (!o) return 0;
  const id = item.assessment?.how?.choice ?? o.pick?.id;
  const c = id ? o.choices.find((x) => x.id === id) : o.choices.find((x) => x.offered);
  return c?.totalBytes ?? 0;
}

/** Fit class for Compare (review M2, 2026-11-25): whether set-up fits plainly always outranks a verdict whose set-up is
 * blocked or tight-only, so a model that does not fit never ranks above one that does. */
function compareFitClass(item: Pick<CompareItemView, 'assessment'>): number {
  const v = item.assessment;
  if (!v) return 5;
  if (v.verdict === 'unsupported-runtime') return 4;
  const l = v.launch;
  if (l?.blocked || v.verdict === 'insufficient-resources') return 3;
  if (l?.needsChoice) return 1;
  if (l && l.window !== null && l.window > 0) return 0;
  if (v.verdict === 'unknown-missing-evidence' || (l && l.window === null)) return 2;
  return 3;
}

/**
 * Rank 1–3 compared models (Model Intelligence slice 3, updated 2026-11-25 for review M2):
 *  1. Fit class (set-up offered at a plain window < waits for a tight-window choice < can't tell < blocked or too large < unsupported < errors),
 *  2. Verdict tier (verified on this PC -> measured on your card -> should run -> runs with a change -> can't tell -> too large -> can't run),
 *  3. Longest plain-fit window descending (tight-only or blocked counts as 0),
 *  4. Measured speed on this card descending (if any),
 *  5. Larger chosen file descending,
 *  6. Repository name as a deterministic tie-breaker.
 */
export function rankCompared(items: readonly Omit<CompareItemView, 'rank'>[]): CompareItemView[] {
  const sorted = [...items].sort((a, b) => {
    const fa = compareFitClass(a), fb = compareFitClass(b);
    if (fa !== fb) return fa - fb;
    const va = a.assessment ? (COMPARE_VERDICT_RANK[a.assessment.verdict] ?? 8) : 9;
    const vb = b.assessment ? (COMPARE_VERDICT_RANK[b.assessment.verdict] ?? 8) : 9;
    if (va !== vb) return va - vb;
    const wa = plainFitWindow(a.assessment), wb = plainFitWindow(b.assessment);
    if (wa !== wb) return wb - wa;
    const sa = measuredThisCardSpeed(a.assessment), sb = measuredThisCardSpeed(b.assessment);
    if (sa !== sb) return sb - sa;
    const ba = chosenFileBytes(a), bb = chosenFileBytes(b);
    if (ba !== bb) return bb - ba;
    return a.repo.localeCompare(b.repo, 'en');
  });
  return sorted.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

/** Compact compare answer for agents and voice data (keeps every item's verdict, run, setup block and error). */
export function agentCompareAnswer(res: CompareResultView, redact: (s: string) => string = (s) => s): Record<string, unknown> {
  const clip = (s: string | null | undefined, n: number) => { if (s === null || s === undefined) return null; const t = redact(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
  return {
    ranked_by: res.rankedBy,
    ...(res.card ? { card: clip(res.card, 80) } : {}),
    models: res.items.map((item) => {
      if (!item.assessment) return { rank: item.rank, repo: clip(item.repo, 200), error: clip(item.error ?? 'Could not be checked.', 240) };
      const v = item.assessment;
      const bytes = chosenFileBytes(item);
      const ans = agentAnswer(v, redact);
      return {
        rank: item.rank,
        repo: clip(item.repo, 200),
        ...(item.opened?.sha ? { revision: item.opened.sha } : {}),
        ...(item.opened?.licence ? { licence: clip(item.opened.licence, 80) } : {}),
        ...(bytes > 0 ? { size_gib: Number((bytes / GIB).toFixed(1)) } : {}),
        ...ans,
      };
    }),
  };
}

/** Short spoken summary of a side-by-side compare for voice talk. */
export function spokenCompareAnswer(res: CompareResultView, redact: (s: string) => string = (s) => s): string {
  const good = res.items.filter((i) => i.assessment);
  if (!good.length) return `None of those could be checked: ${res.items.map((i) => `${redact(i.repo)} (${clipWhy(redact(i.error ?? 'failed'), 120)})`).join('; ')}.`;
  const parts = res.items.map((i) => {
    const shortName = redact(i.repo.includes('/') ? i.repo.slice(i.repo.indexOf('/') + 1) : i.repo);
    if (!i.assessment) return `${i.rank}. ${shortName}: could not be checked (${clipWhy(redact(i.error ?? 'error'), 100)})`;
    const v = i.assessment;
    const at = v.how?.window && !v.launch?.blocked && !v.launch?.needsChoice ? ` at ${tokens(v.how.window)} tokens` : '';
    const spd = (v.howWell.kind === 'measured-here' || v.howWell.kind === 'measured-your-card') && v.howWell.figure ? `, ${redact(v.howWell.figure)}` : '';
    const block = v.launch?.blocked || v.launch?.needsChoice ? ` (${clipWhy(redact(v.launch.says), 120)})` : '';
    const says = /^Lattice Aspect\b/.test(v.says) ? v.says : `${v.says[0]!.toLowerCase()}${v.says.slice(1)}`;
    return `${i.rank}. ${shortName}: ${says}${at}${spd}${block}`;
  });
  return `Compared ${res.items.length}: ${parts.join('. ')}.`;
}

// ------------------------------------------------------------------------------------------------ Evidence (Model Intelligence slice 4)

/** One llama.cpp server start recorded by Lattice Aspect when /health and /props answered (review H1 & M1, 2026-11-25).
 * Proves only that this server started and answered /health + /props; never proves every layer was on the card or no spill. */
export interface LocalStartRecord {
  id: string;
  installId: string;
  modelId: string;
  repo?: string;
  revision?: string;
  fileName?: string;
  fileBytes?: number;
  sha256?: string;
  quantization?: string;
  gpuName: string;
  gpuVendor: IntelGpuVendor;
  gpuDeviceId?: string;
  backend: IntelBackend;
  build: string;
  requestedContextTokens: number;
  servedContextTokens: number;
  kvCacheType: string;
  flashAttention: 'on' | 'off' | 'auto';
  slots: number;
  vision?: boolean;
  loadSeconds?: number;
  profileId?: string;
  recordedAt: string;
}

export interface StartMatch {
  record: LocalStartRecord;
  /** True ONLY when `record.installId` equals this installation's own `install.id` (review M1). */
  onThisPc: boolean;
}

/** Honest evidence sheet for a recorded server start (review H1, M1, L1): never claims "Verified on this PC", never
 * claims every layer was on the card, and explicitly names the file and repository. */
export function startSourceSheet(m: StartMatch): SourceSheet {
  const r = m.record;
  const where = m.onThisPc ? 'on this PC' : 'on another PC';
  const fileLine = r.fileName || r.repo ? `File: ${[r.fileName, r.repo ? `(${r.repo})` : ''].filter(Boolean).join(' ')}.` : undefined;
  const cfg = [
    `llama-cpp / ${r.backend}`,
    r.build ? `build ${r.build}` : '',
    r.kvCacheType ? `KV ${r.kvCacheType}` : '',
    r.flashAttention ? `flash attention ${r.flashAttention}` : '',
    `${r.slots} ${r.slots === 1 ? 'slot' : 'slots'}`,
  ].filter(Boolean).join(' · ');
  return {
    kind: 'started',
    title: m.onThisPc ? 'Started on this PC' : 'Started on another PC',
    card: r.gpuName,
    date: r.recordedAt.slice(0, 10),
    source: m.onThisPc ? 'Lattice Aspect on this PC' : 'Copied start record (another installation)',
    lines: [
      `Lattice Aspect started llama-server for this file ${where} and it answered /health and /props, serving ${tokens(r.servedContextTokens)} tokens.`,
      'Whether every layer was on the card and whether memory spilled were not checked; speed was not measured.',
      ...(fileLine ? [fileLine] : []),
      ...(cfg ? [plain(cfg)] : []),
    ],
  };
}

export interface EvidenceQuery {
  repo?: string;
  revision?: string;
  file?: string;
  sha256?: string;
}

export interface EvidenceView {
  query: EvidenceQuery;
  /** True only when at least one app-written measured-fit record on this PC matched (never for unmeasured start records). */
  verifiedHere: boolean;
  sources: SourceSheet[];
  savedCopy: { at: string; commit: string; repo: string } | null;
  note?: string;
}

/** Build the evidence sheets for GET /api/local/models/evidence (zero network, same SourceSheet format as ModelVerdict).
 * Expects `records` to already have `elsewhereOnly` applied so only app-written measured-fit records keep `measuredOnThisPc: true`. */
export function buildEvidenceView(i: {
  query: EvidenceQuery;
  records: readonly BenchmarkRecord[];
  starts?: readonly StartMatch[];
  hardware?: HardwareProfile | null;
  savedCopy?: { at: string; commit: string; repo: string; metadataSources?: readonly string[] } | null;
}): EvidenceView {
  const cards = i.hardware ? countedCards(i.hardware) : [];
  const sameCard = (r: BenchmarkRecord) => cards.some((c) => {
    if (r.hardware.gpu.vendor !== c.vendor) return false;
    const g = i.hardware!.gpus.find((x) => x.id === c.id);
    if (r.hardware.gpu.deviceId && g?.deviceId) return r.hardware.gpu.deviceId.toLowerCase() === g.deviceId.toLowerCase();
    return r.hardware.gpu.name.toLowerCase().includes(shortCardName(c.name).toLowerCase()) || c.name.toLowerCase().includes(r.hardware.gpu.name.toLowerCase());
  });
  const sorted = [...i.records].sort((a, b) => {
    const ha = a.provenance.evidenceTier === 'first-party-local' && a.provenance.measuredOnThisPc === true ? 0 : sameCard(a) ? 1 : 2;
    const hb = b.provenance.evidenceTier === 'first-party-local' && b.provenance.measuredOnThisPc === true ? 0 : sameCard(b) ? 1 : 2;
    if (ha !== hb) return ha - hb;
    return b.provenance.recordedAt.localeCompare(a.provenance.recordedAt);
  });
  const verifiedHere = sorted.some((r) => r.provenance.evidenceTier === 'first-party-local' && r.provenance.measuredOnThisPc === true && r.outcome.status === 'success' && r.metrics.measurements.length > 0);
  const sources: SourceSheet[] = [];
  // App-recorded server starts first (this PC before copied-from-another-PC), explicitly distinct from measured/verified fits
  const sortedStarts = [...(i.starts ?? [])].sort((a, b) => (a.onThisPc === b.onThisPc ? b.record.recordedAt.localeCompare(a.record.recordedAt) : a.onThisPc ? -1 : 1));
  for (const m of sortedStarts.slice(0, 6)) sources.push(startSourceSheet(m));
  for (const r of sorted.slice(0, 12)) {
    const here = r.provenance.evidenceTier === 'first-party-local' && r.provenance.measuredOnThisPc === true && r.metrics.measurements.length > 0;
    const onThisCard = here || sameCard(r);
    const dec = r.metrics.measurements.find((m) => m.decodeTokPerSec !== undefined)?.decodeTokPerSec;
    const pre = r.metrics.measurements.find((m) => m.prefillTokPerSec !== undefined)?.prefillTokPerSec;
    const ctx = r.context.servedTokens ?? r.context.configuredTokens;
    const fileLine = r.fileName || r.repo ? `File: ${[r.fileName, r.repo ? `(${r.repo})` : ''].filter(Boolean).join(' ')}.` : undefined;
    const lines: string[] = [];
    if (dec !== undefined) lines.push(`Writes about ${Math.round(dec)} tokens a second.`);
    if (pre !== undefined) lines.push(`Reads prompts at about ${Math.round(pre)} tokens a second.`);
    if (ctx) lines.push(`Served window: ${tokens(ctx)} tokens.`);
    if (fileLine) lines.push(fileLine);
    if (r.outcome.status !== 'success') lines.push(`Outcome: ${plain(r.outcome.summary)}`);
    if (r.metrics.peakVramGiB !== undefined) lines.push(`Used ${r.metrics.peakVramGiB} GiB of video memory.`);
    const cfg = [
      `${r.runtime.engine} / ${r.runtime.backend}`,
      r.runtime.version ? `build ${r.runtime.version}` : '',
      r.runtime.kvCacheType ? `KV ${r.runtime.kvCacheType}` : '',
      r.runtime.flashAttention ? `flash attention ${r.runtime.flashAttention}` : '',
      r.runtime.concurrentRequests ? `${r.runtime.concurrentRequests} ${r.runtime.concurrentRequests === 1 ? 'slot' : 'slots'}` : '',
    ].filter(Boolean).join(' · ');
    if (cfg) lines.push(plain(cfg));
    sources.push({
      kind: onThisCard ? 'measured' : 'measured-elsewhere',
      title: here
        ? 'Measured on this PC'
        : onThisCard
          ? 'Measured on your card, on another PC'
          : 'Measured on another card',
      card: r.hardware.gpu.name,
      date: r.provenance.recordedAt.slice(0, 10),
      source: r.provenance.sourceName,
      ...(r.provenance.sourceUrl ? { url: r.provenance.sourceUrl } : {}),
      ...(!onThisCard ? { differs: [`Different graphics card (${r.hardware.gpu.name})`] } : {}),
      lines,
    });
  }
  const savedCopy = i.savedCopy ? { at: i.savedCopy.at, commit: i.savedCopy.commit, repo: i.savedCopy.repo } : null;
  if (i.savedCopy) {
    sources.push({
      kind: 'repository',
      title: 'Saved copy from Hugging Face',
      date: i.savedCopy.at.slice(0, 10),
      source: i.savedCopy.repo,
      url: `https://huggingface.co/${i.savedCopy.repo}`,
      lines: [
        `Commit ${short(i.savedCopy.commit)}.`,
        'Stored on this PC when opened earlier; reading evidence never contacts Hugging Face.',
      ],
    });
  }
  return {
    query: i.query,
    verifiedHere,
    sources,
    savedCopy,
    ...(!sources.length ? { note: 'No measurements or recorded starts on this PC exist for this model yet.' } : {}),
  };
}

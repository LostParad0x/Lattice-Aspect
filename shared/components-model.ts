import { z } from 'zod';
import type { ComponentActionDef, ComponentRecord, ComponentReplyDef, ComponentTypeDef } from './components.js';
// components-plan.ts, like this file, imports only types from components.ts: no cycle at run time
import { echo } from './components-plan.js';

/**
 * The model comparison card (Phase 2, component 4, 2026-11-26; docs/COMPONENTS.md "Model comparison card"): one to three
 * models as Lattice judged them for this PC, placed in an agent's conversation by the service (the agent's
 * local_models_compare, local_models_download or local_models_setup, wired in Model Intelligence's own files). Its press is
 * the person's authorization for a download or a set-up (the owner’s decision 8; 2026-11-26, "Yes, card for all"). Everything in
 * it is Lattice's own: no agent-written field. The press takes what it acts on from the record, and its one choice (the
 * window, for Download and set up) only when the record offers that exact window.
 *
 * Two types, one body and one renderer (the corrections of 2026-11-26, the owner’s "Yes, as recommended"): model-choice, an agent's
 * download or set-up proposal, waits for the person (counted with questions and plan reviews toward 3 a turn and 50 open);
 * model-compare, an agent's comparison, is informational: it does not wait and counts toward neither, only toward its own 3 a
 * turn and its own 500. A press on either acts the same way. A model-choice record of version 1 (this branch's first build,
 * never installed) is shown as its text, never rewritten.
 *
 * A candidate is one of three kinds (its source): a Hugging Face repository's choice (judged by Model Intelligence's
 * assessment), a catalog model, or the one-press pick (no model named; judged by the one-press setup's own plan); each keeps
 * the graphics card the agent asked for. Windows: only rows that fit plainly or are tight are listed, never one that does not
 * fit; the launch window and the agent's suggested window are never tight; a tight window is only ever the person's own pick.
 *
 * Actions: download-1..3 (files only; repeatable: a second press resumes, never overwrites; not for the one-press pick) and
 * setup-1..3 (Download and set up; not repeatable; takes the window as its option). A done press closes the card (acted); its
 * other actions stay offered while they apply. Reply: chosen, the person telling the agent which they would use.
 *
 * This file imports only types from components.ts, which registers these types: no cycle when either is loaded first.
 */

export const MODEL_CHOICE_TYPE = 'model-choice';
export const MODEL_COMPARE_TYPE = 'model-compare';
export const MODEL_TYPES: readonly string[] = [MODEL_CHOICE_TYPE, MODEL_COMPARE_TYPE];
export const MODEL_EVIDENCE_KIND = 'model-assessment';
export const MODEL_EVIDENCE_BYTES = 32_000;
export const MODEL_INTERACTIONS = 16;
export const MODEL_CANDIDATES_MAX = 3;
/** The ends of jobs a press started, as many as the card keeps. */
export const MODEL_ENDED_MAX = 8;
/** What the card says about who can press it (the owner’s answer 2, 2026-11-26): no owner name, the person is "you". */
export const MODEL_PRESS_WORDS = 'Runs on this PC when you press it. An agent running unconfined as you on this PC could also press it, as it could start a download itself.';
const L = { repo: 120, revision: 64, choice: 200, id: 200, card: 80, name: 200, label: 200, verdict: 40, rankedBy: 300, cardName: 120, notice: 300, path: 600, windows: 16, detail: 300, engine: 120 } as const;
export const MODEL_BODY_LIMITS = L;
const WINDOW = z.number().int().min(512).max(4_194_304);

/** Where a candidate comes from, and so what judges it and what a press calls. card: the graphics card asked for. */
export type ModelSource =
  | { kind: 'hub'; repo: string; revision: string; choice: string; card?: string }
  | { kind: 'catalog'; id: string; card?: string }
  | { kind: 'pick'; model: string; present?: string; card?: string };
/** One candidate as the card keeps it: its source and what was shown when it was placed. */
export interface ModelCandidate {
  source: ModelSource;
  /** The repository, or the model's name. */
  name: string;
  label: string; rank: number; verdict: string;
  /** The window Download and set up runs when nothing is picked (never a tight one); null when it waits for a choice or
   * cannot run. */
  launchWindow: number | null;
  /** The windows the person may pick (rows that fit plainly or are tight, never one that does not fit), and of them the
   * tight ones ("Tight, may spill"): offered, never chosen for the person. */
  windows: number[]; tight: number[];
  /** Download and set up is not offered here (no window fits), with why; or only a tight window fits and one must be picked. */
  blocked?: string; needsChoice?: true;
  /** Its files are on this PC already: the model file's path. Download is then not offered. */
  here?: string;
  /** Bytes still to fetch (a catalog model or the one-press pick, from the plan). */
  missing?: number;
  /** Deployment settings shown on the card (engine/backend and flash attention), checked on press. */
  engine?: string;
  flashAttention?: 'on' | 'off' | 'auto';
}
/** Who asked: an agent's compare, or its download or setup proposal with the window it suggested (kept only when the card
 * offers it plainly: never tight, never one that does not fit). */
export type ModelMadeBy = { tool: 'compare' } | { tool: 'download' | 'setup'; window?: number };
/** How a job a press started ended, written by the end hooks (Model Intelligence's onSetFinished and onRunFinished). */
export interface ModelEnded { job: string; state: 'done' | 'failed' | 'cancelled' | 'stopped'; detail?: string }
export interface ModelChoiceBody {
  candidates: ModelCandidate[];
  rankedBy: string;
  /** The graphics card it was judged for. */
  cardName?: string;
  madeBy: ModelMadeBy;
  /** What changed since, in Lattice's words (a new commit on Hugging Face, a new verdict), written with a refused press. */
  notice?: string;
  ended?: ModelEnded[];
}

const card = z.string().min(1).max(L.card).optional();
const source = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('hub'), repo: z.string().min(3).max(L.repo), revision: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), choice: z.string().min(1).max(L.choice), card }).strict(),
  z.object({ kind: z.literal('catalog'), id: z.string().min(1).max(L.id), card }).strict(),
  z.object({ kind: z.literal('pick'), model: z.string().min(1).max(L.id), present: z.string().min(1).max(L.path).optional(), card }).strict(),
]);
/** A window offered plainly: listed and not tight. */
const plainly = (c: Pick<ModelCandidate, 'windows' | 'tight'>, w: number) => c.windows.includes(w) && !c.tight.includes(w);
const candidate = z.object({
  source, name: z.string().min(1).max(L.name), label: z.string().min(1).max(L.label), rank: z.number().int().min(1).max(MODEL_CANDIDATES_MAX), verdict: z.string().min(1).max(L.verdict),
  launchWindow: WINDOW.nullable(), windows: z.array(WINDOW).max(L.windows), tight: z.array(WINDOW).max(L.windows),
  blocked: z.string().min(1).max(L.notice).optional(), needsChoice: z.literal(true).optional(), here: z.string().min(1).max(L.path).optional(), missing: z.number().int().min(0).optional(),
  engine: z.string().min(1).max(L.engine).optional(), flashAttention: z.enum(['on', 'off', 'auto']).optional(),
}).strict().superRefine((c, ctx) => {
  // the window rule held by the record itself: a tight row is a listed one, and the launch window is offered plainly
  if (c.tight.some((w) => !c.windows.includes(w))) ctx.addIssue({ code: 'custom', message: 'A tight window is one the card lists.', path: ['tight'] });
  if (c.launchWindow !== null && !plainly(c, c.launchWindow)) ctx.addIssue({ code: 'custom', message: 'The launch window is listed and not tight.', path: ['launchWindow'] });
});
const ended = z.object({ job: z.string().min(1).max(L.id), state: z.enum(['done', 'failed', 'cancelled', 'stopped']), detail: z.string().max(L.detail).optional() }).strict();
const modelBody = (tools: ReadonlyArray<ModelMadeBy['tool']>) => z.object({
  candidates: z.array(candidate).min(1).max(MODEL_CANDIDATES_MAX), rankedBy: z.string().max(L.rankedBy), cardName: z.string().max(L.cardName).optional(),
  madeBy: z.discriminatedUnion('tool', [z.object({ tool: z.literal('compare') }).strict(), z.object({ tool: z.enum(['download', 'setup']), window: WINDOW.optional() }).strict()]),
  notice: z.string().max(L.notice).optional(), ended: z.array(ended).max(MODEL_ENDED_MAX).optional(),
}).strict().superRefine((b, ctx) => {
  if (!tools.includes(b.madeBy.tool)) ctx.addIssue({ code: 'custom', message: 'This kind of card is not made by that tool.', path: ['madeBy'] });
  // the agent's suggested window, kept only when every candidate offers it plainly (never tight, never one that does not fit)
  const w = 'window' in b.madeBy ? b.madeBy.window : undefined;
  if (w !== undefined && !b.candidates.every((c) => plainly(c, w))) ctx.addIssue({ code: 'custom', message: 'The suggested window is one the card offers, and not tight.', path: ['madeBy', 'window'] });
});

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);
const tokens = (n: number) => n.toLocaleString('en-US');
/** The candidate an action names (download-2, setup-3), or undefined. */
export const candidateOf = (body: ModelChoiceBody, action: string): { index: number; c: ModelCandidate } | undefined => {
  const m = /^(?:download|setup)-([1-3])$/.exec(action), i = m ? Number(m[1]) - 1 : -1, c = body.candidates[i];
  return c ? { index: i, c } : undefined;
};
function fitSource(s: ModelSource): ModelSource {
  const c = s.card ? { card: s.card.slice(0, L.card) } : {};
  if (s.kind === 'hub') return { kind: 'hub', repo: s.repo.slice(0, L.repo), revision: s.revision.slice(0, L.revision), choice: s.choice.slice(0, L.choice), ...c };
  if (s.kind === 'catalog') return { kind: 'catalog', id: s.id.slice(0, L.id), ...c };
  return { kind: 'pick', model: s.model.slice(0, L.id), ...(s.present ? { present: s.present.slice(0, L.path) } : {}), ...c };
}
/**
 * Each string cut to its field's length, and the window rule applied (the placement builds bodies with this): only listed rows
 * are tight, a launch window not offered plainly is dropped (null), and the agent's window is kept only when every candidate
 * offers it plainly.
 */
export function fitModelBody(raw: ModelChoiceBody): ModelChoiceBody {
  const candidates = raw.candidates.slice(0, MODEL_CANDIDATES_MAX).map((c): ModelCandidate => {
    const windows = c.windows.slice(0, L.windows), tight = c.tight.filter((w) => windows.includes(w));
    return {
      source: fitSource(c.source), name: cut(oneLine(c.name), L.name) || 'model', label: cut(oneLine(c.label), L.label) || cut(oneLine(c.name), L.label) || 'model', rank: c.rank, verdict: c.verdict.slice(0, L.verdict),
      launchWindow: c.launchWindow !== null && plainly({ windows, tight }, c.launchWindow) ? c.launchWindow : null, windows, tight,
      ...(c.blocked ? { blocked: cut(oneLine(c.blocked), L.notice) } : {}), ...(c.needsChoice ? { needsChoice: true as const } : {}), ...(c.here ? { here: c.here.slice(0, L.path) } : {}), ...(c.missing !== undefined ? { missing: c.missing } : {}),
      ...(c.engine ? { engine: cut(oneLine(c.engine), L.engine) } : {}), ...(c.flashAttention ? { flashAttention: c.flashAttention } : {}),
    };
  });
  const w = 'window' in raw.madeBy ? raw.madeBy.window : undefined;
  const madeBy: ModelMadeBy = raw.madeBy.tool === 'compare' ? { tool: 'compare' } : { tool: raw.madeBy.tool, ...(w !== undefined && candidates.every((c) => plainly(c, w)) ? { window: w } : {}) };
  return {
    candidates, rankedBy: cut(oneLine(raw.rankedBy), L.rankedBy), ...(raw.cardName ? { cardName: cut(oneLine(raw.cardName), L.cardName) } : {}), madeBy,
    ...(raw.notice ? { notice: cut(oneLine(raw.notice), L.notice) } : {}), ...(raw.ended?.length ? { ended: raw.ended.slice(-MODEL_ENDED_MAX).map((e) => ({ job: e.job.slice(0, L.id), state: e.state, ...(e.detail ? { detail: cut(oneLine(e.detail), L.detail) } : {}) })) } : {}),
  };
}

const download = (n: 1 | 2 | 3): ComponentActionDef<ModelChoiceBody> => ({
  label: `Download ${n}`, repeatable: true, closes: true,
  // the one-press pick has no Download of its own: its set-up fetches what it needs, and it may be on this PC already
  offered: (b) => { const c = b.candidates[n - 1]; return !!c && c.source.kind !== 'pick' && !c.here; },
});
const setup = (n: 1 | 2 | 3): ComponentActionDef<ModelChoiceBody> => ({
  label: `Download and set up ${n}`, repeatable: false, closes: true,
  offered: (b) => { const c = b.candidates[n - 1]; return !!c && !c.blocked; },
  // only a window the record offers for that candidate; a tight one is the person's own pick on the card
  option: (b, option) => (b.candidates[n - 1]?.windows.includes(option) ? undefined : 'That window is not one this card offers for that model.'),
});

/** Tell the agent: which candidate the person would use, at which window; it starts nothing and does not close the card. */
export const modelChosen = z.object({ candidate: z.number().int().min(1).max(MODEL_CANDIDATES_MAX), window: WINDOW.optional() }).strict();
export type ModelChosen = z.infer<typeof modelChosen>;
const CHOSEN: ComponentReplyDef<ModelChoiceBody, ModelChosen> = {
  value: modelChosen, closes: false,
  normal: (v) => ({ candidate: v.candidate, ...(v.window ? { window: v.window } : {}) }),
  problem: (b, v) => {
    const c = b.candidates[v.candidate - 1];
    if (!c) return 'That model is not one of this card\'s.';
    if (v.window !== undefined && !c.windows.includes(v.window)) return 'That window is not one this card offers for that model.';
    return undefined;
  },
  labels: (b, v) => [`Would use ${b.candidates[v.candidate - 1]?.name ?? `model ${v.candidate}`}`],
  message: (record, v) => {
    const c = (record.body as ModelChoiceBody).candidates[v.candidate - 1]!, s = c.source;
    // the names are Hugging Face's or the catalog's, echoed inert in the person's message as every component's agent- or
    // source-written words are (review F2's shared echo): quotes made single, square brackets round
    const named = s.kind === 'hub' ? `"${echo(s.repo, L.repo)}" (${echo(s.choice, L.choice)})` : `"${echo(c.name, L.name)}"`;
    return `I'd use ${named}${v.window ? ` at ${tokens(v.window)} tokens` : ''}. Nothing was downloaded or set up.\n[${record.type} ${shortId(record.id)}: candidate ${v.candidate}${v.window ? `, window ${v.window}` : ''}]`;
  },
};

const lines = (b: ModelChoiceBody) => b.candidates.map((c) => `${c.rank}. ${c.name} (${c.label}): ${c.verdict}${c.here ? ', on this PC' : ''}${c.launchWindow ? `, runs at ${tokens(c.launchWindow)} tokens` : c.needsChoice ? ', a window must be picked' : c.blocked ? `, cannot be set up here: ${c.blocked}` : ''}`);
const ENDED_WORDS: Readonly<Record<ModelEnded['state'], string>> = { done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'stopped' };
/**
 * The newest press in words. A press that started a job says it started and where to see it, never that it finished: only the
 * end hooks' word (body.ended, by the job's id) says how it ended.
 */
function pressLine(record: Pick<ComponentRecord, 'interactions'>, b: ModelChoiceBody): string[] {
  const press = [...record.interactions].reverse().find((i) => i.kind === 'action');
  if (!press || press.kind !== 'action') return [];
  const what = press.action.startsWith('setup-') ? 'The set-up' : 'The download';
  if (press.status === 'recorded') return [`Last press: ${press.action}, being done.`];
  if (press.status === 'refused') return [`Last press: ${press.action}, refused: ${press.reason ?? 'it could not be done.'}`];
  const job = press.outcome ? String(press.outcome.set ?? press.outcome.run ?? '') : '', end = job ? b.ended?.find((e) => e.job === job) : undefined;
  if (end) return [`Last press: ${press.action}. ${what} it started ${ENDED_WORDS[end.state]}${end.detail ? `: ${end.detail.replace(/\.$/, '')}` : ''}.`];
  return [`Last press: ${press.action}. ${what} was started; Local models shows how it goes.`];
}

function modelType(type: string, waits: boolean, tools: ReadonlyArray<ModelMadeBy['tool']>): ComponentTypeDef<never, ModelChoiceBody> {
  return {
    type, v: type === MODEL_CHOICE_TYPE ? 2 : 1, body: modelBody(tools),
    sources: { candidates: 'lattice', rankedBy: 'lattice', notice: 'lattice', ended: 'lattice', chosen: 'person', actions: 'person' },
    limits: { requestBytes: 0, recordBytes: 16_000 },
    waits, interactions: MODEL_INTERACTIONS, evidenceBytes: MODEL_EVIDENCE_BYTES,
    refs: (b) => b.candidates.map((c) => {
      const s = c.source;
      return s.kind === 'hub' ? { kind: 'hf-choice', id: `${s.repo}@${s.revision}#${s.choice}`.slice(0, 200) } : { kind: 'local-model', id: (s.kind === 'catalog' ? s.id : s.model).slice(0, 200) };
    }),
    fit: fitModelBody,
    text: (record) => {
      const b = record.body as ModelChoiceBody;
      return [`Models for this PC${b.cardName ? ` (${b.cardName})` : ''}, ranked by ${b.rankedBy || 'fit'}:`, ...lines(b), ...(b.notice ? [b.notice] : []), ...pressLine(record, b), MODEL_PRESS_WORDS].join('\n');
    },
    speech: (record) => {
      const b = record.body as ModelChoiceBody, best = b.candidates[0];
      return best ? `${b.candidates.length === 1 ? 'One model' : `${b.candidates.length} models`} for this PC. The best fit is ${best.name}, ${best.verdict}${best.launchWindow ? `, at ${tokens(best.launchWindow)} tokens` : ''}. You can download it or set it up here.` : 'Models for this PC.';
    },
    replies: { chosen: CHOSEN },
    actions: { 'download-1': download(1), 'download-2': download(2), 'download-3': download(3), 'setup-1': setup(1), 'setup-2': setup(2), 'setup-3': setup(3) },
  };
}

/** A download or set-up proposal (local_models_download, local_models_setup): waits for the person. Version 2 since the
 * corrections (2026-11-26); a version-1 record is shown as its text. */
export const MODEL_CHOICE: ComponentTypeDef<never, ModelChoiceBody> = modelType(MODEL_CHOICE_TYPE, true, ['download', 'setup']);
/** A comparison (local_models_compare): informational, does not wait; a press on it acts like any other. */
export const MODEL_COMPARE: ComponentTypeDef<never, ModelChoiceBody> = modelType(MODEL_COMPARE_TYPE, false, ['compare']);
/** The type a card is placed as: a comparison does not wait, a proposal does. */
export const modelCardType = (madeBy: Pick<ModelMadeBy, 'tool'>): string => (madeBy.tool === 'compare' ? MODEL_COMPARE_TYPE : MODEL_CHOICE_TYPE);

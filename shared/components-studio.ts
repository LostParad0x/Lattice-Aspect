import { z } from 'zod';
import type { ComponentActionDef, ComponentActionInteraction, ComponentRecord, ComponentReplyDef, ComponentTypeDef } from './components.js';
import { echo } from './components-plan.js';

/**
 * The Creative Studio result (Phase 2, component 2, 2026-11-25; docs/COMPONENTS.md "Phase 2"): a card for one Creative
 * Studio run, placed in a conversation by the service alone (an agent's media_create, or the person's Make again on another
 * card), never by an agent's request. Everything in its body is Lattice's own (source lattice): the run's id, recipe, kind,
 * times, its own input words (the prompt, drawn as quoted words) and settings, and how it ended. It stays open: "done" is the
 * run's fact (`ended`), not the card's state, and it never closes by the clock. It does not wait for the person (waits
 * false): it counts against no open cap and is not listed as waiting.
 *
 * Replies: Ask for variations, the person's message to the agent (it does not close the card). Actions: Make again, Cancel,
 * Share to the conversation's project, each run by the action port (server/agents/managed/component-actions.ts) with every
 * argument from the record.
 *
 * This file imports only types from components.ts, which registers this type: no cycle when either is loaded first.
 */

export const STUDIO_RESULT_TYPE = 'studio-result';
/** A Studio run's id (the run store's: eight hex digits). */
export const STUDIO_RUN_RE = /^[a-f0-9]{8}$/;
/** One evidence snapshot's cap (the owner, 2026-11-25: 32 KB). */
export const STUDIO_EVIDENCE_BYTES = 32_000;
/** Interactions one card holds: it stays open and can be made again, so more than a question's 8. */
export const STUDIO_INTERACTIONS = 32;
/** What the body keeps of the run's own words and settings (the evidence keeps the prompt to 6,000). */
export const STUDIO_BODY_LIMITS = { recipe: 80, recipeName: 200, prompt: 600, settings: 16, label: 80, value: 160, failure: 300, profileName: 120, path: 600, notice: 300, note: 2000 } as const;
export const STUDIO_ACTIONS = ['make-again', 'cancel', 'share'] as const;
export type StudioAction = (typeof STUDIO_ACTIONS)[number];

export interface StudioResultBody {
  runId: string; recipe: string; recipeName: string; kind: 'image' | 'video'; requestedAt: string;
  /** The run's own input words, cut to STUDIO_BODY_LIMITS.prompt. */
  prompt: string;
  /** The settings as the Studio shows them (its `shown`), cut. */
  settings: Array<{ label: string; value: string }>;
  /** Who asked for it: an agent's media_create, or the person's Make again on card `from`. */
  madeBy: { by: 'agent' } | { by: 'again'; from: string };
  /** How the run ended, written at the run-end revision; absent while it is being made. path: its first file on disk. */
  ended?: { state: 'done' | 'failed' | 'stopped'; endedAt: string; seconds?: number; failure?: string; profileName?: string; path?: string };
  /** What changed since (a recipe gone, values refused), in Lattice's words, written with a refused press. */
  notice?: string;
}

const L = STUDIO_BODY_LIMITS, iso = z.string().min(10).max(40);
const studioBody = z.object({
  runId: z.string().regex(STUDIO_RUN_RE), recipe: z.string().min(1).max(L.recipe), recipeName: z.string().min(1).max(L.recipeName), kind: z.enum(['image', 'video']), requestedAt: iso,
  prompt: z.string().max(L.prompt), settings: z.array(z.object({ label: z.string().min(1).max(L.label), value: z.string().max(L.value) }).strict()).max(L.settings),
  madeBy: z.discriminatedUnion('by', [z.object({ by: z.literal('agent') }).strict(), z.object({ by: z.literal('again'), from: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) }).strict()]),
  ended: z.object({ state: z.enum(['done', 'failed', 'stopped']), endedAt: iso, seconds: z.number().min(0).max(10_000_000).optional(), failure: z.string().max(L.failure).optional(), profileName: z.string().max(L.profileName).optional(), path: z.string().max(L.path).optional() }).strict().optional(),
  notice: z.string().max(L.notice).optional(),
}).strict();

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** Control characters other than a line break and a tab dropped, and the ends trimmed. */
const plain = (text: string) => [...text].filter((ch) => ch.charCodeAt(0) >= 32 || ch === '\n' || ch === '\t').join('').trim();
/** The first eight hex digits of a component's id (componentShortId; repeated here so this file imports no values). */
const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);

/**
 * A body from what the Studio holds, each string cut to its field's length, so a long prompt or many settings never make a
 * run's card fail its schema (the Studio side builds bodies with this). What it is handed is Lattice's own.
 */
export function fitStudioBody(raw: StudioResultBody): StudioResultBody {
  const e = raw.ended;
  return {
    runId: raw.runId, recipe: raw.recipe.slice(0, L.recipe), recipeName: cut(oneLine(raw.recipeName), L.recipeName), kind: raw.kind, requestedAt: raw.requestedAt, prompt: cut(raw.prompt.trim(), L.prompt),
    settings: raw.settings.slice(0, L.settings).map((s) => ({ label: cut(oneLine(s.label), L.label) || 'Setting', value: cut(oneLine(s.value), L.value) })), madeBy: raw.madeBy.by === 'again' ? { by: 'again', from: raw.madeBy.from } : { by: 'agent' },
    ...(e ? { ended: { state: e.state, endedAt: e.endedAt, ...(e.seconds !== undefined ? { seconds: e.seconds } : {}), ...(e.failure ? { failure: cut(oneLine(e.failure), L.failure) } : {}), ...(e.profileName ? { profileName: cut(oneLine(e.profileName), L.profileName) } : {}), ...(e.path ? { path: e.path.slice(0, L.path) } : {}) } } : {}),
    ...(raw.notice ? { notice: cut(oneLine(raw.notice), L.notice) } : {}),
  };
}

const WHAT: Readonly<Record<StudioResultBody['kind'], [string, string]>> = { image: ['Picture', 'A picture'], video: ['Video', 'A video'] };
const lastAction = (record: ComponentRecord) => [...record.interactions].reverse().find((i): i is ComponentActionInteraction => i.kind === 'action');
const PRESS_WORDS = { recorded: 'being done', done: 'done', refused: 'refused' } as const;
const secondsText = (s: number) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);

/** Ask for variations: the person's message to the agent, an optional note of their own. Does not close the card. */
export const studioVariations = z.object({ note: z.string().max(L.note).optional() }).strict();
export type StudioVariations = z.infer<typeof studioVariations>;
const VARIATIONS: ComponentReplyDef<StudioResultBody, StudioVariations> = {
  value: studioVariations, closes: false,
  normal: (v) => { const note = v.note === undefined ? '' : plain(v.note); return note ? { note } : {}; },
  problem: () => undefined,
  labels: () => ['Ask for variations'],
  message: (record, v) => {
    const b = record.body as StudioResultBody;
    // the run's recipe name and prompt (an agent may have written the prompt) echoed (echo, review F2); the person's note as typed
    return `Make variations of run ${b.runId} (${echo(b.recipeName, 80)}, "${echo(b.prompt, 120)}")${v.note ? `: ${oneLine(v.note)}` : '.'}\n[studio-result ${shortId(record.id)}: variations of run ${b.runId}]`;
  },
};

const ACTIONS: Readonly<Record<StudioAction, ComponentActionDef<StudioResultBody>>> = {
  'make-again': { label: 'Make again', repeatable: false, offered: () => true },
  cancel: { label: 'Cancel', repeatable: true, offered: (b) => !b.ended },
  share: { label: 'Share to project', repeatable: true, offered: (b) => b.ended?.state === 'done' },
};

export const STUDIO_RESULT: ComponentTypeDef<never, StudioResultBody> = {
  type: STUDIO_RESULT_TYPE, v: 1, body: studioBody,
  sources: { result: 'lattice', settings: 'lattice', prompt: 'lattice', variations: 'person', actions: 'person' },
  limits: { requestBytes: 0, recordBytes: 16_000 },
  waits: false, interactions: STUDIO_INTERACTIONS, evidenceBytes: STUDIO_EVIDENCE_BYTES,
  refs: (b) => [{ kind: 'studio-run', id: b.runId }],
  fit: fitStudioBody,
  text: (record) => {
    const b = record.body as StudioResultBody, e = b.ended, press = lastAction(record);
    const state = !e ? `Being made (asked for at ${b.requestedAt}).`
      : e.state === 'done' ? `Made${e.seconds !== undefined ? ` in ${secondsText(e.seconds)}` : ''}${e.profileName ? ` on ${e.profileName}` : ''}.${e.path ? ` File: ${e.path}` : ''}`
        : e.state === 'failed' ? `Failed${e.failure ? `: ${e.failure}` : '.'}` : 'Stopped before it was done.';
    return [`${WHAT[b.kind][0]} made with ${b.recipeName} (Creative Studio run ${b.runId})`, ...(b.prompt ? [`Description: "${b.prompt}"`] : []), ...(b.settings.length ? [`Settings: ${b.settings.map((s) => `${s.label} ${s.value}`).join('; ')}`] : []), state,
      ...(b.notice ? [b.notice] : []), ...(press ? [`Last press: ${ACTIONS[press.action as StudioAction]?.label ?? press.action}, ${PRESS_WORDS[press.status]}.`] : [])].join('\n');
  },
  speech: (record) => {
    const b = record.body as StudioResultBody, e = b.ended, what = WHAT[b.kind][1];
    // the prompt's own closing stop is left out, so the sentence ends once
    const words = b.prompt ? `: ${cut(oneLine(b.prompt), 200).replace(/[.!?]+$/, '')}` : '';
    if (!e) return `${what} being made with ${b.recipeName}${words}.`;
    if (e.state === 'failed') return `${what} with ${b.recipeName} that failed${e.failure ? `: ${e.failure}` : ''}.`;
    if (e.state === 'stopped') return `${what} with ${b.recipeName} that was stopped before it was done.`;
    return `${what} made with ${b.recipeName}${e.seconds !== undefined ? ` in ${Math.round(e.seconds)} seconds` : ''}${words}. You can ask the agent for variations, or make it again.`;
  },
  replies: { variations: VARIATIONS },
  actions: ACTIONS,
};

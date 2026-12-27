import type { ComponentActionInteraction, ComponentView } from '@shared/components';
import type { StudioAction, StudioResultBody } from '@shared/components-studio';
import { plainFailure, type StudioItem, type StudioResultLive, type StudioRunEvidence } from '@shared/local-media-studio';
import { secondsText } from '@shared/local-media-generate';
import type { ComponentActInput, ComponentReplyInput } from '../managed-api';

/**
 * The Creative Studio result card's pure parts (Phase 2, component 2, WP5, 2026-11-25; docs/COMPONENTS.md "Phase 2"): which
 * state a card is in from its record and the live read, what each press sends, what a press's outcome or refusal reads as,
 * and when the live view is read. Nothing here fetches or renders; StudioResultCard.tsx holds the hooks and the calls, and
 * its face (StudioResultFace) draws from these.
 */

export type StudioView = Extract<ComponentView, { drawable: true }> & { body: StudioResultBody };
/** The live read of the run (GET /api/local-media/studio/results/:id): not read yet, being read, read, the module off, or a
 * refusal in words. */
export type LiveRead = { kind: 'unread' } | { kind: 'reading' } | { kind: 'read'; live: StudioResultLive } | { kind: 'off' } | { kind: 'failed'; message: string };
/** The kept record (the newest evidence snapshot): none kept, not read, being read, read, or unreadable. */
export type KeptRead = { kind: 'none' } | { kind: 'unread' } | { kind: 'reading' } | { kind: 'read'; value: StudioRunEvidence } | { kind: 'failed' };

/**
 * What the Studio side writes as a card's ending when Creative Studio no longer had the run and the card kept no record of
 * it (server/local-media/component.ts GONE; docs/COMPONENTS.md "Phase 2: … Studio side"): its state reads failed only
 * because a run's state has no "not known". The card says "not known", never a failure of the generation.
 */
export const GONE_WORDS = 'Creative Studio no longer has this run, so how it ended is not known.';
/** Whether a body's ending is that one. */
export const endedUnknown = (body: Pick<StudioResultBody, 'ended'>): boolean => body.ended?.state === 'failed' && body.ended.failure === GONE_WORDS;

/** The card's state: being made, done, failed, stopped, drawn from its kept record (Creative Studio no longer has the run),
 * how it ended not known (no run and no kept record), or the module off. */
export type CardState = 'making' | 'done' | 'failed' | 'stopped' | 'kept' | 'unknown' | 'off';
export function cardState(body: StudioResultBody, live: LiveRead): CardState {
  if (live.kind === 'off') return 'off';
  const item = live.kind === 'read' ? live.live.item : undefined;
  if (!item && endedUnknown(body)) return 'unknown';
  if (live.kind === 'read' && !item) return 'kept';
  if (item) return item.state === 'preparing' || item.state === 'running' ? 'making' : item.state === 'done' ? 'done' : item.state === 'failed' ? 'failed' : 'stopped';
  return !body.ended ? 'making' : body.ended.state;
}
export const STATE_WORD: Readonly<Record<CardState, string>> = { making: 'Being made', done: 'Done', failed: 'Failed', stopped: 'Stopped', kept: 'Kept record', unknown: 'Not known', off: 'Switched off' };

export const OFF_WORDS = 'Image and video is off. Turn it on in Settings to use this.';
export const KEPT_WORDS = 'Creative Studio no longer has this run: it was removed from its gallery, or is older than the newest 200 it keeps.';
export const KEPT_UNREADABLE = 'The kept record of this result could not be read.';
export const RUNS_HERE = 'Runs on this PC · the agent can’t click it';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** While a run is being made: the time it was asked for, never a ticking clock (plan §11). */
export const makingWords = (body: Pick<StudioResultBody, 'requestedAt'>): string => `Being made since ${hhmm(body.requestedAt)}.`;

/** The run as the Studio's parts draw it (Media, Shown, quote): the live one, else one made from the kept record (no file to
 * show: its picture is never kept), else one made from the card's own body. */
export function drawnItem(body: StudioResultBody, live: LiveRead, kept: KeptRead): StudioItem {
  if (live.kind === 'read' && live.live.item) return live.live.item;
  const e = kept.kind === 'read' ? kept.value : undefined;
  const base: StudioItem = { id: body.runId, state: body.ended?.state ?? 'running', recipe: body.recipe, recipeName: body.recipeName, kind: body.kind, prompt: body.prompt, values: {}, shown: body.settings.map((s, i) => ({ id: /^seed$/i.test(s.label) ? 'seed' : `s${i}`, label: s.label, value: s.value })), requestedAt: body.requestedAt, files: [] } as unknown as StudioItem;
  if (!e) return { ...base, ...(body.ended ? { endedAt: body.ended.endedAt, seconds: body.ended.seconds, failure: body.ended.failure, profileName: body.ended.profileName } : {}) } as StudioItem;
  return { ...base, state: e.state, prompt: e.prompt, values: e.values, shown: e.shown, requestedAt: e.requestedAt, startedAt: e.startedAt, endedAt: e.endedAt, seconds: e.seconds, profileName: e.profileName, failure: e.failure } as StudioItem;
}
/** Where its file is on disk: the live run's, else the kept record's, else the body's. */
export function filePath(body: StudioResultBody, live: LiveRead, kept: KeptRead): string | undefined {
  const item = live.kind === 'read' ? live.live.item : undefined;
  return item?.files.find((f) => f.kind !== 'other')?.path ?? (kept.kind === 'read' ? kept.value.files.find((f) => f.kind !== 'other')?.path : undefined) ?? body.ended?.path;
}
/** "Made in 42 s by MiniMax H3" for a done run (the Studio's own wording, without its relative time). */
export const madeWords = (item: Pick<StudioItem, 'seconds' | 'recipeName'>): string => `Made in ${secondsText(item.seconds ?? 0)} by ${item.recipeName}`;
/** A failed or stopped run in plain words: the Studio's own headline and advice. */
export function endedWords(state: CardState, item: Pick<StudioItem, 'failure' | 'detail'>, body: StudioResultBody): { headline: string; advice?: string } {
  if (state === 'stopped') return { headline: item.detail?.startsWith('Cancelled') ? 'Cancelled.' : 'Stopped before it was done.' };
  const f = plainFailure(item.failure ?? body.ended?.failure);
  return { headline: f.headline, ...(f.advice ? { advice: f.advice } : {}) };
}

/** Whether Make again can be pressed now, and when not why, in words, and whether Creative Studio's own Create does it
 * (Open in Creative Studio). Not read yet: not armed, with nothing to say. */
export function againState(live: LiveRead): { armed: boolean; why?: string; openStudio?: boolean } {
  if (live.kind === 'off') return { armed: false, why: OFF_WORDS };
  if (live.kind === 'failed') return { armed: false, why: live.message };
  if (live.kind !== 'read') return { armed: false };
  return live.live.again.ok ? { armed: true } : { armed: false, why: live.live.again.why, openStudio: live.live.again.openStudio };
}

/** The card's newest press, and whether it was cut off by a restart: recorded, with no press of this process running. */
export function lastPress(view: Pick<StudioView, 'interactions' | 'acting'>): { press: ComponentActionInteraction; cutOff: boolean; running: boolean } | undefined {
  const press = [...view.interactions].reverse().find((i): i is ComponentActionInteraction => i.kind === 'action');
  if (!press) return undefined;
  const running = press.status === 'recorded' && view.acting === press.id;
  return { press, running, cutOff: press.status === 'recorded' && !running };
}
const ACTION_WORD: Readonly<Record<string, string>> = { 'make-again': 'Make again', cancel: 'Cancel', share: 'Share to project' };
/** What the newest press reads as on the card, or undefined (none). */
export function pressWords(p: ReturnType<typeof lastPress>): { words: string; tone: 'quiet' | 'ok' | 'warn' } | undefined {
  if (!p) return undefined;
  const what = ACTION_WORD[p.press.action] ?? p.press.action;
  if (p.running) return { words: `${what}: being done…`, tone: 'quiet' };
  if (p.cutOff) return { words: p.press.action === 'make-again' ? 'Lattice Aspect stopped while Make again was being done. Creative Studio\'s gallery shows whether a new run started.' : `Lattice Aspect stopped while ${what} was being done. Press it again.`, tone: 'warn' };
  if (p.press.status === 'refused') return { words: `${what} was refused: ${p.press.reason ?? 'no reason was given.'}`, tone: 'warn' };
  const o = p.press.outcome ?? {};
  if (p.press.action === 'make-again') return { words: `Made again${typeof o.runId === 'string' ? ` as run ${o.runId}` : ''}: its card is below.`, tone: 'ok' };
  if (p.press.action === 'share') return { words: `Shared${typeof o.projectName === 'string' ? ` to ${o.projectName}` : ''}.`, tone: 'ok' };
  if (p.press.action === 'cancel') return { words: 'Cancel was sent to Creative Studio.', tone: 'ok' };
  return { words: `${what}: done.`, tone: 'ok' };
}

/** The press's body for the act route: the revision acted on, the press's id and the action; nothing else. */
export const actCall = (view: Pick<StudioView, 'rev'>, action: StudioAction, interactionId: string): ComponentActInput => ({ rev: view.rev, interactionId, action });
/** Ask for variations' body for the reply route: the person's own note when they wrote one. */
export const variationsCall = (view: Pick<StudioView, 'rev'>, note: string, interactionId: string): ComponentReplyInput => ({ rev: view.rev, interactionId, reply: 'variations', value: note.trim() ? { note: note.trim() } : {} });
/**
 * One press id per card and action (review M1): minted at the first press and kept, whatever the record's revision does
 * meanwhile, until the service has answered that press (its outcome, or a refusal); a retry after a lost answer is the same
 * press. held: the ids still waiting for an answer, by action ('make-again', 'cancel', 'share', 'variations').
 */
export function heldPress(held: Readonly<Record<string, string>>, action: string, mint: () => string): { id: string; held: Record<string, string> } {
  const id = held[action] ?? mint();
  return { id, held: { ...held, [action]: id } };
}
/** The ids after the service answered a press of this action: the next press of it gets a new id. */
export const pressAnswered = (held: Readonly<Record<string, string>>, action: string): Record<string, string> => { const { [action]: _done, ...rest } = held; return rest; };
/**
 * What a refusal of the act or reply route means for the card: adopt the view it carries (the record as the service has it
 * now) with the sentence, or keep the card with the sentence. keepPress: the same press may be sent again under its id.
 */
export function pressOutcome(error: unknown): { view?: ComponentView; message: string; keepPress: boolean } {
  const e = (error ?? {}) as { message?: string; status?: number; code?: string; payload?: { current?: unknown } };
  const current = e.payload?.current && typeof e.payload.current === 'object' && typeof (e.payload.current as ComponentView).id === 'string' ? (e.payload.current as ComponentView) : undefined;
  if (e.code === 'STALE' && current) return { view: current, message: 'This result changed since it was shown. Check it, then click again.', keepPress: false };
  if (e.code === 'CONFLICT' && current) return { view: current, message: e.message ?? 'Another click on this result is still being handled.', keepPress: false };
  if (e.code === 'MODULE_OFF') return { message: OFF_WORDS, keepPress: false };
  if (!e.status) return { message: `No answer came back${e.message ? ` (${e.message})` : ''}. Press again to send the same press; it is not done twice.`, keepPress: true };
  return { message: e.message || 'The click wasn’t taken.', keepPress: false };
}

/** Whether the live view is read now: only while the card is shown, once, and again for a newer revision of its record. No
 * timer reads it. readRev: the revision it was last read for (-1: never). */
export const liveReadDue = (visible: boolean, readRev: number, rev: number): boolean => visible && rev > readRev;
/** Whether the kept record is read: once, when the live read says Creative Studio no longer has the run or the module is off,
 * and the record names one. */
export const keptReadDue = (view: Pick<StudioView, 'evidence'>, live: LiveRead, kept: KeptRead): boolean => kept.kind === 'unread' && !!view.evidence?.length && (live.kind === 'off' || (live.kind === 'read' && !live.live.item));

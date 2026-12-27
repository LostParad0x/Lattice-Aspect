/**
 * What answers a request GPT-Live hands to Agentic OS (2026-11-02). A handoff carries the request's own words; the
 * call gives the planner those, the recent transcript, what the page shows and what is pending, and the planner may
 * only call the voice action catalog. The call decides and executes, and outcomes of actions are spoken from what the
 * application recorded, never from the planner's claims.
 *
 * Tier 0 (Agentic OS's own commands, no model) and Tier 1 (Hermes) implement this; until they exist, UnroutedPlanner
 * says so. The paid Responses API planner this replaced is preserved at the tag voice-api-v1.
 */
import type { ToolSituation } from './talk/brain/tool-structure.js';

export interface PlannerInput {
  /** The request in the owner's words, as the handoff carried it (may be empty: then the transcript is the source). */
  request: string;
  transcript: Array<{ speaker: 'you' | 'assistant' | 'app'; text: string }>;
  ui: string;
  pending: Array<{ id: string; summary: string; spokenAllowed: boolean }>;
  recent: string[];
  /** Voice talk only (2026-11-17): the app's state as data (overview, what needs the owner, agents), so a common question
   * needs no tool. The GPT-Live path never fills it. */
  state?: string;
  /** Voice talk only (2026-11-18, joining halves): this request carries on one the planner was just given and that was
   * stopped before it answered (the owner paused, then went on speaking); it replaces it. */
  continues?: boolean;
  /** Voice talk with the tool list by relevance only (brain/tool-structure.ts, candidate A; off by default): what the app's
   * state calls for this turn. Absent, the brain is shown the whole list. */
  situation?: ToolSituation;
}

/**
 * Voice talk (2026-11-17): what a planner that writes its own reply streams as it goes. The call passes it only on the
 * talk path, where the reply goes to a speech engine piece by piece; a planner given none, or one that ignores it, is
 * answered as before from its returned text.
 */
export interface PlannerStream {
  /** Each piece of the reply's text as it is written. */
  text(delta: string): void;
  /** A tool call has begun (its name). */
  tool(name: string): void;
  /** A line for the call's activity about this request (the local brain: a model that did not call the tool). */
  note?(text: string, outcome?: 'done' | 'refused' | 'failed'): void;
}

/** What background work (a Hermes run) may do in the call after its request was answered with a receipt. */
export interface BackgroundHooks {
  readonly callId: string;
  active(): boolean;
  /** One brief attributed update, spoken when the voice can (session.context.append) and kept in the activity. */
  announce(text: string): void;
  /** A question for the owner (an approval): Confirm/yes answers yes once; no, Decline, silence or the call ending, no. */
  ask(q: { summary: string; spokenAllowed: boolean; expiresMs: number; answer: (yes: boolean) => Promise<{ status: 'done' | 'failed' | 'refused'; say?: string }> }): string | undefined;
  /** What the owner meant, read by the interpreter model on the subscription (router.ts); absent without a live worker. */
  interpret?(text: string): Promise<{ text: string; ms: number }>;
}

export interface Planner {
  /**
   * `streamed` is true when the reply already went out through `stream` as it was written: the call then does not say it
   * again.
   */
  run(input: PlannerInput, exec: (name: string, args: unknown) => Promise<unknown>, signal: AbortSignal, bg?: BackgroundHooks, stream?: PlannerStream): Promise<{ text: string; streamed?: boolean }>;
}

/** What Tier 0 does not own, until Hermes (Tier 1) is connected: the voice is told plainly that this one cannot be done. */
export class UnroutedPlanner implements Planner {
  async run(): Promise<{ text: string }> {
    return { text: "I can't do that one yet. Lattice Aspect's own commands work by voice, but anything else needs Hermes, which isn't connected yet." };
  }
}

/** Tests and the simulated QA stand-in: the steps a scripted backend takes for an input. */
export class ScriptedPlanner implements Planner {
  constructor(private readonly script: (input: PlannerInput) => { calls: Array<{ name: string; args: unknown }>; text?: string } | Promise<{ calls: Array<{ name: string; args: unknown }>; text?: string }>) {}
  readonly seen: PlannerInput[] = [];
  readonly results: unknown[] = [];
  async run(input: PlannerInput, exec: (name: string, args: unknown) => Promise<unknown>, signal: AbortSignal): Promise<{ text: string }> {
    this.seen.push(input);
    const plan = await this.script(input);
    for (const c of plan.calls) {
      if (signal.aborted) throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
      this.results.push(await exec(c.name, c.args));
    }
    return { text: plan.text ?? '' };
  }
}

/** Small talk the voice answers on its own (ported from Hermes Live Voice's renderer, MIT, Synero): no work to run. */
const FILLER = new Set(['hi', 'hello', 'hey', 'ok', 'okay', 'yes', 'yeah', 'no', 'nope', 'thanks', 'thank', 'you', 'right', 'sure', 'um', 'uh', 'hmm', 'mm', 'ah', 'oh', 'so', 'well', 'cool', 'great', 'nice', 'got', 'it', 'hola', 'si', 'sí', 'gracias', 'aló', 'alo', 'are', 'there', 'can', 'hear', 'me']);

export function isFillerRequest(text: string): boolean {
  const s = text.trim();
  if (!s) return true;
  if (s.length > 90) return false;
  const words = s.toLowerCase().replace(/[¿?¡!.,;:…()"'«»]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  return words.filter((w) => FILLER.has(w)).length / words.length >= 0.8;
}

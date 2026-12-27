import type { BackgroundHooks, Planner, PlannerInput, PlannerStream } from '../planner.js';
import { brainTools } from './brain/tools.js';
import { brainSelf, brainSystem, turnText, withoutDelivery } from './brain/system.js';
import { TurnClaims } from './claim-check.js';
import { LOAD_TOOL, ToolGroups, relevantTools, toolStructure, type ToolStructure } from './brain/tool-structure.js';
import type { BrainTool, VoiceBrain } from './types.js';
import type { ModulesOn } from '../actions.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS } from '../../../shared/local-agent-tools.js';

/** The Local models and Image and video actions (local-actions.ts), by the names they share with the agents' tools. */
const LOCAL_NAMES: ReadonlySet<string> = new Set([...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS]);

/**
 * The planner behind a voice talk call (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package G1): a warm brain (a VoiceBrain:
 * Codex or Claude) that writes the reply itself and calls the voice action catalog as tools. It is started once, with the
 * catalog from brainTools() and the instructions from brain/system.ts, and asked once per request with the app's state,
 * what is in focus and the owner's words.
 *
 * Every tool call it makes is answered by the call's own tool() for the request in progress (the exec the call hands to
 * run()), so the catalog's checks, pending confirmations, the owner's own spoken yes, screen-only sensitive changes,
 * duplicates and the turn watcher all apply exactly as for GPT-Live. What goes back to the brain is the app's result:
 * its status, its own `say` line, a pending id and the data. A tool call that arrives when no request is in progress,
 * or after the request was cancelled, runs nothing.
 *
 * Its text streams out through the call's stream as it is written, and the call does not say it again. One request at
 * a time: the next waits until the brain has finished the previous turn. A turn the owner spoke over (FIX2) is aborted
 * through its signal: both brains resolve ask() at once and stop writing, so the next request waits only for that, not for
 * the rest of the old turn. No Hermes, no background work (`bg` is unused).
 *
 * The claim check (claim-check.ts; since list 2, 2026-11-23, for every brain: it was the local brain's own until then) is
 * judged here, where every brain's turn passes: each tool call is answered by answer() below with the result the brain is
 * given (Codex's dynamic tool calls, Claude Code's in-process tools and the local model's tool calls all come to call()),
 * a call a brain answered itself is told through `declined`, and the reply streams through `text`. When the turn has ended
 * (not cut short, and not one the brain settled itself) a reply that claims what did not happen gets one short spoken
 * sentence after it and one activity line; nothing is held, blocked or rewritten.
 */
export interface BrainPlannerOptions {
  brain: VoiceBrain;
  model?: string;
  effort?: string;
  /** The brain's runtime ('codex', 'claude', 'local'): with it, the brain is told its own runtime, model and effort (brainSelf) in
   * one line, on the first request and again only when that line changes, so it costs one line per call, not per turn. */
  runtime?: string;
  /** The brain is asked to start each reply with a delivery line (default); false when acting cues are off (brainSystem). */
  delivery?: boolean;
  /** Which modules are on (G1): an action of a module that is off is not among the brain's tools. */
  offered?: ModulesOn;
  /** How the list is handed over (brain/tool-structure.ts; default: the switch, which is `all` unless set). A or B only for a
   * brain that can change its list (retool); any other keeps the whole list. */
  structure?: ToolStructure;
}

/** The longest tool result handed back to a brain; longer data is cut, the status and `say` line never are. */
const MAX_RESULT = 6000;

/** One action a turn ran through the call's tool(), as its result said (a load of a group is not one). */
export interface RanAction { name: string; status: string; say?: string; error?: string; pendingId?: string }

/**
 * What the voice says when a turn ends with no words and at least one action ran in it (2026-11-23): the last action's own
 * `say` line, from its result, so it is true (a refusal says it was refused, a dry run that it was a dry run), with an
 * earlier refusal or failure said first. A change that waits for the owner's yes is left out: the call asks its question
 * aloud on its own. Undefined when there is nothing to say; a turn with no action keeps what it did before.
 */
export function silentTurnLine(ran: readonly RanAction[]): string | undefined {
  const line = (a: RanAction) => a.say?.trim() || (a.error ? `${a.name} did not work: ${a.error.trim()}` : '');
  const sayable = ran.filter((a) => !(a.status === 'needs-confirmation' && a.pendingId) && line(a));
  const last = sayable.at(-1);
  if (!last) return undefined;
  const earlier = sayable.slice(0, -1).filter((a) => a.status === 'refused' || a.status === 'failed').map(line);
  return [...new Set([...earlier, line(last)])].join(' ').slice(0, 600);
}

function cancelled(): Error {
  return Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
}

/** The app's result as the brain is given it: status, the app's own `say` line, a pending id, an error, the data. */
export function brainResult(out: unknown): string {
  const o = (out && typeof out === 'object' ? out : {}) as { status?: unknown; say?: unknown; pendingId?: unknown; error?: unknown; data?: unknown };
  const head: Record<string, unknown> = { status: typeof o.status === 'string' ? o.status : 'failed' };
  if (typeof o.say === 'string' && o.say) head.say = o.say;
  if (typeof o.pendingId === 'string') head.pendingId = o.pendingId;
  if (typeof o.error === 'string' && o.error) head.error = o.error;
  if (o.data === undefined) return JSON.stringify(head);
  const whole = JSON.stringify({ ...head, data: o.data });
  if (whole.length <= MAX_RESULT) return whole;
  const room = Math.max(200, MAX_RESULT - JSON.stringify(head).length - 80);
  return JSON.stringify({ ...head, data: `${JSON.stringify(o.data).slice(0, room)}… (cut short)` });
}

export class BrainPlanner implements Planner {
  private started?: Promise<void>;
  /** The request in progress: its tool calls go to its exec, and none run once its signal has aborted; what its claim check
   * needs (claim-check.ts TurnClaims). */
  private turn?: { exec: (name: string, args: unknown) => Promise<unknown>; signal: AbortSignal; claims: TurnClaims; ran: RanAction[] };
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  /** The brainSelf line last handed over in a request that was not cut short (a cut one may not have reached it). */
  private selfGiven?: string;

  /** `all`, or candidate A or B for a brain that can change its list (brain/tool-structure.ts). */
  readonly structure: ToolStructure;
  /** The whole offered list, as the brain was started with it (A and B show parts of it). */
  private all: BrainTool[] = [];
  /** Candidate B's groups for this call. */
  private groups?: ToolGroups;

  constructor(private readonly o: BrainPlannerOptions) {
    const s = o.structure ?? toolStructure();
    this.structure = s !== 'all' && typeof o.brain.retool === 'function' ? s : 'all';
  }

  /** Candidate B's groups loaded so far in this call (the check script and the tests read it). */
  get groupsLoaded(): readonly string[] { return [...(this.groups?.loaded ?? [])]; }
  /** The groups the last turn's words loaded before it started (the check script reads it). */
  preloaded: readonly string[] = [];

  private start(): Promise<void> {
    if (this.started) return this.started;
    const tools = brainTools(this.o.offered);
    this.all = tools;
    if (this.structure === 'groups') this.groups = new ToolGroups(tools);
    this.started = this.o.brain.start({
      // what it can do with Local models and Image and video, only when those actions are among its tools (under A and B:
      // offered to it this call, so the instructions, the start of every request, stay one for the whole call)
      system: brainSystem({ delivery: this.o.delivery, local: tools.some((t) => LOCAL_NAMES.has(t.name)), ...(this.groups ? { groups: true } : {}) }),
      // under B the load tool is one of its names from the start; the list it is shown is set before each request
      tools: this.groups ? [...tools, this.groups.tool] : tools,
      call: (name, args) => this.answer(name, args),
      ...(this.o.model ? { model: this.o.model } : {}),
      ...(this.o.effort ? { effort: this.o.effort } : {}),
    }).catch((err: unknown) => { this.started = undefined; throw err; });
    return this.started;
  }

  /** One tool call from the brain, answered through the call's tool() for the request in progress. */
  private async answer(name: string, args: unknown): Promise<string> {
    const turn = this.turn;
    if (!turn || turn.signal.aborted) return brainResult({ status: 'refused', say: 'That request has ended, so nothing was run.' });
    // candidate B: loading a group runs nothing in the app, is not recorded and is no tool run for the claim check; the
    // brain's next request in this turn carries the group
    if (this.groups && name === LOAD_TOOL) {
      const { result, changed } = this.groups.load(args);
      if (changed) this.o.brain.retool?.(this.groups.list());
      return result;
    }
    if (this.groups?.loadFor(name)) this.o.brain.retool?.(this.groups.list());
    turn.claims.began();
    let out: unknown;
    try {
      out = await turn.exec(name, args);
    } catch (err) {
      out = { status: 'failed', error: String((err as Error)?.message ?? 'error').slice(0, 200) };
    }
    const result = brainResult(out);
    turn.claims.answered(name, result);
    try {
      const r = JSON.parse(result) as { status?: string; say?: string; error?: string; pendingId?: string };
      turn.ran.push({ name: name.slice(0, 60), status: r.status ?? 'failed', ...(r.say ? { say: r.say } : {}), ...(r.error ? { error: r.error } : {}), ...(r.pendingId ? { pendingId: r.pendingId } : {}) });
    } catch { /* brainResult is always JSON */ }
    return result;
  }

  async run(input: PlannerInput, exec: (name: string, args: unknown) => Promise<unknown>, signal: AbortSignal, _bg?: BackgroundHooks, stream?: PlannerStream): Promise<{ text: string; streamed: boolean }> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((r) => { release = r; });
    const claims = new TurnClaims(), turn = { exec, signal, claims, ran: [] as RanAction[] };
    try {
      await previous;
      if (signal.aborted) throw cancelled();
      if (this.stopped) throw new Error('The voice has ended.');
      await this.start();
      if (signal.aborted) throw cancelled();
      let streamed = false;
      this.turn = turn;
      // candidate A: this turn's situation picks the list (none read: the whole list); B: the core and what is loaded
      if (this.structure === 'relevant') this.o.brain.retool?.(input.situation ? relevantTools(this.all, input.situation) : this.all);
      else if (this.groups) {
        // the groups the owner's words name are loaded before the turn (they stay for the call, like any load)
        this.preloaded = this.groups.preload(input.request);
        this.o.brain.retool?.(this.groups.list());
      }
      // read after the start, so it carries what the runtime reported then (and since, between turns)
      const self = this.o.runtime ? brainSelf(this.o.runtime, this.o.brain.reported, { model: this.o.model, effort: this.o.effort }) : undefined;
      const answer = await this.o.brain.ask(turnText(input, self !== this.selfGiven ? self : undefined), {
        text: (delta) => {
          if (!delta || signal.aborted) return;
          claims.text(delta);
          if (!stream) return;
          streamed = true;
          stream.text(delta);
        },
        tool: (name) => { if (signal.aborted || (this.groups && name === LOAD_TOOL)) return; claims.began(); stream?.tool(name); },
        note: (text, outcome) => { if (!signal.aborted) stream?.note?.(text, outcome); },
        declined: (name) => { if (!signal.aborted) claims.declined(name); },
      }, signal);
      if (signal.aborted) throw cancelled();
      this.selfGiven = self;
      let text = answer.text ?? '';
      // a turn that ran an action and then said nothing (or only its delivery line): the last action's own line is said, as
      // the reply, through the same stream (the call scrubs it and records it as the reply) and the same claim check
      const silent = !withoutDelivery(text) ? silentTurnLine(turn.ran) : undefined;
      if (silent) {
        const piece = `${text && !/\s$/.test(text) ? ' ' : ''}${silent}`;
        claims.text(piece);
        if (stream) { streamed = true; stream.text(piece); }
        text = `${text}${piece}`;
        // kept in a brain's own history with the reply it followed, as a correction is (the local brain)
        try { this.o.brain.corrected?.(piece); } catch { /* the brain's own history */ }
        stream?.note?.('The model said nothing after its action, so the app\'s own answer was said.', 'done');
      }
      // a reply that claims what did not happen (claim-check.ts): one short sentence after it, and a line in the activity
      const verdict = answer.settled ? undefined : claims.verdict(silent ?? answer.reply);
      if (verdict) {
        const piece = `${claims.heard && !/\s$/.test(claims.heard) ? ' ' : ''}${verdict.say}`;
        stream?.note?.(verdict.note, 'refused');
        if (stream) { streamed = true; stream.text(piece); }
        text = `${text}${text && !/\s$/.test(text) ? ' ' : ''}${verdict.say}`;
        try { this.o.brain.corrected?.(piece); } catch { /* the brain's own history */ }
      }
      return { text, streamed };
    } finally {
      if (this.turn === turn) this.turn = undefined;
      release();
    }
  }

  /** Starts the brain now, before the first request (a talk call's start, package G2): the same single start run() makes,
   * so a brain that cannot start is known at once and the first reply does not wait for it. */
  ready(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('The voice has ended.'));
    return this.start();
  }

  /** Ends the brain (the call ended). Safe to call twice. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.turn = undefined;
    await this.o.brain.stop();
  }
}

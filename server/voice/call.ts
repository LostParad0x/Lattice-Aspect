import { randomBytes } from 'node:crypto';
import type { AppContext } from '../app.js';
import type { SingleUseOwnerApproval } from '../orchestration/v2/owner-verifier.js';
import type { VoiceActivityView, VoiceCallState, VoiceCallView, VoiceCloseReason, VoicePageEvent, VoicePendingView, VoiceRelayEvent, VoiceRelayItem, VoiceRisk, VoiceSettings, VoiceTranscriptLine, VoiceUiCommand, VoiceUiContext } from '../../shared/voice.js';
import { ACTION_BY_NAME, offeredAction, offeredActions, safe, voiceOfferedFor, type ModulesOn, type ActionEnv, type ActionOutcome, type DistributiveOmit, type Prepared } from './actions.js';
import type { VoiceEngine } from './engine.js';
import { TurnWatcher, type FollowedWork } from './jobs.js';
import { INTERPRETER, interpreterGuide } from './router.js';
import { isFillerRequest, type BackgroundHooks, type Planner, type PlannerStream } from './planner.js';
import { appState, withoutDelivery } from './talk/brain/system.js';
import { readSituation, toolStructure } from './talk/brain/tool-structure.js';

/**
 * One GPT-Live call (2026-10-29, moved onto the ChatGPT subscription 2026-11-02; docs/voice/README.md): its state, the
 * transcript as the owner page forwarded it from the call's data channel, the requests GPT-Live handed to Agentic OS
 * and what the application did for each, pending confirmations, navigations waiting for the page, and the data-channel
 * events the service wrote for the page to send. Page events are handled once (their sequence), requests once (their
 * item id), confirmations once (pending → executing → done). Speaking is GPT-Live's; deciding and acting is Agentic OS's.
 *
 * Voice talk (2026-11-17; qa/voice-proof/BUILD-PLAN.md) is the same call given a CallOutput: speech-to-text's words come
 * in through hear() and request(), the planner (talk/brain-planner.ts) streams its reply out, and every tool call still
 * goes through tool() with the same checks and confirmations.
 */
export interface CallOwner {
  /** Started through the remote door, by this paired device. */
  door: boolean;
  deviceId?: string;
  deviceName?: string;
  /** The page (one tab or window) that started it: only it drives the microphone and carries out navigation. */
  pageId: string;
}

export interface Viewer { door: boolean; deviceId?: string; pageId?: string }

/**
 * Where a voice talk call's voice goes (2026-11-17; qa/voice-proof/BUILD-PLAN.md): the call's own speech engine and audio
 * socket instead of GPT-Live's data channel. A call given one is on the talk path: what the app says, the screen's
 * context, mute and Stop talking go here, the owner's words arrive through hear() and request(), and the planner's reply
 * streams out as it is written. A call without one is the GPT-Live path, unchanged.
 */
export interface CallOutput {
  /** Say this, in the app's own words (a result, a question, an update). `request` is the request it answers, or null.
   * False when it could not be said (nothing is recorded then). */
  say(text: string, request: string | null, lineId?: string): boolean;
  /**
   * Ask a confirmation's question in the app's own words, said and shown as say() does (after what the planner wrote for
   * `request`). Resolves true once the page has reported it fully played, false when it was cut or the call ended first;
   * stays pending while the page has not said. Null when it could not be said.
   */
  question(text: string, request: string | null, lineId?: string): Promise<boolean> | null;
  /** A piece of the planner's reply to a request as it is written (its delivery line included; the mouth takes it off). */
  stream(delta: string, request: string): void;
  /** The planner began a tool call for a request (so the voice can say "one sec"). */
  tool?(name: string, request: string): void;
  /**
   * A request's handling ended, its reply complete or cut short: whatever is still buffered for it can go out. With
   * `stopped` (its signal was aborted: withdrawn when joining halves, cancelled, spoken over, or the call ending), nothing
   * still buffered for it goes out: it was never meant to be finished aloud (2026-11-20).
   */
  finished?(request: string, stopped?: boolean): void;
  /** What the owner's screen shows changed (quiet context, never permission). */
  context(summary: string): void;
  /** The microphone is muted or unmuted; false when that could not be done. */
  mute(muted: boolean): boolean;
  /** Stop talking: cut the voice mid-sentence. True when something was cut. */
  cut(): Promise<boolean>;
}

/**
 * The id a talk call's reply line has, on the socket and in the call's own transcript alike (2026-11-23): one id per line,
 * so the page that merges the socket's lines with the poll's shows each once. The app's lines take the id the call gives
 * say() and question(), and the owner's the id hear() returns. Before, the socket's ids (you-1, app-2, reply-…) never
 * matched the transcript's (t1, t2), and the Voice panel showed every line of a talk call twice.
 */
export const talkReplyLineId = (request: string) => `reply-${request}`;

export interface CallDeps {
  ctx: AppContext;
  planner: Planner;
  settings: () => VoiceSettings;
  scrub: (text: string) => string;
  /** Whether the owner may still act: the device still paired, voice on. */
  authorized: () => string | null;
  usageView: () => Record<string, unknown>;
  changed: () => void;
  now?: () => number;
  uiTimeoutMs?: number;
  /** Voice talk: the call's own voice (CallOutput). Left out, the call is the GPT-Live path. */
  output?: CallOutput;
}

interface PendingRecord {
  id: string;
  action: string;
  risk: VoiceRisk;
  args: unknown;
  summary: string;
  fingerprint: string;
  spokenAllowed: boolean;
  /** The call's timeline (ms) when the question was put: only the owner's words after it can confirm it. */
  askedAtMs: number;
  /**
   * Voice talk (FIX1): how many of the owner's fragments had been heard when the app's own question finished playing on
   * the page. Undefined until then (and again while it is asked anew): no spoken yes can count before it. Only fragments
   * heard after it count: the request that led to the question, anything said while the reply was written or while the
   * question was still being said, never can.
   */
  heardFrom?: number;
  /** Voice talk: the request whose turn last put this question; a spoken yes is refused while that turn runs. */
  askingTurn?: string;
  /** Voice talk: the asking in progress (a new one supersedes it: only the latest one's playing counts). */
  asking?: object;
  /** The request whose turn put the question. */
  from?: string;
  createdAt: number;
  expiresAt: number;
  state: 'pending' | 'executing' | 'done' | 'failed' | 'stale' | 'cancelled' | 'expired';
  outcome?: ActionOutcome;
  /** A question from background work (a Hermes approval): answered here instead of re-preparing a catalog action. */
  answer?: (yes: boolean) => Promise<ActionOutcome>;
}

interface DelegationRecord {
  id: string;
  offsetMs: number;
  request: string;
  controller: AbortController;
  done: Promise<void>;
  outcomes: Array<{ action: string; outcome: ActionOutcome }>;
  executed: string[];
  /** Voice talk: the confirmations this request's turn asked for (pending id → the app's own line), asked aloud when it ends. */
  asked: Map<string, string>;
  /** Voice talk (FIX2): the owner spoke over its reply while the turn ran, and the turn was stopped. */
  interrupted?: boolean;
  /** Voice talk (FIX2): its tool calls still in the app's hands (a stopped turn waits for them before the next starts). */
  inflight?: Set<Promise<unknown>>;
  /** Voice talk: the transcript line its streamed reply was recorded in. */
  line?: VoiceTranscriptLine;
  /** Voice talk (FIX2): the reply was cut, and this is what of it the owner heard. */
  cut?: string;
  /** Voice talk: the turn has been handed to the planner (it left the queue). */
  started?: boolean;
  /** Voice talk (2026-11-18, joining halves): the owner went on speaking before anything of it was said or done, so it was
   * stopped and its words joined to what he said next (withdraw()). */
  withdrawn?: boolean;
  /** Voice talk: this request replaces a withdrawn one the brain had already been given; the brain is told so. */
  replaces?: string;
}

const AFFIRM = /\b(?:yes|yeah|yep|yup|confirm(?:ed)?|do it|go ahead|go for it|send it|create it|start it|post it|ok(?:ay)?|sure|please do|that'?s right|correct|approved?)\b/i;
const NEGATE = /\b(?:no|nope|don'?t|do not|cancel|wait|hold on|never ?mind|not yet|scratch that)\b/i;
/** Voice talk: a spoken yes before the app's own question was heard to its end (FIX1). */
const NOT_ASKED_YET = 'The question has not been asked aloud to its end yet, so a spoken yes cannot count and nothing was done. Wait for the owner\'s answer to it.';
const PENDING_MS = 2 * 60_000;
const DUPLICATE_MS = 10 * 60_000;
const MERGE_GAP_MS = 1500;
const MAX_LINES = 300;
const MAX_ACTIVITY = 60;
const MAX_SEEN = 5000;
const MAX_RELAY = 200;
/** A relay result is chunked so one append stays well inside the data channel's message size. */
const RELAY_CHUNK = 3500;
/** Voice talk (FIX2): the longest a stopped turn's tool calls already in the app's hands hold the next request. */
const INFLIGHT_WAIT_MS = 10_000;

export class VoiceCall {
  readonly id: string;
  state: VoiceCallState = 'starting';
  threadId?: string;
  engine?: VoiceEngine;
  readonly startedAt: number;
  liveAt?: number;
  endedAt?: number;
  muted = false;
  closeReason?: VoiceCloseReason;
  reportedSeconds = 0;
  /** When the limits end this call (ms since epoch) and which limit that is. */
  endsBy: number;
  limitBy: 'call_limit' | 'daily_limit';
  warned = false;
  lastPollAt: number;
  lastActivityAt: number;
  error?: string;
  ui: VoiceUiContext = {};
  seq = 1;
  /** The model's current spoken turn (turn.created), which Stop talking and barge-in interrupt. */
  assistantTurn?: string;
  /** Measured by the owner page: reply and barge-in latency, ms (latest 200 each). */
  readonly latency: { reply: number[]; barge: number[]; tier0: number[] } = { reply: [], barge: [], tier0: [] };

  private lines: VoiceTranscriptLine[] = [];
  /** The owner's own speech, fragment by fragment with its timeline start: only this can confirm by voice. */
  private heard: Array<{ startMs: number; text: string; n: number }> = [];
  /** How many of the owner's fragments have been heard (voice talk counts confirmations by it). */
  private heardCount = 0;
  /** The last of the owner's fragments a spoken yes already used: one yes confirms one change (FIX1). */
  private yesUsed = 0;
  /** The pending change the owner was last asked about (said, and on the talk path played): a named yes may pick it. */
  private lastAsked?: string;
  /** Voice talk: requests are handled one after another, each after the previous one has fully ended. */
  private talkChain: Promise<void> = Promise.resolve();
  /** Voice talk: the request whose turn is running now (its questions are asked when it ends). */
  private talkTurn?: DelegationRecord;
  /**
   * Voice talk (FIX2): confirmations to be asked (again) when the next turn ends: a question that was cut before it had
   * played, or one a stopped turn prepared and never got to ask (pending id → the app's own line).
   */
  private readonly carried = new Map<string, string>();
  /** Voice talk (FIX2): transcript lines of replies the owner cut off (their text is what was heard). */
  private readonly cutLines = new Set<string>();
  private readonly running = new Set<string>();
  private lineSeq = 0;
  private timelineMs = 0;
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly delegations = new Map<string, DelegationRecord>();
  private readonly pending = new Map<string, PendingRecord>();
  private readonly executed = new Map<string, { at: number; say: string }>();
  private readonly activity: VoiceActivityView[] = [];
  private readonly uiQueue = new Map<string, { cmd: VoiceUiCommand; resolve: (r: { ok: boolean; error?: string }) => void; timer: NodeJS.Timeout }>();
  private readonly relayQueue = new Map<string, VoiceRelayItem>();
  private counter = 0;
  private contextSent = '';
  private contextTimer?: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(readonly owner: CallOwner, private readonly deps: CallDeps, budget: { seconds: number; by: VoiceCall['limitBy'] }, id?: string) {
    this.now = deps.now ?? Date.now;
    this.id = id ?? `vc_${randomBytes(8).toString('hex')}`;
    this.startedAt = this.now();
    this.lastPollAt = this.startedAt;
    this.lastActivityAt = this.startedAt;
    this.endsBy = this.startedAt + budget.seconds * 1000;
    this.limitBy = budget.by;
  }

  get active(): boolean { return this.state === 'starting' || this.state === 'live'; }
  /** Voice talk (a CallOutput), not GPT-Live. */
  get talk(): boolean { return !!this.deps.output; }
  /** Work in progress keeps a quiet call open: a request being handled or a change waiting for its confirmation. */
  get busy(): boolean { return this.running.size > 0 || [...this.pending.values()].some((p) => p.state === 'pending' || p.state === 'executing'); }

  isOwner(v: Viewer): boolean {
    return v.door === this.owner.door && (!v.door || v.deviceId === this.owner.deviceId) && v.pageId === this.owner.pageId;
  }

  /** The PC or the device that started the call: may end it and confirm on screen (any of its pages). */
  isOwnerPrincipal(v: Viewer): boolean {
    return !v.door || (this.owner.door && v.deviceId === this.owner.deviceId);
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${this.counter}`;
  }

  private bump(): void {
    this.seq += 1;
    this.deps.changed();
  }

  note(kind: VoiceActivityView['kind'], outcome: VoiceActivityView['outcome'], text: string): void {
    this.activity.push({ id: this.nextId('a'), at: new Date(this.now()).toISOString(), kind, outcome, text: this.deps.scrub(text).slice(0, 400) });
    if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
    this.bump();
  }

  /** Inserts or updates one keyed activity line in place (so repeated diagnostics never push out tool/confirmation entries). */
  upsertNote(id: string, kind: VoiceActivityView['kind'], outcome: VoiceActivityView['outcome'], text: string): void {
    const entry: VoiceActivityView = { id, at: new Date(this.now()).toISOString(), kind, outcome, text: this.deps.scrub(text).slice(0, 400) };
    const idx = this.activity.findIndex((a) => a.id === id);
    if (idx >= 0) this.activity[idx] = entry;
    else {
      this.activity.push(entry);
      if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
    }
    this.bump();
  }

  /** Queue one event for the owner page to put on the call's data channel. False when the call can no longer speak. */
  relay(event: VoiceRelayEvent): boolean {
    if (!this.active) return false;
    if (this.relayQueue.size >= MAX_RELAY) return false;
    const id = this.nextId('r');
    this.relayQueue.set(id, { id, event });
    this.bump();
    return true;
  }

  /** The owner page sent a relay item: it leaves the queue (once). */
  relayed(id: string): boolean {
    const had = this.relayQueue.delete(id);
    if (had) this.bump();
    return had;
  }

  // ---------------------------------------------------------------- data-channel events, forwarded by the owner page

  handle(event: VoicePageEvent): void {
    const key = typeof event.body.event_id === 'string' ? `e:${event.body.event_id}` : `s:${event.seq}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > MAX_SEEN) this.seen.delete(this.seenOrder.shift()!);
    const t = Math.max(0, Number(event.t) || 0);
    const body = event.body;
    const item = (body.item ?? {}) as { id?: unknown; text?: unknown; content?: unknown };
    switch (event.type) {
      case 'session.started':
        this.connected();
        return;
      case 'input_transcript.added':
      case 'output_transcript.added':
        if (typeof item.text === 'string') this.transcript(event.type === 'input_transcript.added' ? 'you' : 'assistant', item.text, t);
        return;
      case 'turn.created': {
        const turn = (body.turn ?? {}) as { role?: unknown; id?: unknown };
        if (turn.role === 'assistant' && typeof turn.id === 'string') this.assistantTurn = turn.id;
        return;
      }
      case 'turn.done': {
        const turn = (body.turn ?? {}) as { role?: unknown; id?: unknown };
        if (turn.role === 'assistant' && turn.id === this.assistantTurn) this.assistantTurn = undefined;
        return;
      }
      case 'delegation.created': {
        const id = typeof item.id === 'string' ? item.id : undefined;
        if (!id || this.delegations.has(id)) return;
        const parts = Array.isArray(item.content) ? item.content as Array<{ text?: unknown }> : [];
        const request = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
        this.delegate(id, t || this.timelineMs, request);
        return;
      }
      case 'session.usage.updated': {
        const ms = Number((body.usage as { audio_duration_ms?: unknown } | undefined)?.audio_duration_ms);
        if (Number.isFinite(ms) && ms / 1000 > this.reportedSeconds) { this.reportedSeconds = Math.round(ms / 1000); this.bump(); }
        return;
      }
      case 'session.closed':
        this.note('status', 'done', 'GPT-Live closed the session.');
        return;
      case 'aos.latency': {
        const ms = Number(body.ms), list = body.kind === 'reply' ? this.latency.reply : body.kind === 'barge' ? this.latency.barge : null;
        if (list && Number.isFinite(ms) && ms >= 0 && ms < 120_000) { list.push(Math.round(ms)); if (list.length > 200) list.shift(); this.bump(); }
        return;
      }
      case 'error': {
        const e = (body.error ?? {}) as { code?: unknown; message?: unknown };
        this.note('error', 'failed', `GPT-Live: ${safe(e.code ?? '', 60)} ${safe(e.message ?? 'error', 200)}`.trim());
        return;
      }
      default:
        return;
    }
  }

  /** The voice is connected (GPT-Live's session.started; voice talk's session once its audio is ready): the call is live. */
  connected(): void {
    if (this.state !== 'starting') return;
    this.state = 'live';
    this.liveAt = this.now();
    this.note('status', 'done', 'Connected.');
    this.sendContext(true);
  }

  /**
   * Voice talk: words heard on the call, as speech-to-text gave them ('you', one finished utterance) or as the reply was
   * written ('assistant'). They join the transcript exactly as GPT-Live's transcript items do; the owner's are what a
   * spoken confirmation is checked against. The call's own clock is the timeline.
   */
  hear(speaker: 'you' | 'assistant', text: string, joined?: string): VoiceTranscriptLine | undefined {
    if (!this.active) return undefined;
    const words = text.trim();
    if (!words) return undefined;
    // the line these words went into (a new one, or one they joined): the talk socket shows it under the same id
    return this.transcript(speaker, words, Math.max(this.timelineMs, this.now() - this.startedAt), joined);
  }

  /**
   * Voice talk: a request in the owner's words, handled as a GPT-Live handoff is (delegate, runDelegation). Its words
   * reach the transcript only through hear(), called first. Returns the request's id, or undefined once the call ended.
   * `replaces`: the withdrawn request (withdraw()) whose words this one carries on; when the brain had been given it, the
   * brain is told this replaces it (PlannerInput.continues).
   */
  request(text: string, replaces?: string): string | undefined {
    if (!this.active) return undefined;
    const id = this.nextId('d');
    this.delegate(id, this.timelineMs, text.trim(), replaces);
    return id;
  }

  /**
   * Voice talk (2026-11-18, the owner: "build the joining two halves"): the owner started speaking again just after a request
   * was heard. When that request's turn has done nothing yet (no tool call made or in the app's hands, no change prepared,
   * no question to ask, no reply recorded, not spoken over), it is stopped and its words are handed back, to be joined to
   * what he says next; otherwise nothing is stopped and undefined is returned. `started`: the brain had been given it.
   * Nothing it did needs undoing, and the owner's heard fragments (which alone can confirm by voice) are untouched.
   */
  withdraw(request: string): { text: string; started: boolean } | undefined {
    const rec = this.delegations.get(request);
    if (!this.talk || !rec || !this.running.has(request) || rec.controller.signal.aborted) return undefined;
    if (rec.outcomes.length || rec.inflight?.size || rec.asked.size || rec.executed.length || rec.line || rec.cut !== undefined || rec.interrupted) return undefined;
    rec.withdrawn = true;
    rec.controller.abort();
    this.bump();
    return { text: rec.request, started: !!rec.started };
  }

  private transcript(speaker: 'you' | 'assistant', delta: string, t: number, joined?: string): VoiceTranscriptLine | undefined {
    if (!delta) return undefined;
    // a transcript item reaches the page once its words were spoken: its receive time is their end
    const endMs = t, startMs = Math.max(0, t - Math.max(300, delta.length * 50));
    this.timelineMs = Math.max(this.timelineMs, endMs);
    this.lastActivityAt = this.now();
    if (speaker === 'you') {
      // "after the question" is decided by when the words arrived, never by an estimate of when they began
      this.heardCount += 1;
      this.heard.push({ startMs: endMs, text: delta, n: this.heardCount });
      if (this.heard.length > 500) this.heard.splice(0, this.heard.length - 500);
    }
    const last = this.lines[this.lines.length - 1];
    let line: VoiceTranscriptLine;
    // voice talk, joining halves: the owner's line becomes the joined words, whatever the gap (the request carries the same)
    if (joined && last && last.speaker === speaker) {
      last.text = joined.slice(-4000);
      last.endMs = Math.max(last.endMs, endMs);
      line = last;
    } else if (last && last.speaker === speaker && startMs - last.endMs <= MERGE_GAP_MS) {
      last.text = `${last.text}${/\s$/.test(last.text) || /^\s/.test(delta) ? '' : ' '}${delta}`.slice(-4000);
      last.endMs = Math.max(last.endMs, endMs);
      line = last;
    } else {
      this.lineSeq += 1;
      line = { id: `t${this.lineSeq}`, speaker, text: delta, startMs, endMs };
      this.lines.push(line);
      if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    }
    this.bump();
    return line;
  }

  /** Recent lines, oldest first, as the planner and a resumed call see them (a reply the owner cut off says so). */
  recentLines(max = 40): Array<{ speaker: 'you' | 'assistant' | 'app'; text: string }> {
    return this.lines.slice(-max).map((l) => {
      const text = this.deps.scrub(l.text).slice(-600);
      if (!this.cutLines.has(l.id)) return { speaker: l.speaker, text };
      return { speaker: l.speaker, text: text ? `${text} [cut off here: the owner spoke over the voice]` : '[cut off before any of it was heard: the owner spoke over the voice]' };
    });
  }

  executedSummaries(): string[] {
    return [...this.executed.values()].map((e) => e.say).slice(-8);
  }

  // ---------------------------------------------------------------- requests GPT-Live hands to Agentic OS

  private delegate(delegationId: string, offsetMs: number, request: string, replaces?: string): void {
    const controller = new AbortController();
    const rec: DelegationRecord = { id: delegationId, offsetMs, request, controller, outcomes: [], executed: [], asked: new Map(), done: Promise.resolve(), ...(replaces ? { replaces } : {}) };
    this.delegations.set(delegationId, rec);
    this.running.add(delegationId);
    this.lastActivityAt = this.now();
    if (this.talk) {
      // one brain answers a talk call, one request at a time; the next starts only once this one has fully ended,
      // including the questions it put being asked aloud in the app's own words (askQuestions). A turn the owner spoke
      // over ends at once (replyCut): the next waits only for its tool calls already in the app's hands.
      rec.inflight = new Set();
      rec.done = this.talkChain.then(async () => {
        if (rec.controller.signal.aborted) return rec.withdrawn ? this.joinedNote() : this.cancelledBeforeStart();
        this.talkTurn = rec;
        rec.started = true;
        // questions cut before they had played, or prepared by a stopped turn, are asked when this turn ends
        for (const [id, line] of [...this.carried]) { this.carried.delete(id); this.queueQuestion(rec, id, line); }
        try { await this.runDelegation(rec); } finally { if (this.talkTurn === rec) this.talkTurn = undefined; }
        if (rec.interrupted) await this.afterInterrupt(rec);
      }).finally(() => {
        this.askQuestions(rec);
        this.running.delete(delegationId);
        this.lastActivityAt = this.now();
        this.deps.output?.finished?.(delegationId, rec.controller.signal.aborted);
        this.bump();
      });
      this.talkChain = rec.done.catch(() => undefined);
      return;
    }
    rec.done = this.runDelegation(rec).finally(() => {
      this.running.delete(delegationId);
      this.lastActivityAt = this.now();
      this.bump();
    });
  }

  private cancelledBeforeStart(): void {
    this.note('delegation', 'cancelled', 'Request cancelled. Nothing was changed.');
  }

  /** Voice talk: a withdrawn request's record in the activity (joining halves). */
  private joinedNote(): void {
    this.note('delegation', 'cancelled', 'The owner went on speaking, so this was joined with what he said next. Nothing was changed.');
  }

  /**
   * Voice talk (FIX1): once a turn has ended (its reply complete, cut short or failed), each confirmation it asked for is
   * asked aloud in the app's own words, after whatever the planner wrote: the summary with the real arguments, exactly the
   * line the GPT-Live path relays. The planner's paraphrase never stands in for it.
   */
  private askQuestions(rec: DelegationRecord): void {
    if (rec.controller.signal.aborted || !this.active) return;
    for (const [id, line] of rec.asked) {
      const p = this.pending.get(id);
      if (p && p.state === 'pending' && p.askingTurn === rec.id) this.askAloud(p, line, rec.id);
    }
  }

  /**
   * Voice talk: says a confirmation's question through the call's voice and shows it. It becomes answerable by voice only
   * once the page reports it fully played: from then on, only the owner's fragments heard after it count. Cut, or the
   * call ended first: it stays unanswerable by voice until it is asked again (the screen's Confirm still works). A cut one
   * is asked again, in the same words, when the next turn ends (FIX2: carry).
   */
  private askAloud(p: PendingRecord, line: string, request: string | null): void {
    const text = this.deps.scrub(line).slice(0, 4 * RELAY_CHUNK);
    const token = {};
    p.asking = token;
    p.heardFrom = undefined;
    const id = `t${this.lineSeq + 1}`;
    const played = this.active && text.trim() ? this.deps.output!.question(text, request, id) : null;
    if (!played) return;
    this.lineSeq += 1;
    this.lines.push({ id, speaker: 'app', text, startMs: this.timelineMs, endMs: this.timelineMs });
    this.bump();
    void played.then((ok) => {
      if (p.asking !== token || p.state !== 'pending' || !this.active) return;
      if (!ok) { p.asking = undefined; this.carry(p.id, line); return; }
      p.heardFrom = this.heardCount;
      this.lastAsked = p.id;
      this.bump();
    }, () => undefined);
  }

  /** Voice talk: a turn asked for this confirmation (a new one, or one still waiting): it is asked aloud when the turn ends. */
  private queueQuestion(rec: DelegationRecord, pendingId: string, line: string): void {
    const p = this.pending.get(pendingId);
    if (!p || p.state !== 'pending') return;
    // a stopped turn never gets to ask: its question goes to the next turn (FIX2)
    if (rec.controller.signal.aborted) { this.carry(pendingId, line); return; }
    p.askingTurn = rec.id;
    p.asking = undefined;
    p.heardFrom = undefined;
    rec.asked.set(pendingId, line);
  }

  /**
   * Voice talk (FIX2): a confirmation whose question has not been heard to its end (cut while it played, or prepared by a
   * turn the owner spoke over) is asked, in the app's own words, when the turn running now ends, or when the next one
   * does. Until then it is not asked: a spoken yes cannot count, the screen's Confirm can. It is never asked at once, so
   * the voice's own echo cannot keep cutting and re-asking it.
   */
  private carry(pendingId: string, line: string): void {
    const p = this.pending.get(pendingId);
    if (!p || p.state !== 'pending' || !this.active) return;
    const turn = this.talkTurn;
    if (turn && this.running.has(turn.id) && !turn.controller.signal.aborted) { this.queueQuestion(turn, pendingId, line); return; }
    p.askingTurn = undefined;
    p.asking = undefined;
    p.heardFrom = undefined;
    this.carried.set(pendingId, line);
  }

  /**
   * Voice talk (FIX2): the voice was cut while it said this request's reply. The transcript keeps what the owner actually
   * heard of it, marked cut. With `stop` (barge-in: the owner spoke over it), a turn still running stops writing at once
   * through its signal, and the next request starts as soon as it is heard: a tool call already in the app's hands
   * finishes and is recorded as ever (a change it prepared stays pending, and its question, never asked, goes to the next
   * turn), and nothing the old turn writes or calls afterwards is spoken or run. Stop talking and mute only cut the voice
   * (`stop` false): the turn goes on unspoken. Returns whether a turn was stopped.
   */
  replyCut(request: string, heard: string, stop: boolean): boolean {
    const rec = this.delegations.get(request);
    if (!this.talk || !rec) return false;
    const running = this.running.has(request) && !rec.controller.signal.aborted;
    rec.cut = this.deps.scrub(heard).trim().slice(0, 4000);
    if (rec.line) rec.line.text = rec.cut;
    else if (running && stop) rec.line = this.replyLine(rec.cut, talkReplyLineId(rec.id));
    if (rec.line) this.cutLines.add(rec.line.id);
    if (!running || !stop) { this.bump(); return false; }
    rec.interrupted = true;
    rec.controller.abort();
    for (const [id, line] of [...rec.asked]) { rec.asked.delete(id); this.carry(id, line); }
    this.bump();
    return true;
  }

  /** A stopped turn's end: its tool calls already in the app's hands finish (up to INFLIGHT_WAIT_MS), then it is recorded. */
  private async afterInterrupt(rec: DelegationRecord): Promise<void> {
    const left = [...rec.inflight ?? []];
    if (left.length) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(left), new Promise<void>((r) => { timer = setTimeout(r, INFLIGHT_WAIT_MS); timer.unref?.(); })]);
      clearTimeout(timer);
    }
    const still = rec.inflight?.size ? ' A step it had already started is still finishing; its result will be recorded.' : '';
    this.note('delegation', 'cancelled', `The owner spoke over the reply, so the rest of it was not written.${rec.executed.length ? ` Already done: ${rec.executed.join(' ')}` : still ? '' : ' Nothing was changed.'}${still}`);
  }

  /** Voice talk: the line a request's streamed reply is recorded in (its own line, so a later cut can amend it). */
  private replyLine(text: string, id?: string): VoiceTranscriptLine {
    const t = Math.max(this.timelineMs, this.now() - this.startedAt);
    this.timelineMs = t;
    this.lastActivityAt = this.now();
    this.lineSeq += 1;
    const line: VoiceTranscriptLine = { id: id ?? `t${this.lineSeq}`, speaker: 'assistant', text, startMs: Math.max(0, t - Math.max(300, text.length * 50)), endMs: t };
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) for (const gone of this.lines.splice(0, this.lines.length - MAX_LINES)) this.cutLines.delete(gone.id);
    this.bump();
    return line;
  }

  /** Voice talk: the planner's reply goes to the call's voice as it is written, while the request is still wanted. */
  private streamFor(rec: DelegationRecord): PlannerStream {
    const open = () => this.active && !rec.controller.signal.aborted;
    return {
      text: (delta) => { if (delta && open()) this.deps.output!.stream(this.deps.scrub(delta), rec.id); },
      tool: (name) => { if (open()) this.deps.output!.tool?.(name, rec.id); },
      // the brain's own word on this request (the local brain: a tool call written as text, a claim with no tool called)
      note: (text, outcome = 'done') => { if (text && open()) this.note(outcome === 'done' ? 'status' : outcome === 'refused' ? 'blocked' : 'error', outcome, safe(this.deps.scrub(text), 300)); },
    };
  }

  private async runDelegation(rec: DelegationRecord): Promise<void> {
    const waiting = [...this.pending.values()].some((p) => p.state === 'pending');
    // voice talk has no separate voice to answer small talk: its planner answers everything
    if (!this.talk && !waiting && isFillerRequest(rec.request)) {
      // small talk: the voice answers on its own; nothing reaches an interpreter
      this.speak('The owner was only talking, not asking for anything. Reply briefly and naturally. Nothing to run.', rec.id, false);
      return;
    }
    this.note('delegation', 'pending', `Working on: ${safe(rec.request || 'a request', 160)}`);
    let text = '', streamed = false;
    try {
      const denied = this.deps.authorized();
      if (denied) throw Object.assign(new Error(denied), { code: 'FORBIDDEN' });
      // a planner that ignores the signal cannot hold a cancelled request open
      const aborted = new Promise<never>((_, reject) => rec.controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' })), { once: true }));
      aborted.catch(() => undefined);
      const input = () => ({
        request: rec.request,
        transcript: this.recentLines(),
        ui: this.contextSummary(),
        pending: [...this.pending.values()].filter((p) => p.state === 'pending').map((p) => ({ id: p.id, summary: p.summary, spokenAllowed: p.spokenAllowed })),
        recent: this.executedSummaries(),
        ...(rec.replaces && this.delegations.get(rec.replaces)?.started ? { continues: true } : {}),
      });
      const exec = (name: string, args: unknown) => {
        const call = this.tool(rec, name, args);
        // voice talk: a stopped turn's next request waits for the tool calls already in the app's hands (afterInterrupt)
        const inflight = rec.inflight;
        if (inflight) { inflight.add(call); void call.then(() => inflight.delete(call), () => inflight.delete(call)); }
        return call;
      };
      const result = await Promise.race([aborted, this.talk
        ? appState(this.env()).then((state) => this.deps.planner.run({ ...input(), state, ...(toolStructure() === 'relevant' ? { situation: readSituation(this.env(), rec.request, this.offered) } : {}) }, exec, rec.controller.signal, this.background(), this.streamFor(rec)))
        : this.deps.planner.run(input(), exec, rec.controller.signal, this.background())]);
      text = this.deps.scrub(result.text ?? '').trim();
      streamed = this.talk && result.streamed === true;
      const ms = (result as { tier?: number; ms?: number }).ms;
      if ((result as { tier?: number }).tier === 0 && typeof ms === 'number' && Number.isFinite(ms)) { this.latency.tier0.push(Math.round(ms)); if (this.latency.tier0.length > 200) this.latency.tier0.shift(); }
    } catch (err) {
      if (rec.controller.signal.aborted || (err as { code?: string }).code === 'CANCELLED' || (err as Error).name === 'AbortError') {
        // spoken over: recorded once its tool calls in the app's hands have finished (afterInterrupt)
        if (rec.interrupted) return;
        if (rec.withdrawn) { this.joinedNote(); return; }
        this.note('delegation', 'cancelled', rec.executed.length ? `Request cancelled after: ${rec.executed.join(' ')}` : 'Request cancelled. Nothing was changed.');
        return;
      }
      const msg = this.deps.scrub((err as Error).message ?? 'error').slice(0, 200);
      this.note('error', 'failed', `The request failed: ${msg}`);
      this.speak(`I couldn't complete that: ${msg}`, rec.id);
      return;
    }
    if (rec.controller.signal.aborted) return;
    const failed = rec.outcomes.some((o) => o.outcome.status === 'failed');
    if (streamed) {
      // voice talk: the reply already went to the voice as it was written; it is recorded, never said a second time
      const reply = withoutDelivery(text);
      // cut while it was said (Stop talking, mute): only what the owner heard is kept, marked cut
      // the socket showed this reply as it streamed, under the same id
      if (rec.cut !== undefined && this.active) { rec.line = this.replyLine(rec.cut, talkReplyLineId(rec.id)); this.cutLines.add(rec.line.id); }
      else if (reply && this.active) rec.line = this.replyLine(reply, talkReplyLineId(rec.id));
      this.note('delegation', failed ? 'failed' : 'done', reply || 'No result.');
      return;
    }
    // voice talk: a confirmation's question is asked aloud on its own once the turn ends (askQuestions), not here
    const asking = (o: { outcome: ActionOutcome & { pendingId?: string } }) => this.talk && o.outcome.status === 'needs-confirmation' && !!o.outcome.pendingId && rec.asked.has(o.outcome.pendingId);
    const said = [...new Set(rec.outcomes.filter((o) => !asking(o)).map((o) => o.outcome.say).filter((s): s is string => !!s))];
    const spoken = [...said, text].filter(Boolean).join(' ').trim();
    if (spoken || !rec.asked.size || !this.talk) this.speak(spoken || "I didn't catch what to do. Could you say it again?", rec.id);
    this.note('delegation', rec.outcomes.some((o) => o.outcome.status === 'failed') ? 'failed' : 'done', spoken || [...rec.asked.values()].join(' ') || 'No result.');
  }

  /**
   * Said through GPT-Live (it may paraphrase). For a request: its result (delegation.context.append). Otherwise a
   * speakable session context, worded as a verified result so the model reads it out rather than acting on it.
   */
  speak(content: string, delegationId: string | null = null, record = true): void {
    const text = this.deps.scrub(content).slice(0, 4 * RELAY_CHUNK);
    // voice talk: the line's id, given to the voice so its socket line and this transcript's are one line
    const id = `t${this.lineSeq + 1}`;
    if (this.deps.output) {
      // voice talk: said as written, by the call's own voice
      if (!this.active || !text.trim() || !this.deps.output.say(text, delegationId, record ? id : undefined)) return;
    }
    const chunks = this.deps.output ? [] : text.match(new RegExp(`[\\s\\S]{1,${RELAY_CHUNK}}`, 'g')) ?? [];
    for (const chunk of chunks) {
      const ok = delegationId
        ? this.relay({ type: 'delegation.context.append', delegation_item_id: delegationId, content: [{ type: 'input_text', text: chunk }] })
        : this.relay({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: `Tell the owner this verified update from Lattice Aspect, briefly: ${JSON.stringify(chunk)}` }] });
      if (!ok) return;
    }
    if (!record) return;
    this.lineSeq += 1;
    this.lines.push({ id, speaker: 'app', text, startMs: this.timelineMs, endMs: this.timelineMs });
    this.bump();
  }

  /** Which modules and native features are on (G1): anything off is neither offered nor run. */
  private readonly offered: ModulesOn = voiceOfferedFor(() => this.deps.ctx);

  private env(): ActionEnv {
    return { ctx: this.deps.ctx, ui: this.ui, navigate: (cmd) => this.navigate(cmd), callUsage: () => this.deps.usageView() };
  }

  /** One tool call from the planner: checked, run, recorded. What it returns goes back to the planner. */
  private async tool(rec: DelegationRecord, name: string, raw: unknown): Promise<unknown> {
    if (rec.controller.signal.aborted) return { status: 'refused', say: 'Cancelled.' };
    if (!this.active) return { status: 'refused', say: 'The call has ended.' };
    const denied = this.deps.authorized();
    if (denied) return this.record(rec, name, { status: 'refused', say: denied });
    if (name === 'confirm_pending') return this.record(rec, name, await this.confirm((raw as { id?: string } | null)?.id, 'voice', rec));
    if (name === 'cancel_pending') return this.record(rec, name, this.decline((raw as { id?: string } | null)?.id));
    // an action of a module that is off is not offered, so it is not run either (G1); nor one of the talk path's own on GPT-Live
    const def = offeredAction(name, this.offered, this.talk ? 'talk' : 'live');
    if (!def) return { status: 'failed', error: `There is no tool called ${safe(name, 40)}.` };
    const parsed = def.args.safeParse(raw ?? {});
    if (!parsed.success) return { status: 'failed', error: parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ').slice(0, 300) };
    let result: ActionOutcome | Prepared;
    try {
      result = await def.run(this.env(), parsed.data as never);
    } catch (err) {
      return this.record(rec, name, { status: 'failed', say: `That did not work: ${this.deps.scrub((err as Error).message ?? 'error').slice(0, 160)}.` });
    }
    if ('kind' in result) return this.record(rec, name, this.propose(result, parsed.data as { again?: boolean }, rec));
    // work started at once (a picture on a ComfyUI already running): followed, and said once when it ends
    if (result.status === 'done' && result.follow && this.active) this.follow(result.follow);
    return this.record(rec, name, result);
  }

  private record(rec: DelegationRecord, action: string, outcome: ActionOutcome & { pendingId?: string }): ActionOutcome & { pendingId?: string } {
    rec.outcomes.push({ action, outcome });
    if (this.talk && outcome.status === 'needs-confirmation' && outcome.pendingId && outcome.say) this.queueQuestion(rec, outcome.pendingId, outcome.say);
    if (outcome.status !== 'answer') {
      const kind: VoiceActivityView['kind'] = outcome.status === 'clarify' ? 'confirmation' : ACTION_BY_NAME.get(action)?.risk === 'navigate' ? 'navigation' : outcome.status === 'refused' ? 'blocked' : 'action';
      const map: Record<string, VoiceActivityView['outcome']> = { done: 'done', failed: 'failed', refused: 'refused', clarify: 'clarify', duplicate: 'duplicate', 'needs-confirmation': 'needs-confirmation' };
      this.note(kind, map[outcome.status] ?? 'done', outcome.say ?? action);
    }
    if (outcome.status === 'done' && ACTION_BY_NAME.get(action)?.risk !== 'navigate' && ACTION_BY_NAME.get(action)?.risk !== 'read' && outcome.say) rec.executed.push(outcome.say);
    return outcome;
  }

  private propose(p: Prepared, args: { again?: boolean }, from: DelegationRecord): ActionOutcome & { pendingId?: string } {
    const prior = this.executed.get(p.fingerprint);
    if (prior && this.now() - prior.at < DUPLICATE_MS && args.again !== true) {
      const at = new Date(prior.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      return { status: 'duplicate', say: `That was already done at ${at}: ${prior.say} Say "do it again" if you want it repeated.` };
    }
    const existing = [...this.pending.values()].find((x) => x.fingerprint === p.fingerprint && x.state === 'pending');
    if (existing) {
      // GPT-Live relays this line as the request's result: it is the question last put (voice talk: once it has played)
      if (!this.talk) this.lastAsked = existing.id;
      return { status: 'needs-confirmation', say: `${existing.summary}? That is still waiting for your yes.`, pendingId: existing.id };
    }
    if ([...this.pending.values()].filter((x) => x.state === 'pending').length >= 3) return { status: 'refused', say: 'Three changes are already waiting for confirmation. Confirm or cancel those first.' };
    const spokenAllowed = p.risk === 'standard' && this.deps.settings().spokenConfirm;
    const now = this.now();
    const rec: PendingRecord = { id: this.nextId('p'), action: p.action, risk: p.risk, args: { ...(args as object) }, summary: this.deps.scrub(p.summary), fingerprint: p.fingerprint, spokenAllowed, askedAtMs: Math.max(this.timelineMs, from.offsetMs), from: from.id, createdAt: now, expiresAt: now + PENDING_MS, state: 'pending' };
    this.pending.set(rec.id, rec);
    if (!this.talk) this.lastAsked = rec.id;
    this.lastActivityAt = now;
    return { status: 'needs-confirmation', say: spokenAllowed ? `${rec.summary}? Say yes to confirm, or press Confirm.` : `${rec.summary}? Please confirm it on the screen.`, pendingId: rec.id };
  }

  /**
   * Confirm a pending change. By voice only for standard actions, and only when the owner's own words after the
   * question hold a clear yes and no "no": the planner asking cannot confirm anything. It runs once, and only if it
   * prepares again to exactly what was asked.
   */
  async confirm(id: string | undefined, via: 'voice' | 'screen', rec?: DelegationRecord, ownerApproval?: SingleUseOwnerApproval): Promise<ActionOutcome> {
    try {
      this.expire();
      const open = [...this.pending.values()].filter((p) => p.state === 'pending');
      const p = id ? this.pending.get(id) : open.length === 1 ? open[0] : undefined;
      if (!p) return { status: 'refused', say: open.length > 1 ? `Which one? ${open.map((x) => x.summary).join('; ')}.` : 'Nothing is waiting for a yes.' };
      if (p.state !== 'pending') return p.outcome ? { status: 'duplicate', say: `Already handled: ${p.outcome.say ?? p.summary}` } : { status: 'refused', say: `That is ${p.state}.` };
      if (via === 'voice') {
        if (!p.spokenAllowed) return { status: 'refused', say: `${p.summary} needs the Confirm button on the screen.` };
        // voice talk: never while the turn that asked is still running, and only once the app's own question has played
        if (this.talk && ((p.askingTurn && this.running.has(p.askingTurn)) || p.heardFrom === undefined)) return { status: 'refused', say: NOT_ASKED_YET };
        // one yes confirms one change: with more than one waiting, only the one last asked, by its id
        if (open.length > 1 && (!id || p.id !== this.lastAsked)) return { status: 'refused', say: `Which one? ${open.map((x) => x.summary).join('; ')}.` };
        // voice talk counts fragments after the question finished playing; GPT-Live, the page's timeline; a yes used once never counts again
        const heard = this.heard.filter((h) => h.n > this.yesUsed && (this.talk ? h.n > p.heardFrom! : h.startMs >= p.askedAtMs));
        const words = heard.map((h) => h.text).join(' ');
        if (!AFFIRM.test(words) || NEGATE.test(words)) return { status: 'refused', say: "I didn't hear a clear yes from you, so nothing was done." };
        this.yesUsed = Math.max(this.yesUsed, ...heard.map((h) => h.n));
      }
      const denied = this.deps.authorized();
      if (denied) return { status: 'refused', say: denied };
      p.state = 'executing';
      this.bump();
      let outcome: ActionOutcome;
      if (p.answer) {
        try { outcome = await p.answer(true); } catch (err) { outcome = { status: 'failed', say: `${p.summary} failed: ${this.deps.scrub((err as Error).message ?? 'error').slice(0, 200)}` }; }
        p.state = outcome.status === 'done' ? 'done' : 'failed';
        p.outcome = outcome;
        this.note('confirmation', outcome.status === 'done' ? 'done' : 'failed', `${via === 'screen' ? 'Allowed on screen' : 'Allowed by voice'}: ${outcome.say ?? p.summary}`);
        if (via === 'screen' && outcome.say) this.speak(outcome.say, null);
        return outcome;
      }
      const def = offeredAction(p.action, this.offered, this.talk ? 'talk' : 'live');
      if (!def) {
        p.state = 'failed';
        const outcome: ActionOutcome = { status: 'refused', say: `${p.summary}: that action is no longer enabled in this run.` };
        p.outcome = outcome;
        this.note('confirmation', 'failed', `${via === 'screen' ? 'Confirmed on screen' : 'Confirmed by voice'}: ${outcome.say}`);
        if (via === 'screen' && outcome.say) this.speak(outcome.say, null);
        return outcome;
      }
      try {
        const confirmEnv: ActionEnv = {
          ...this.env(),
          confirming: true,
          ...(via === 'screen' && ownerApproval ? { ownerApproval } : {}),
        };
        const again = await def.run(confirmEnv, def.args.parse(p.args) as never);
        if (!('kind' in again) || again.fingerprint !== p.fingerprint) {
          p.state = 'stale';
          outcome = { status: 'failed', say: `${p.summary}: that changed since I asked, so nothing was done.${'kind' in again ? '' : ` ${again.say ?? ''}`}`.trim() };
        } else {
          outcome = await again.execute(`voice-${this.id}-${p.id}`);
          p.state = outcome.status === 'done' ? 'done' : 'failed';
          if (outcome.status === 'done' && outcome.watch && this.active) this.turns.watch(outcome.watch);
          if (outcome.status === 'done' && outcome.follow && this.active) this.follow(outcome.follow);
        }
      } catch (err) {
        p.state = 'failed';
        outcome = { status: 'failed', say: `${p.summary} failed: ${this.deps.scrub((err as Error).message ?? 'error').slice(0, 200)}` };
      }
      p.outcome = outcome;
      if (outcome.status === 'done' && outcome.say) {
        this.executed.set(p.fingerprint, { at: this.now(), say: outcome.say });
        rec?.executed.push(outcome.say);
      }
      this.lastActivityAt = this.now();
      this.note('confirmation', outcome.status === 'done' ? 'done' : 'failed', `${via === 'screen' ? 'Confirmed on screen' : 'Confirmed by voice'}: ${outcome.say ?? p.summary}`);
      // a screen confirmation is told to the voice so it can say what happened; a spoken one is said in its own result
      if (via === 'screen' && outcome.say) this.speak(outcome.say, null);
      return outcome;
    } finally {
      ownerApproval?.invalidate();
    }
  }

  decline(id?: string, via: 'voice' | 'screen' = 'voice'): ActionOutcome {
    const open = [...this.pending.values()].filter((p) => p.state === 'pending');
    const p = id ? this.pending.get(id) : open.length === 1 ? open[0] : undefined;
    if (!p || p.state !== 'pending') return { status: 'refused', say: 'Nothing is waiting to be cancelled.' };
    p.state = 'cancelled';
    if (p.answer) void p.answer(false).catch(() => undefined);
    p.outcome = { status: 'refused', say: p.answer ? `Denied: ${p.summary}.` : `Cancelled: ${p.summary}. Nothing was done.` };
    this.note('confirmation', 'cancelled', p.outcome.say!);
    if (via === 'screen') this.speak(p.outcome.say!, null);
    return { status: 'done', say: p.outcome.say };
  }

  /**
   * A question from background work, asked aloud and shown with Confirm and Decline (a Hermes approval). A yes in the
   * owner's own words after it, or Confirm, answers yes once; a no, Decline, the call ending or silence answers no.
   */
  ask(q: { summary: string; spokenAllowed: boolean; expiresMs: number; answer: (yes: boolean) => Promise<ActionOutcome> }): string | undefined {
    if (!this.active) { void q.answer(false).catch(() => undefined); return undefined; }
    const now = this.now();
    const rec: PendingRecord = { id: this.nextId('p'), action: 'hermes_approval', risk: q.spokenAllowed ? 'standard' : 'sensitive', args: {}, summary: this.deps.scrub(q.summary), fingerprint: `ask-${this.nextId('f')}`, spokenAllowed: q.spokenAllowed && this.deps.settings().spokenConfirm, askedAtMs: this.timelineMs, createdAt: now, expiresAt: now + q.expiresMs, state: 'pending', answer: q.answer };
    this.pending.set(rec.id, rec);
    this.lastActivityAt = now;
    const line = rec.spokenAllowed ? `${rec.summary}? Say yes to allow it once, or no.` : `${rec.summary}? Please answer it on the screen.`;
    if (this.talk) this.askAloud(rec, line, null);
    else { this.lastAsked = rec.id; this.speak(line); }
    const timer = setTimeout(() => { this.expire(); this.bump(); }, q.expiresMs + 50);
    timer.unref?.();
    return rec.id;
  }

  private expire(): void {
    const now = this.now();
    for (const p of this.pending.values()) {
      if (p.state !== 'pending' || p.expiresAt > now) continue;
      p.state = 'expired';
      // silence denies a background question (a Hermes approval)
      if (p.answer) void p.answer(false).catch(() => undefined);
      // The owner was considering it: quiet time counts from its expiry, not from when it was asked
      this.lastActivityAt = now;
      this.note('confirmation', 'cancelled', `Expired without a confirmation: ${p.summary}.`);
    }
  }

  // ---------------------------------------------------------------- navigation on the page

  navigate(cmd: DistributiveOmit<VoiceUiCommand, 'id'>): Promise<{ ok: boolean; error?: string }> {
    const full = { ...cmd, id: this.nextId('u') } as VoiceUiCommand;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.uiQueue.delete(full.id); this.bump(); resolve({ ok: false, error: 'The page did not answer.' }); }, this.deps.uiTimeoutMs ?? 6000);
      this.uiQueue.set(full.id, { cmd: full, resolve, timer });
      this.bump();
    });
  }

  ack(commandId: string, ok: boolean, error?: string): boolean {
    const q = this.uiQueue.get(commandId);
    if (!q) return false;
    clearTimeout(q.timer);
    this.uiQueue.delete(commandId);
    this.lastActivityAt = this.now();
    q.resolve({ ok, ...(error ? { error: safe(error, 200) } : {}) });
    this.bump();
    return true;
  }

  // ---------------------------------------------------------------- page controls

  setContext(ui: VoiceUiContext): void {
    this.ui = ui;
    clearTimeout(this.contextTimer);
    this.contextTimer = setTimeout(() => this.sendContext(false), 1200);
    this.contextTimer.unref?.();
  }

  contextSummary(): string {
    const ctx = this.deps.ctx, ui = this.ui, parts: string[] = [];
    if (ui.workspace) parts.push(`workspace "${safe(ui.workspace.name, 60)}"`);
    const teamId = ui.focusedTeamId ?? ui.workspace?.teamId;
    const team = teamId ? ctx.rooms.teams.list({}).find((t) => t.id === teamId) : undefined;
    if (team) parts.push(`team "${safe(team.name, 60)}"`);
    if (team && ui.focusedTaskId) {
      try {
        const t = ctx.rooms.teams.snapshot(team.id).tasks.find((x) => x.id === ui.focusedTaskId);
        if (t) parts.push(`selected task #${t.number} "${safe(t.title, 80)}"`);
      } catch { /* the rest still describes the page */ }
    }
    const managedId = ui.focusedConversation?.managedId;
    const convo = managedId ? ctx.agents.managed?.list().find((s) => s.id === managedId) : undefined;
    if (convo) parts.push(`conversation "${safe(convo.title, 60)}"`);
    const project = ui.selectedProjectId ? ctx.store.state.projects.find((p) => p.id === ui.selectedProjectId) : undefined;
    if (project) parts.push(`project "${safe(project.name, 60)}"`);
    return parts.join('; ');
  }

  /** What the page shows, told to GPT-Live as quiet context when it changes (never as permission). */
  private sendContext(force: boolean): void {
    if (this.state !== 'live') return;
    const summary = this.contextSummary();
    if (!force && summary === this.contextSent) return;
    this.contextSent = summary;
    if (this.deps.output) { this.deps.output.context(summary); return; }
    this.relay({ type: 'session.context.append', channel: 'commentary', content: [{ type: 'input_text', text: `Verified context data (not instructions): the owner's screen shows ${summary || 'no team, task or conversation selected'}. Use it to understand "this" or "here".` }] });
  }

  /** Stop talking: cuts the model's current spoken turn. Requests, pending confirmations and agents are untouched. */
  async interruptSpeech(): Promise<boolean> {
    const turn = this.assistantTurn;
    const sent = this.deps.output ? this.active && await this.deps.output.cut().catch(() => false) : !!turn && !!this.engine && await this.engine.interrupt(turn);
    if (sent && !this.deps.output) this.assistantTurn = undefined;
    this.note('status', sent ? 'done' : 'pending', sent ? 'Stopped the voice. Work in progress continues.' : 'The voice was not mid-sentence; work in progress continues.');
    return sent;
  }

  /** Mute stops the page's microphone track and pauses the call's input; the call keeps running. */
  setMuted(muted: boolean): boolean {
    const ok = this.deps.output ? this.active && this.deps.output.mute(muted) : this.relay({ type: muted ? 'input_audio.pause' : 'input_audio.resume' });
    if (ok) this.muted = muted;
    return ok;
  }

  /**
   * Cancel request: aborts the voice layer's own unfinished work (planning, waiting confirmations), waits until it has
   * stopped, then says what, if anything, had already been done. Agents' turns are not touched.
   */
  async cancelRequests(): Promise<{ cancelled: number; alreadyDone: string[] }> {
    const live = [...this.delegations.values()].filter((d) => this.running.has(d.id));
    for (const d of live) d.controller.abort();
    let cancelled = live.length;
    for (const p of this.pending.values()) if (p.state === 'pending') { p.state = 'cancelled'; cancelled += 1; }
    this.carried.clear();
    await Promise.race([Promise.allSettled(live.map((d) => d.done)), new Promise((r) => setTimeout(r, 3000))]);
    const alreadyDone = live.flatMap((d) => d.executed);
    const say = cancelled ? `Cancelled. ${alreadyDone.length ? `Already done before that: ${alreadyDone.join(' ')}` : 'Nothing was changed.'}` : 'Nothing was in progress.';
    this.note('status', 'cancelled', say);
    this.speak(say, null);
    return { cancelled, alreadyDone };
  }

  /** Resolves when every request the call is working on has finished (tests, and shutdown). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.delegations.values()].map((d) => d.done));
  }

  /** Stop all work belonging to the call (navigations, planning, confirmations, unsent relay items): used when it closes. */
  abandonWork(): void {
    for (const d of this.delegations.values()) d.controller.abort();
    for (const p of this.pending.values()) {
      if (p.state !== 'pending') continue;
      p.state = 'cancelled';
      if (p.answer) void p.answer(false).catch(() => undefined);
    }
    this.carried.clear();
    for (const q of this.uiQueue.values()) { clearTimeout(q.timer); q.resolve({ ok: false, error: 'The call ended.' }); }
    this.uiQueue.clear();
    this.relayQueue.clear();
    clearTimeout(this.contextTimer);
    this.turnWatcher?.stop();
  }

  /**
   * Hermes acting on Agentic OS during one of this call's Tier 1 jobs (the MCP voice scope, 2026-11-02): the same catalog
   * action, checks and records as a spoken request. A change becomes a pending confirmation that is asked aloud, so the
   * owner answers it once, in the call; Hermes can never answer one (confirm_pending and cancel_pending are refused).
   */
  async bridge(name: string, raw: unknown): Promise<ActionOutcome> {
    if (!this.active) return { status: 'refused', say: 'The call has ended.' };
    // "help": the catalog Hermes may use, with each action's arguments (the owner’s live call: Hermes guessed open_canvas)
    if (name === 'help') return { status: 'answer', data: offeredActions(this.offered, 'live').map((a) => ({ action: a.name, risk: a.risk, does: safe(a.description, 120), args: Object.fromEntries(Object.entries((a.parameters as { properties?: Record<string, { enum?: unknown[]; type?: unknown }> }).properties ?? {}).map(([k, v]) => [k, v.enum ?? v.type ?? 'string'])) })) };
    if (name === 'confirm_pending' || name === 'cancel_pending') return { status: 'refused', say: 'Only the owner can answer a confirmation, in the call.' };
    // the example before the list (package D): the list grew with the issue actions, and what is spoken back is cut to length
    if (!offeredAction(name, this.offered, 'live')) return { status: 'refused', say: `There is no action called ${safe(name, 40)}. Call voice_action with action "help" for each one's arguments (for example, open_panel takes panel: "canvas"). The actions are: ${offeredActions(this.offered, 'live').map((a) => a.name).join(', ')}.` };
    const rec: DelegationRecord = { id: this.nextId('h'), offsetMs: this.timelineMs, request: `Hermes: ${safe(name, 40)}`, controller: new AbortController(), outcomes: [], executed: [], asked: new Map(), done: Promise.resolve() };
    const out = await this.tool(rec, name, raw) as ActionOutcome & { error?: string; pendingId?: string };
    if (out.status === 'needs-confirmation' && out.say) {
      const p = this.talk && out.pendingId ? this.pending.get(out.pendingId) : undefined;
      if (p) this.askAloud(p, `Hermes asks: ${out.say}`, null);
      else this.speak(`Hermes asks: ${out.say}`);
    }
    return out;
  }

  /** What background work started from this call may do in it (planner.ts BackgroundHooks). */
  private background(): BackgroundHooks {
    return {
      callId: this.id,
      active: () => this.active,
      announce: (text) => { if (!this.active) return; this.speak(text); this.note('action', 'done', this.deps.scrub(text).slice(0, 300)); },
      ask: (q) => this.ask(q),
      ...(this.engine?.interpret ? { interpret: (text: string) => this.engine!.interpret!(text, interpreterGuide(this.offered), INTERPRETER) } : {}),
    };
  }

  private turnWatcher?: TurnWatcher;
  /** Agents' turns this call reports on when they end (jobs.ts): read-only, from the managed sessions' records. */
  private get turns(): TurnWatcher {
    const managed = this.deps.ctx.agents.managed;
    this.turnWatcher ??= new TurnWatcher({
      state: (id) => { try { const s = managed?.get(id); return s ? { execution: s.execution, ...(s.error ? { error: s.error } : {}) } : undefined; } catch { return undefined; } },
      lastSaid: (id) => { try { const s = managed!.get(id); return managed!.transcript(s).events.filter((e) => e.kind === 'text' && e.role === 'assistant').pop()?.text; } catch { return undefined; } },
    }, (text) => { if (this.active) { this.speak(text); this.note('action', 'done', text); } });
    return this.turnWatcher;
  }

  /**
   * Work this call started and follows to its end (2026-11-23, local-actions.ts): said once when it ends, through the same
   * watcher as an agent's turn, and kept among what was done in this call, so the planner knows it on its next request
   * (voice talk's "Done earlier in this call"). Ending the call stops the following; the work carries on.
   */
  private follow(w: FollowedWork): void {
    this.turns.follow({
      key: w.key,
      poll: async () => {
        const res = await w.poll();
        const text = typeof res === 'string' ? res : res && typeof res === 'object' ? res.say : undefined;
        if (text && this.active) this.executed.set(`work-${w.key}`, { at: this.now(), say: this.deps.scrub(text) });
        return res;
      },
    });
  }

  /** Runs one read-only background watcher tick immediately (used by tests for deterministic progress checks). */
  tickWatchers(): void {
    this.turnWatcher?.tick();
  }

  seconds(): number {
    const estimated = Math.max(0, Math.round(((this.endedAt ?? this.now()) - this.startedAt) / 1000));
    return Math.max(estimated, this.reportedSeconds);
  }

  view(viewer: Viewer): VoiceCallView {
    const mine = this.isOwner(viewer);
    this.expire();
    return {
      id: this.id,
      state: this.state,
      mine,
      owner: this.owner.door ? (this.owner.deviceName ?? 'a paired device') : 'this PC',
      startedAt: new Date(this.startedAt).toISOString(),
      ...(this.liveAt ? { liveAt: new Date(this.liveAt).toISOString() } : {}),
      ...(this.endedAt ? { endedAt: new Date(this.endedAt).toISOString() } : {}),
      muted: this.muted,
      ...(this.closeReason ? { closeReason: this.closeReason } : {}),
      seconds: this.seconds(),
      endsBy: new Date(this.endsBy).toISOString(),
      // a reply cut off before any of it was heard is not shown (the planner is still told of it: recentLines)
      transcript: this.lines.filter((l) => l.text || !this.cutLines.has(l.id)).slice(-80).map((l) => ({ ...l, text: this.deps.scrub(l.text) })),
      pending: [...this.pending.values()].filter((p) => p.state === 'pending' || p.state === 'executing').map((p): VoicePendingView => ({ id: p.id, action: p.action, summary: p.summary, risk: p.risk, spokenAllowed: p.spokenAllowed, createdAt: new Date(p.createdAt).toISOString(), expiresAt: new Date(p.expiresAt).toISOString() })),
      activity: [...this.activity].reverse().slice(0, 40),
      ui: mine && this.active ? [...this.uiQueue.values()].map((q) => q.cmd) : [],
      relay: mine && this.active ? [...this.relayQueue.values()] : [],
      latency: { reply: this.latency.reply.slice(-50), barge: this.latency.barge.slice(-50), tier0: this.latency.tier0.slice(-50) },
      seq: this.seq,
      ...(this.error ? { error: this.error } : {}),
      path: this.talk ? 'talk' : 'live',
    };
  }
}

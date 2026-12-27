import { coded } from '../../../lib/http.js';
import { loopbackBase, type LocalEndpointConfig } from '../../../local/endpoints.js';
import { localEndpoint, parseModelList, streamChat, type ChatMessage, type LocalEndpoint } from '../../../agents/managed/local-client.js';
import { DEFAULT_CHARS_PER_TOKEN, LOW_MARK, charsPerToken, inputBudget, replyRoom, sizeOf, textOf } from '../../../agents/managed/local-context.js';
import type { BrainAnswer, BrainAskHandlers, BrainContext, BrainLocated, BrainReported, BrainRuntime, BrainStartOptions, BrainTool, VoiceBrain } from '../types.js';
import { ReplyFilter } from './local-text.js';

/**
 * The local brain (2026-11-23; docs/voice/README.md, "A local model as the brain"): a model on this PC's own card answers a
 * talk call, so a voice setup needs no subscription. The owner’s brief that day: a hybrid voice agent whose brain is a cloud
 * subscription (the Codex and Claude brains) or a local model, set up in one press for a new user.
 *
 * It talks to one OpenAI-compatible model server that the app's own Local models list holds (a llama.cpp server the
 * one-press setup or a launch profile started, or a configured endpoint), chosen in Settings (`talk.brain.endpoint`):
 * POST /v1/chat/completions with streaming and tool calling (local-client.ts streamChat, the Local agents' own client). The
 * tools are the call's (brain/tools.ts: the voice action catalog with the Local models and Image and video actions, plus
 * confirm_pending and cancel_pending), each call is handed to the call's tool() through BrainStartOptions.call exactly as
 * the other brains hand theirs, and its result goes back as the tool message. Nothing else is different: the session, the
 * splitter, the turn and interruption rules, the confirmations and the hand-off to the team in focus are the session's and
 * the call's, unchanged.
 *
 * What it keeps to:
 * - **Loopback only, and only the list's servers.** The address is checked by loopbackBase (127.0.0.1, localhost, [::1]);
 *   the endpoint must be in Local models' list at the start and before every turn (a launch profile's server leaves the
 *   list when it stops); no redirect is followed when it is probed. No API key is read or sent: the client is made with an
 *   empty environment, and a server that asks for a key is refused in plain words.
 * - **The real window.** The window is the owner's figure for the endpoint, else the server's own (llama.cpp's /props
 *   n_ctx, else its model list), else what the launch settings set it up for; never a figure assumed here. With none, the
 *   brain does not start and says why. History is fitted to it as Local agents fit theirs (local-context.ts: a fifth kept
 *   for the reply, tokens counted at the server's own measured rate): older turns are kept compact (the owner's words, the
 *   results' status and say lines) and, once the conversation outgrows the window, the oldest turns are left out down to
 *   LOW_MARK, so the beginning of each request stays the same for the server's prompt cache.
 * - **Plainly about what a model did not do.** A tool call written as text is never spoken or run: the activity says the
 *   model did not call the tool, it is asked once to call it properly, and if it writes one again the voice says nothing
 *   was done (the turn is then `settled`: no other check is added to it). A reply that claims an action in a turn that
 *   called no tool, or one the turn's last tool result contradicts, gets a short spoken correction and an activity line from
 *   the claim check (../claim-check.ts), which since list 2 (2026-11-23) the planner runs for every talk brain: this brain
 *   tells it the turn's last reply (its last step's words), the calls it answered itself (`declined`), and keeps the
 *   correction in its history (`corrected`), as it did when the check was its own. Thinking is never spoken (local-text.ts).
 *
 * It runs in the service's own process: there is no process to own, so `identity` stays unset and stop() only stops the
 * request in flight.
 */

/** Added to the call's instructions for a local model: small, measured (LOCAL_RULES_BYTES in the tests). */
export const LOCAL_BRAIN_RULES = `

On this PC's own model:
- Use a tool only by calling it through the tool interface. Never write a tool call, JSON or code in your reply: everything you write is spoken aloud.
- Never say something was done unless a tool result in this turn says so.`;

/** Said when the model wrote a tool call as text twice in one turn: the truth, in the voice's own words. */
export const TEXT_CALL_SAID = 'I meant to use one of the app’s tools there, but the model wrote it out instead of calling it, so nothing was done. Could you ask me again?';
/** Asked of the model once per turn after it wrote a tool call as text. */
export const TEXT_CALL_RETRY = 'You wrote a tool call as plain text, so it was not run and nothing was done. If a tool is needed, call it through the tool interface now; otherwise answer in plain spoken words.';

/** How long a probe of the server may take. */
const PROBE_MS = 3_000;
/** How long one turn may run (every step, tool calls included) before it is stopped. */
const TURN_MS = 120_000;
/** The most tool-calling steps one turn may take. */
export const MAX_STEPS = 8;
/** How long a reading of the server answers the page's status before it is read again (in the background). */
const KEEP_MS = 10_000;

const NO_CHOICE = 'Choose which local model server the voice uses, in Settings › Voice › Voice talk. If none is running, Local models sets one up in one press.';
const NO_SERVER = 'No local model server is running. Set one up and start it in Local models (one press there picks a model for this PC), then choose it for the voice.';
const notListed = 'The local model server chosen for the voice is not in Local models’ list now: it may have stopped. Start it in Local models, or choose another.';
const STILL = 'Lattice Aspect is still checking the local model server. Check again in a moment.';
const n = (x: number) => x.toLocaleString('en-US');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

export type WindowSource = 'owner' | 'server' | 'model list' | 'launch settings';
const SOURCE_WORDS: Record<WindowSource, string> = { owner: 'your figure for it in Local models', server: 'the server’s /props', 'model list': 'the server’s model list', 'launch settings': 'its launch settings' };

/** What a probe of the chosen server found. */
export type LocalBrainProbe =
  | { ok: true; origin: string; host: string; label: string; models: string[]; window?: { tokens: number; source: WindowSource } }
  | { ok: false; problem: string };

/** The endpoint chosen in Settings, from the list; or why there is none. */
export function chosenEndpoint(c: BrainContext | undefined): { endpoint: LocalEndpointConfig } | BrainLocated {
  const list = c?.localEndpoints?.() ?? [], id = c?.settings?.endpoint?.trim();
  // with none chosen the page offers Local models too: the list may hold only servers that are not running
  if (!id) return { missing: [list.length ? NO_CHOICE : NO_SERVER], needs: 'local-server' };
  const endpoint = list.find((e) => e.id === id);
  return endpoint ? { endpoint } : { missing: [notListed], needs: 'local-server' };
}

async function getJson(url: string, ms: number): Promise<{ status: number; body?: unknown }> {
  const r = await fetch(url, { redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  const text = await r.text().catch(() => '');
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = undefined; }
  return { status: r.status, body };
}

/**
 * One reading of a Local models server for the voice: on this PC only, no key, no redirect; its models (GET /v1/models)
 * and the window it serves (the owner's figure, llama.cpp's GET /props, the model list, the launch settings).
 */
export async function probeLocalServer(e: LocalEndpointConfig, ms = PROBE_MS): Promise<LocalBrainProbe> {
  const base = loopbackBase(e.baseUrl);
  if (!base) return { ok: false, problem: `${e.label} is not on this PC (127.0.0.1), so the voice brain does not use it.` };
  // loopbackBase has no trailing slash; an address given with /v1 is the same server
  const origin = base.replace(/\/v1$/, ''), host = new URL(base).host, label = e.label;
  let listed: { status: number; body?: unknown };
  try { listed = await getJson(`${origin}/v1/models`, ms); } catch { return { ok: false, problem: `${label} is not running at ${host}.` }; }
  if (listed.status === 401 || listed.status === 403) return { ok: false, problem: `${label} at ${host} asks for an API key. The voice brain sends none, so choose a server that needs no key.` };
  if (listed.status >= 300 && listed.status < 400) return { ok: false, problem: `${label} at ${host} answered with a redirect, which the voice brain does not follow.` };
  if (listed.status !== 200) return { ok: false, problem: `${label} at ${host} answered ${listed.status} for its model list.` };
  let models: ReturnType<typeof parseModelList>;
  try { models = parseModelList(listed.body); } catch (error) { return { ok: false, problem: `${label} at ${host}: ${(error as Error).message}` }; }
  let served: number | undefined;
  try {
    const props = await getJson(`${origin}/props`, ms);
    const n_ctx = (props.body as { default_generation_settings?: { n_ctx?: unknown } } | undefined)?.default_generation_settings?.n_ctx;
    if (props.status === 200 && typeof n_ctx === 'number' && Number.isInteger(n_ctx) && n_ctx >= 1024) served = n_ctx;
  } catch { /* a server with no /props (Strata, vLLM) says its window in its model list */ }
  const listedWindow = Math.max(0, ...models.map((m) => m.context ?? 0));
  const window = e.windowTokens ? { tokens: e.windowTokens, source: 'owner' as const }
    : served ? { tokens: served, source: 'server' as const }
      : listedWindow >= 1024 ? { tokens: listedWindow, source: 'model list' as const }
        : e.contextTokens ? { tokens: e.contextTokens, source: 'launch settings' as const } : undefined;
  return { ok: true, origin, host, label, models: models.map((m) => m.id), ...(window ? { window } : {}) };
}

/** Whether a reading can carry a call with these settings: the model it lists, and a window it says. */
function judge(p: LocalBrainProbe, model: string): BrainLocated {
  if (!p.ok) return { missing: [p.problem, 'Start it in Local models (one press there sets one up), then check again.'], needs: 'local-server' };
  if (!p.models.length) return { missing: [`${p.label} at ${p.host} lists no model.`] };
  if (model && !p.models.includes(model)) return { missing: [`${p.label} does not serve the model ${model} (it lists ${p.models.slice(0, 4).join(', ')}). Choose its model again.`] };
  if (!p.window) return { missing: [`${p.label} did not say how long a context window it serves (no /props and no window in its model list), so the voice cannot keep the conversation inside it.`] };
  return { missing: [] };
}

/** A finished turn as the history keeps it, compact (see compactTurn). */
type Kept = ChatMessage[];

/** The owner's words only, from a turn's message (brain/system.ts turnText ends with them); the data was for that turn. */
export function compactRequest(text: string): string {
  const at = text.lastIndexOf('\nThe owner said: ');
  return at >= 0 ? text.slice(at + 1) : text;
}

/** A tool result as an older turn keeps it: its status, the app's say line, a pending id, an error; the data was for then. */
export function compactResult(text: string): string {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ['status', 'say', 'pendingId', 'error']) if (o[k] !== undefined) out[k] = o[k];
    return JSON.stringify(out);
  } catch { return text.slice(0, 400); }
}

function compactTurn(turn: ChatMessage[]): Kept {
  return turn.map((m) => (m.role === 'user' ? { role: 'user', content: compactRequest(textOf(m.content)) } : m.role === 'tool' ? { role: 'tool', tool_call_id: m.tool_call_id, content: compactResult(m.content) } : m));
}

export interface LocalBrainOptions {
  /** How long one turn may run (default two minutes). */
  turnMs?: number;
  /** How long a probe of the server may take (default 3 s). */
  probeMs?: number;
  /** Told after each request of a turn what it carried and what the server reported (the check script's measurements). */
  onStep?: (s: { tools: number; toolBytes: number; usage?: Record<string, unknown>; timings?: Record<string, unknown> }) => void;
}

export class LocalBrain implements VoiceBrain {
  onExit?: (reason: string) => void;
  readonly reported: BrainReported = {};
  readonly notices: string[] = [];
  /** What each request carries before any conversation: the instructions and the tool list, in bytes (measured at start). */
  readonly measured = { systemBytes: 0, toolBytes: 0 };
  private system = '';
  private wire: unknown[] = [];
  private names = new Set<string>();
  private callTool?: BrainStartOptions['call'];
  private endpoint?: LocalEndpointConfig;
  private client?: LocalEndpoint;
  private model = '';
  private window = 0;
  private history: Kept[] = [];
  /** The turn last kept, and all it said, until the planner's correction for it (corrected) or the next turn. */
  private lastTurn?: { kept: Kept; said: string };
  private perToken = DEFAULT_CHARS_PER_TOKEN;
  /** A thinking leak happened in this call: every later step is held to its end before anything of it is said. */
  private holdAll = false;
  private running?: Promise<unknown>;
  private current?: AbortController;
  private started = false;
  private stopped = false;

  constructor(private readonly c: BrainContext = {}, private readonly opts: LocalBrainOptions = {}) {}

  /** The chosen endpoint, as Local models' list has it now; refused in plain words when it is not there. */
  private listed(): LocalEndpointConfig {
    const got = chosenEndpoint(this.c);
    if ('missing' in got) throw coded(got.missing.join(' '), 'UNAVAILABLE');
    return got.endpoint;
  }

  async start(o: BrainStartOptions): Promise<void> {
    if (this.started) throw coded('This voice brain was already started.', 'CONFLICT');
    if (this.stopped) throw coded('This voice brain was stopped; a new call needs a new one.', 'CONFLICT');
    const e = this.listed();
    const p = await probeLocalServer(e, this.opts.probeMs ?? PROBE_MS);
    const wanted = this.c.settings?.model?.trim() ?? '';
    const verdict = judge(p, wanted);
    if (verdict.missing.length || !p.ok || !p.window) throw coded(verdict.missing.join(' '), 'UNAVAILABLE');
    if (this.stopped) throw coded('The voice brain was stopped while it was starting.', 'CANCELLED');
    for (const t of o.tools) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(t.name) || this.names.has(t.name)) throw coded(`The local voice brain was refused: the tool name ${JSON.stringify(t.name.slice(0, 64))} is not a unique plain name.`, 'FORBIDDEN');
      this.names.add(t.name);
    }
    this.endpoint = e;
    // no key is read: an empty environment, whatever the endpoint's keyEnv names
    this.client = localEndpoint(p.origin, 'NO_KEY', {}, e.label);
    this.model = wanted || p.models[0]!;
    this.window = p.window.tokens;
    this.system = `${o.system}${LOCAL_BRAIN_RULES}`;
    this.wire = o.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    this.measured.systemBytes = Buffer.byteLength(this.system);
    this.measured.toolBytes = Buffer.byteLength(JSON.stringify(this.wire));
    this.callTool = o.call;
    const fixed = Math.ceil((sizeOf({ role: 'system', content: this.system }) + sizeOf(this.wire)) / this.perToken);
    if (fixed >= inputBudget(this.window)) throw coded(`${e.label} serves a ${n(this.window)}-token window, too small for the voice's instructions and tools (about ${n(fixed)} tokens, with ${n(replyRoom(this.window))} kept for the reply). Start it with a longer window in Local models.`, 'UNAVAILABLE');
    this.reported.model = this.model;
    this.notices.push(`The local brain uses ${e.label} at ${p.host} with ${this.model}, at a ${n(this.window)}-token window (from ${SOURCE_WORDS[p.window.source]}). Its instructions and tools add ${n(Math.round((this.measured.systemBytes + this.measured.toolBytes) / 1024))} KB to each request, about ${n(fixed)} tokens.`);
    this.started = true;
  }

  async ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<BrainAnswer> {
    if (!this.started || this.stopped || !this.client) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    // a stopped turn is let unwind (at most 5 s) before the next request is sent
    if (this.running) await Promise.race([this.running.catch(() => undefined), sleep(5000)]);
    if (signal.aborted) return { text: '' };
    if (!this.started || this.stopped) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    // still the list's, at the same address: a launch profile's server leaves the list when it stops
    const e = this.listed();
    if (loopbackBase(e.baseUrl) !== loopbackBase(this.endpoint!.baseUrl)) throw coded(`${e.label} moved to another address since the call started. End the call and start a new one.`, 'UNAVAILABLE');
    const run = this.turn(text, on, signal);
    this.running = run;
    try { return await run; } finally { if (this.running === run) this.running = undefined; }
  }

  private async turn(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<BrainAnswer> {
    const ctl = new AbortController(), limitMs = this.opts.turnMs ?? TURN_MS;
    this.current = ctl;
    let timedOut = false;
    const onAbort = () => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const limit = setTimeout(() => { timedOut = true; ctl.abort(); }, limitMs);
    const turn: ChatMessage[] = [{ role: 'user', content: text }];
    const note = (t: string, outcome: 'done' | 'refused' | 'failed' = 'refused') => { if (!signal.aborted) try { on.note?.(t, outcome); } catch { /* the call's own handler */ } };
    let said = '', called = 0, retried = false;
    // a correction the planner adds to this turn is kept with it (corrected), not with an earlier one
    this.lastTurn = undefined;
    // a call this brain answers itself, without running it, is told to the claim check (the planner's)
    const declined = (name: string) => { if (!signal.aborted) try { on.declined?.(name); } catch { /* the call's own handler */ } };
    const say =(piece: string) => { if (!piece || signal.aborted) return; said += piece; try { on.text(piece); } catch { /* the call's own handler */ } };
    try {
      for (let step = 0; ; step++) {
        const messages = this.fit(turn, note);
        const filter = new ReplyFilter(say, this.names, this.holdAll);
        let r: Awaited<ReturnType<typeof streamChat>>;
        try {
          r = await streamChat(this.client!, { model: this.model, messages, tools: this.wire, maxTokens: replyRoom(this.window) }, { text: (d) => filter.push(d) }, ctl.signal, { idleMs: limitMs });
        } catch (error) {
          if (signal.aborted) return { text: said.trim() };
          if (timedOut) throw coded(`The local model did not finish its reply within ${Math.round(limitMs / 1000)} seconds; the turn was stopped.`, 'UNAVAILABLE');
          const server = String((error as { serverText?: unknown }).serverText ?? '');
          if (/tool|jinja|function/i.test(server) && [400, 500, 501].includes(Number((error as { status?: unknown }).status))) throw coded(`${this.endpoint!.label} refused tool calling, so the voice cannot use the app's tools on it (llama.cpp needs --jinja). Its words: ${server.slice(0, 160)}`, 'UNAVAILABLE');
          throw error;
        }
        const prompt = Number(r.usage?.prompt_tokens);
        if (prompt > 0) this.perToken = charsPerToken({ chars: sizeOf(messages) + sizeOf(this.wire), tokens: prompt });
        if (this.opts.onStep) try { this.opts.onStep({ tools: this.wire.length, toolBytes: Buffer.byteLength(JSON.stringify(this.wire)), ...(r.usage ? { usage: r.usage } : {}), ...(r.timings ? { timings: r.timings } : {}) }); } catch { /* the check script's own handler */ }
        const f = filter.end();
        if (f.orphan) this.holdAll = true;
        if (f.leaked) note('The model wrote some of its thinking as plain text (with no opening tag), so part of it may have been said. Each later reply in this call is held until it ends. Turning on the server’s reasoning extraction avoids this.', 'failed');
        if (signal.aborted) return { text: said.trim() };
        if (r.toolCalls.length) {
          turn.push({ role: 'assistant', content: f.spoken || null, tool_calls: r.toolCalls });
          for (const tc of r.toolCalls) {
            let result: string;
            const name = tc.function.name;
            if (signal.aborted) result = JSON.stringify({ status: 'refused', say: 'The owner spoke over this request: it ended, so nothing was run.' });
            else if (!this.names.has(name)) { result = JSON.stringify({ status: 'refused', say: `There is no tool named ${name.slice(0, 60)}; nothing was run.` }); note(`The model called ${name.slice(0, 60)}, which is not one of its tools, so nothing was run.`); declined(name); }
            else {
              let args: unknown;
              try { args = tc.function.arguments.trim() ? JSON.parse(tc.function.arguments) : {}; } catch { args = undefined; }
              if (args === undefined || typeof args !== 'object' || Array.isArray(args)) { result = JSON.stringify({ status: 'refused', say: `The arguments for ${name} were not a JSON object, so it was not run.` }); note(`The model's call to ${name} had arguments that were not a JSON object, so it was not run.`); declined(name); }
              else {
                called++;
                try { on.tool(name); } catch { /* the call's own handler */ }
                try { result = String(await this.callTool!(name, args)); } catch { result = JSON.stringify({ status: 'failed', say: 'The tool failed inside Lattice Aspect; nothing was changed.' }); }
              }
            }
            turn.push({ role: 'tool', tool_call_id: tc.id, content: result });
          }
          if (signal.aborted) return { text: said.trim() };
          if (step + 1 >= MAX_STEPS) {
            note(`The model called tools ${MAX_STEPS} times in a row without answering, so the turn was stopped.`, 'failed');
            turn.push({ role: 'assistant', content: said.trim() });
            return { text: said.trim(), settled: true };
          }
          continue;
        }
        if (f.textCall) {
          note(`The model wrote a call to ${f.textCall.name} as text instead of calling the tool, so it was not run.`);
          turn.push({ role: 'assistant', content: f.spoken || `(a call to ${f.textCall.name}, written as text)` });
          if (!retried) { retried = true; turn.push({ role: 'user', content: TEXT_CALL_RETRY }); continue; }
          say(`${said && !/\s$/.test(said) ? ' ' : ''}${TEXT_CALL_SAID}`);
          turn[turn.length - 1] = { role: 'assistant', content: said.trim() };
          return { text: said.trim(), settled: true };
        }
        turn.push({ role: 'assistant', content: f.spoken });
        // the claim check is the planner's for every brain (../claim-check.ts): it judges this step's words, the turn's last reply
        return { text: said.trim(), reply: f.spoken };
      }
    } finally {
      clearTimeout(limit);
      signal.removeEventListener('abort', onAbort);
      if (this.current === ctl) this.current = undefined;
      // kept for the next turns: a whole turn, or a stopped one whose tool calls ran (so the model knows what was done);
      // a turn stopped before it did anything is left out. The roles stay alternating: a turn always ends with the model's.
      const last = turn[turn.length - 1]!;
      if (last.role !== 'user' && (!signal.aborted || called > 0)) {
        if (last.role === 'tool') turn.push({ role: 'assistant', content: said.trim() });
        const kept = compactTurn(turn);
        this.history.push(kept);
        this.lastTurn = { kept, said };
      }
    }
  }

  /**
   * The claim check's spoken correction for the turn that just ended (the planner's, ../claim-check.ts): kept in this brain's
   * history as the end of that turn's reply, so the model's next request carries what the owner heard, as when the check
   * was this brain's own. Codex and Claude Code keep their own sessions and have no such method.
   */
  corrected(piece: string): void {
    const t = this.lastTurn;
    this.lastTurn = undefined;
    if (!t || this.history.at(-1) !== t.kept) return;
    const at = t.kept.length - 1;
    if (t.kept[at]?.role === 'assistant') t.kept[at] = { role: 'assistant', content: `${t.said}${piece}`.trim() };
  }

  /**
   * The request for one step: the instructions, the history that fits and this turn whole. When it does not fit, the oldest
   * turns are left out for good, down to LOW_MARK of the budget, so the requests after keep one beginning.
   */
  private fit(turn: ChatMessage[], note: (text: string, outcome?: 'done') => void): ChatMessage[] {
    const budget = inputBudget(this.window) * this.perToken;
    const fixed = sizeOf({ role: 'system', content: this.system }) + sizeOf(this.wire) + sizeOf(turn);
    if (fixed > budget) throw coded(`This request does not fit the local model's ${n(this.window)}-token window with the voice's instructions and tools. Start the server with a longer window in Local models.`, 'UNAVAILABLE');
    const size = () => this.history.reduce((s, t) => s + sizeOf(t), 0);
    if (fixed + size() > budget) {
      let dropped = 0;
      while (this.history.length && fixed + size() > budget * LOW_MARK) { this.history.shift(); dropped++; }
      if (dropped) note(`The local model's ${n(this.window)}-token window was full, so the ${dropped} oldest turn${dropped === 1 ? ' was' : 's were'} left out of what it is sent.`, 'done');
    }
    return [{ role: 'system', content: this.system }, ...this.history.flat(), ...turn];
  }

  /**
   * Another list from the next request on (brain/tool-structure.ts, candidates A and B, off by default): names it was started
   * with only. A call to any of those still runs even while it is not shown (this.names is the start's list), since the list
   * is about the request's size, not what the brain may do: the call's tool() checks every call.
   */
  retool(tools: readonly BrainTool[]): void {
    for (const t of tools) if (!this.names.has(t.name)) throw coded(`The local voice brain was not started with the tool ${JSON.stringify(t.name.slice(0, 64))}.`, 'FORBIDDEN');
    this.wire = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  /** The turns the history holds now (tests and the check script read it). */
  get kept(): number { return this.history.length; }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.current?.abort();
  }
}

/**
 * The local runtime as a call's brain (brain/registry.ts). locate() never waits: it answers from the last reading of the
 * chosen server (read again in the background once KEEP_MS old) and says it is still checking until the first one ends.
 * locateAsync() reads it afresh, for the check and a call's start.
 */
export function localBrainRuntime(opts: LocalBrainOptions = {}): BrainRuntime {
  const readings = new Map<string, { at: number; result?: BrainLocated; pending?: Promise<BrainLocated> }>();
  const keyOf = (e: LocalEndpointConfig, model: string) => `${e.id}|${e.baseUrl}|${e.windowTokens ?? ''}|${e.contextTokens ?? ''}|${model}`;
  const read = (e: LocalEndpointConfig, model: string): Promise<BrainLocated> => {
    const key = keyOf(e, model), entry = readings.get(key) ?? { at: 0 };
    readings.set(key, entry);
    entry.pending ??= probeLocalServer(e, opts.probeMs ?? PROBE_MS).then((p) => judge(p, model)).catch((error: unknown) => ({ missing: [`The local model server could not be checked (${(error as Error).message}).`] }))
      .then((result) => { entry.result = result; entry.at = Date.now(); entry.pending = undefined; return result; });
    if (readings.size > 24) for (const k of [...readings.keys()].slice(0, readings.size - 24)) readings.delete(k);
    return entry.pending;
  };
  return {
    id: 'local',
    locate(_env, _find, c) {
      const got = chosenEndpoint(c);
      if ('missing' in got) return got;
      const model = c?.settings?.model?.trim() ?? '', entry = readings.get(keyOf(got.endpoint, model));
      if (!entry?.at || Date.now() - entry.at > KEEP_MS) void read(got.endpoint, model);
      return entry?.result ?? { missing: [STILL] };
    },
    async locateAsync(_env, c) {
      const got = chosenEndpoint(c);
      if ('missing' in got) return got;
      return read(got.endpoint, c?.settings?.model?.trim() ?? '');
    },
    create: (c) => new LocalBrain(c ?? {}, opts),
  };
}

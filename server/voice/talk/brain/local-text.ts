/**
 * What a local model writes, made safe to speak (2026-11-23; the local brain, brain/local.ts). A model on the owner's own
 * card is not as disciplined as Codex or Claude Code, and everything that reaches the mouth is said aloud, so before a piece
 * of a reply goes out it is judged here:
 *
 * - **Thinking is never spoken.** A reasoning field (llama.cpp's reasoning_content) never reaches this filter. Thinking in
 *   the text, between <think> and </think> (or <thinking>, <reasoning>), is taken out while it streams and held while it is
 *   open. A closing tag with no opening one means what came before it was thinking: dropped when nothing of it was
 *   released yet; when some was (a model whose template opens the tag itself, with the server's reasoning extraction off),
 *   the filter says so (`leaked`) and the brain holds each later reply until its end, so it happens at most once a call.
 * - **A tool call written as text is never spoken and never run.** A reply that begins like one (a JSON object, a list, a
 *   tag, a code fence, `tool_name(`) is held to its end, and so is everything from a call marker on (<tool_call>,
 *   [TOOL_CALLS], <|python_tag|>, <function=…>). At the end parseTextToolCall() decides: a call is reported to the brain,
 *   which says so in the call's activity; anything else is released then, late but whole.
 * - Plain words stream at once, apart from a `[delivery: …]` line the mouth takes off, waited for until it closes, and a
 *   `<` or `[` that might begin a marker, waited for until it cannot.
 *
 * Nothing here runs anything or reaches the network.
 */

/** Tags whose content is the model's thinking. */
const THINK_OPEN = ['<think>', '<thinking>', '<reasoning>'] as const;
const THINK_CLOSE = ['</think>', '</thinking>', '</reasoning>'] as const;
const THINK_TAGS: readonly string[] = [...THINK_OPEN, ...THINK_CLOSE];
/** What models write when they put a tool call in their text instead of calling the tool (lower case). */
const CALL_MARKERS: readonly string[] = ['<tool_call>', '<tool_calls>', '<function_call>', '<function=', '<|python_tag|>', '[tool_calls]', '<|tool_call', '<tools>'];
const DELIVERY = '[delivery:';

/** A tool call a model wrote in its text: its name as written, and its arguments when they could be read. */
export interface TextToolCall { name: string; args?: unknown }

/** What the filter found once the step's text ended. */
export interface FilterEnd {
  /** The text released to the mouth (everything visible, unless a text tool call was held back). */
  spoken: string;
  /** A tool call written as text: held back, not spoken. */
  textCall?: TextToolCall;
  /** A closing thinking tag came after some of the thinking had been released. */
  leaked: boolean;
  /** A closing thinking tag with no opening one was seen: hold whole replies from now on. */
  orphan: boolean;
}

const startsWithAny = (s: string, list: readonly string[]) => list.find((t) => s.startsWith(t));
/** The text could still grow into one of these. */
const prefixOfAny = (s: string, list: readonly string[]) => s.length > 0 && list.some((t) => t.length > s.length && t.startsWith(s));

/** The reply after its delivery line; undefined while a delivery line is still open (or might be one). */
export function afterDelivery(text: string): string | undefined {
  const lead = text.trimStart(), low = lead.toLowerCase();
  if (prefixOfAny(low, [DELIVERY])) return undefined;
  if (!low.startsWith(DELIVERY)) return text;
  const close = lead.indexOf(']');
  return close < 0 ? undefined : lead.slice(close + 1);
}

/** A first word that may still grow into `tool_name(` or `functions.tool_name(`: waited for. */
function mayBecomeCall(body: string, tools: ReadonlySet<string>): boolean {
  const t = body.trimStart();
  if (!/^[A-Za-z_][\w.-]*\s*$/.test(t)) return false;
  const word = t.trim().replace(/^functions\./, '');
  return 'functions.'.startsWith(t.trim()) || [...tools].some((n) => n.startsWith(word) || word === n);
}

/** A reply that begins the way a tool call written as text begins. */
export function looksLikeCall(body: string, tools: ReadonlySet<string>): boolean {
  const t = body.trimStart();
  if (/^(?:[{[<]|```|`\s*[{[])/.test(t)) return true;
  const named = /^(?:functions\.)?([A-Za-z_][\w-]*)\s*\(/.exec(t);
  return !!named && tools.has(named[1]!);
}

function json(s: string): unknown {
  try { return JSON.parse(s); } catch { return undefined; }
}

/** A call object in any of the shapes models write: {name, arguments|parameters|args|input}, {function: {…}}, {tool, …}. */
function callOf(v: unknown, tools: ReadonlySet<string>): TextToolCall | undefined {
  const o = Array.isArray(v) ? v[0] : v;
  if (!o || typeof o !== 'object') return undefined;
  const r = o as Record<string, any>, fn = r.function && typeof r.function === 'object' ? r.function : undefined;
  const name = [r.name, fn?.name, r.tool, r.tool_name, r.function_name].find((x) => typeof x === 'string' && x.trim());
  if (typeof name !== 'string') return undefined;
  const raw = r.arguments ?? r.parameters ?? r.args ?? r.input ?? fn?.arguments ?? fn?.parameters;
  // a bare {"name": "..."} is a call only when it names a tool: a reply about a person's name is not
  if (raw === undefined && !tools.has(name)) return undefined;
  const args = typeof raw === 'string' ? json(raw) ?? raw : raw;
  return { name: name.trim().slice(0, 80), ...(args !== undefined ? { args } : {}) };
}

/**
 * Whether held text is a tool call written as text, in the shapes local models are known to write: Hermes' and Qwen's
 * <tool_call>{json}</tool_call>, Mistral's [TOOL_CALLS] [json] or name[ARGS]{json}, Llama's <|python_tag|>{json}, the
 * <function=name>{json}</function> form, a bare or fenced JSON call object, and `tool_name({...})` for a tool it was given.
 */
export function parseTextToolCall(text: string, tools: ReadonlySet<string>): TextToolCall | undefined {
  let s = (afterDelivery(text) ?? text).trim();
  if (!s) return undefined;
  const fn = /<function=([A-Za-z_][\w.-]*)>\s*([\s\S]*?)\s*(?:<\/function>|$)/i.exec(s);
  if (fn) return { name: fn[1]!.slice(0, 80), ...(json(fn[2]!) !== undefined ? { args: json(fn[2]!) } : {}) };
  const tagged = /<(?:tool_call|tool_calls|function_call)>\s*([\s\S]*?)\s*(?:<\/(?:tool_call|tool_calls|function_call)>|$)/i.exec(s);
  if (tagged) s = tagged[1]!.trim();
  s = s.replace(/^<\|python_tag\|>\s*/i, '').replace(/^<\|tool_call[^>]*>\s*/i, '').trim();
  const mistral = /^\[TOOL_CALLS\]\s*([\s\S]*)$/i.exec(s);
  if (mistral) {
    s = mistral[1]!.trim();
    const args = /^([A-Za-z_][\w-]*)\s*\[ARGS\]\s*([\s\S]*)$/.exec(s);
    if (args) return { name: args[1]!.slice(0, 80), ...(json(args[2]!) !== undefined ? { args: json(args[2]!) } : {}) };
  }
  s = s.replace(/^```[\w-]*\s*/, '').replace(/\s*```\s*$/, '').trim();
  const asJson = callOf(json(s), tools);
  if (asJson) return asJson;
  const named = /^(?:functions\.)?([A-Za-z_][\w-]*)\s*\(([\s\S]*)\)\s*;?$/.exec(s);
  if (named && tools.has(named[1]!)) { const a = named[2]!.trim(); return { name: named[1]!, ...(a ? { args: json(a) ?? a } : {}) }; }
  return undefined;
}

/* A reply that claims an action it did not take is judged for every talk brain alike, in ../claim-check.ts (since list 2,
 * 2026-11-23); it was here until then. */

/**
 * The filter for one step of a turn (one streamed reply). push() each content delta as it arrives; end() once the step's
 * stream ended. `out` gets what may be spoken, in order, as soon as it is safe; `holdAll` holds the whole step to its end
 * (after a thinking leak earlier in the call).
 */
export class ReplyFilter {
  private raw = '';
  private pos = 0;
  private thinking = false;
  /** The visible text: the raw text with thinking taken out. */
  private vis = '';
  /** How much of `vis` went out. */
  private sent = 0;
  private mode: 'lead' | 'speak' | 'hold' = 'lead';
  private leaked = false;
  private orphan = false;

  constructor(private readonly out: (text: string) => void, private readonly tools: ReadonlySet<string>, private readonly holdAll = false) {}

  push(delta: string): void {
    if (!delta) return;
    this.raw += delta;
    this.scan();
    this.release();
  }

  /** Thinking out, the rest into `vis`; stops at a `<` that may still grow into a thinking tag. */
  private scan(): void {
    for (;;) {
      if (this.thinking) {
        const low = this.raw.toLowerCase();
        let at = -1, len = 0;
        for (const tag of THINK_CLOSE) { const i = low.indexOf(tag, this.pos); if (i >= 0 && (at < 0 || i < at)) { at = i; len = tag.length; } }
        if (at < 0) return;
        this.pos = at + len; this.thinking = false;
        continue;
      }
      const lt = this.raw.indexOf('<', this.pos);
      if (lt < 0) { this.vis += this.raw.slice(this.pos); this.pos = this.raw.length; return; }
      this.vis += this.raw.slice(this.pos, lt); this.pos = lt;
      const rest = this.raw.slice(lt, lt + 16).toLowerCase();
      const open = startsWithAny(rest, THINK_OPEN);
      if (open) { this.thinking = true; this.pos += open.length; continue; }
      const close = startsWithAny(rest, THINK_CLOSE);
      if (close) { this.orphaned(); this.pos += close.length; continue; }
      if (prefixOfAny(rest, THINK_TAGS)) return;
      this.vis += '<'; this.pos += 1;
    }
  }

  /** A closing thinking tag with no opening one: what came before it was thinking. */
  private orphaned(): void {
    this.orphan = true;
    if (this.sent > 0) this.leaked = true;
    this.vis = ''; this.sent = 0;
    // what was held or said was thinking: the reply proper begins after the tag
    this.mode = 'lead';
  }

  private release(): void {
    if (this.mode === 'hold') return;
    if (this.mode === 'lead') {
      const body = afterDelivery(this.vis);
      if (body === undefined || !body.trim()) return;
      if (this.holdAll || looksLikeCall(body, this.tools)) { this.mode = 'hold'; return; }
      if (mayBecomeCall(body, this.tools)) return;
      this.mode = 'speak';
    }
    // a '<' or '[' that may begin a call marker is waited for; one that does begins the held part
    let end = this.vis.length;
    for (let i = this.sent; i < this.vis.length; i++) {
      const c = this.vis[i];
      if (c !== '<' && c !== '[') continue;
      const rest = this.vis.slice(i, i + 16).toLowerCase();
      if (startsWithAny(rest, CALL_MARKERS)) { this.emit(i); this.mode = 'hold'; return; }
      if (prefixOfAny(rest, CALL_MARKERS)) { end = i; break; }
    }
    this.emit(end);
  }

  private emit(end: number): void {
    if (end <= this.sent) return;
    const piece = this.vis.slice(this.sent, end);
    this.sent = end;
    this.out(piece);
  }

  end(): FilterEnd {
    // a partial tag left at the end is plain text; an unclosed thinking block is all thinking
    if (!this.thinking && this.pos < this.raw.length) { this.vis += this.raw.slice(this.pos); this.pos = this.raw.length; }
    const held = this.vis.slice(this.sent);
    if (this.mode !== 'speak' && held.trim()) {
      const call = parseTextToolCall(held, this.tools);
      if (call) return { spoken: this.vis.slice(0, this.sent), textCall: call, leaked: this.leaked, orphan: this.orphan };
    } else if (held.trim()) {
      // a marker that turned up mid-reply
      const call = parseTextToolCall(held, this.tools);
      if (call && startsWithAny(held.trimStart().toLowerCase(), CALL_MARKERS)) return { spoken: this.vis.slice(0, this.sent), textCall: call, leaked: this.leaked, orphan: this.orphan };
    }
    this.emit(this.vis.length);
    return { spoken: this.vis, leaked: this.leaked, orphan: this.orphan };
  }
}

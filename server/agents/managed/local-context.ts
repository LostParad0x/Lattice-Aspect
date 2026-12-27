import type { ChatImageRef, ChatMessage, ChatPart, ChatToolCall } from './local-client.js';

/**
 * What one request of a Local · Strata turn carries, fitted to the model's window (upgrade plan 4.5, 2026-11-11;
 * docs/LOCAL-MODELS.md §11). Agentic OS keeps the whole conversation (data/local-conversations/<id>.json) and replays it
 * in the same order every request, which the server's prefix cache turns into a hit. A small window is the normal case for
 * a local model, so when the conversation outgrows it, a stated rule decides what the model receives. Nothing stored is
 * removed while the saved conversation is within its bound (STORE_BOUND, below), and everything left out or cut can be
 * read again by its id (recall_result):
 *  1. Tool results of earlier turns, oldest first, become a one-line note with the result's id; long string arguments of
 *     earlier tool calls (a write's whole content) become a note of their length, the arguments still valid JSON.
 *  2. Then the oldest whole turns are left out, and one note at the end of the instructions lists how each began and
 *     ended (assembled without a model, as a handoff's draft is) and the ids of their results.
 *  3. Then the current turn's earlier results and calls, oldest first; the newest results (those of the model's latest
 *     step, which it has not read yet) stay whole.
 *  4. Then the newest results are cut to what fits, largest first, each note saying where it was cut.
 * Steps 1 to 3 are kept from request to request (two marks in the conversation that only move forward), and when they are
 * taken they go down to 70 % of the budget: the requests that follow add to an unchanged beginning, which the prefix cache
 * reuses, instead of the whole conversation being read again each time. Step 4 shapes only the request being sent.
 * What still does not fit (the instructions, the tools and the newest message alone) is refused before anything is sent.
 *
 * Never left out (review of 4.5, 2026-11-11): the instructions, the current turn's first message (a team delivery with its
 * protocol, the owner's latest message) and the newest context packet. The service sends a packet (the vault's context
 * pack, or the owner's selection with his userInstructions) in front of the first message after it changes, and only then;
 * when step 2 leaves out the turn that carried it, it is carried whole, as it came, in front of the first message kept, and
 * counted in the size. A stored tool call whose arguments are not a JSON object (a small model's slip, or a reply cut in the
 * middle of the call; Agentic OS ran neither) goes in each request with its words under "unparsed_arguments", so a strict
 * server accepts the history; the call's result says it was not run and why.
 *
 * The window is the owner's figure for the endpoint (local.endpoints' windowTokens) when he set one, else the server's own
 * figure, else the one local.endpoints' contextTokens sets the launcher up for, else a figure a refusal named; tokens are
 * counted from characters at the ratio the server's own usage reports measured for this conversation (3 characters a token
 * until it has reported one), which a refusal that names the window already used corrects. Every figure the conversation
 * is told says whose it is.
 *
 * Pictures (2026-11-23, local-pictures.ts): a user message the model was sent pictures with keeps them as references
 * (`images`), and a request carries them as image parts after its words, counted at the cost FitInput.pictures gives each
 * (Lattice Aspect's allowance, or what the server's report taught). The current turn's first message keeps its pictures
 * always: when they do not fit beside the instructions and the tools, nothing is sent. An earlier message's pictures are
 * shortened by step 1 in their place among the results, oldest first: the message keeps its words and a note naming the
 * pictures left out, and, the marks only moving forward, they stay out of every later request (the beginning the prefix
 * cache holds stays the same). A turn step 2 leaves out takes its pictures with it, and its line in the note says how many
 * it had. A request for a model that takes no pictures (FitInput.pictures absent) carries each message's words only.
 */

/** reported: the window the server reports, kept when the owner's own figure is used in its place. */
export interface ContextWindow { tokens: number; source: 'server' | 'configured' | 'owner' | 'refused' | 'shrunk'; reported?: number }
/** shortened: stored messages before this index are shown shortened (step 1, and step 3 within a turn); dropped: the turns
 * before this index (a user message's) are left out (step 2). Both only move forward. */
export interface ContextMarks { shortened: number; dropped: number }
/** Kept in the saved conversation (optional; an older build ignores it and keeps it when it saves). basis: the window the
 * server reported (or local.endpoints set) when a refusal taught this one, which holds only while that is unchanged.
 * measure.source: what the ratio rests on: the server's usage report (absent on a conversation saved before it was
 * recorded), the count a refusal gave, or Agentic OS's own correction by a quarter when a refusal gave none. */
export interface ContextRecord extends ContextMarks {
  version: 1; recall?: true;
  window?: { tokens: number; source: 'refused' | 'shrunk'; at: string; basis: number | null };
  measure?: { chars: number; tokens: number; at: string; source?: 'usage' | 'refusal' | 'lowered' };
  /** The MCP servers the last turn offered through Agentic OS's catalog of MCP tools, by name (2026-11-12, local-mcp.ts):
   * the conversation is told which, and why, when this changes, not on every turn. */
  mcpCatalog?: string[];
  /** The catalog servers whose own notes about their tools this conversation was given with an mcp_list_tools answer, by
   * server and their text's digest (2026-11-13, local-mcp.ts): not given again, until they change or the conversation
   * is shortened (the answer that carried them may be shortened or left out with it). */
  mcpNotes?: string[];
  /** The model this conversation was told cannot see pictures (2026-11-23, local-pictures.ts): told once, and again only
   * for another model. */
  noPictures?: string;
  /** The scale on Lattice Aspect's picture allowance the server's own counts taught this conversation (2026-11-23,
   * local-pictures.ts learnPictureScale): from a usage report, a refusal's count, or raised by a third after a refusal
   * that gave none. */
  pictureScale?: { scale: number; at: string; source: 'usage' | 'refusal' | 'raised' };
}

export const DEFAULT_CHARS_PER_TOKEN = 3;
/** Where steps 1 to 3 go down to, as a share of the budget, so the beginning of the requests that follow stays the same. */
export const LOW_MARK = 0.7;
/** A string argument of an earlier tool call longer than this becomes a note of its length (step 1). */
const ARG_KEEP = 400;
/** The least of a newest result step 4 keeps; below it the conversation does not fit. */
const MIN_CUT = 400;
export const RECALL_TOOL = 'recall_result';
export const NOT_RUN = 'Not run: the turn ended before Lattice Aspect ran this call.';

/** The size estimates count each message as the request carries it. */
export const sizeOf = (value: unknown) => JSON.stringify(value).length;
const n = (x: number) => x.toLocaleString('en-US');

/** Characters a token, as the server's own usage report measured it for this conversation (bounded), or 3 until then. */
export function charsPerToken(measure?: { chars: number; tokens: number }): number {
  if (!measure || !(measure.tokens > 0) || !(measure.chars > 0)) return DEFAULT_CHARS_PER_TOKEN;
  return Math.min(8, Math.max(1.5, measure.chars / measure.tokens));
}
/** Kept free for the reply, Agentic OS's own reserve (the model's window has no such part): a fifth of the window, at least
 * 1,024 tokens and at most 32,768, never more than half. */
export function replyRoom(window: number): number { return Math.min(Math.floor(window / 2), Math.max(1024, Math.min(32_768, Math.round(window * 0.2)))); }
/** "1,229 tokens for the reply (its own reserve: a fifth of the window, at least 1,024)": the reserve said as Agentic OS's. */
export const reserveText = (window: number) => `${n(replyRoom(window))} tokens for the reply (its own reserve: a fifth of the window, at least 1,024 and at most 32,768 tokens)`;
export const inputBudget = (window: number) => window - replyRoom(window);
/** What recall_result returns at most in one call: a quarter of the input budget (at least 2,000 characters), within the
 * bound every tool result has; that bound alone when the window is not known. */
export const recallCap = (window: ContextWindow | undefined, perToken: number, bound: number) => (window ? Math.max(2000, Math.min(bound, Math.floor(inputBudget(window.tokens) * perToken * 0.25))) : bound);

/** "262,144 tokens, as Strata at 127.0.0.1:8081 reports it": the window and whose figure it is. */
export function windowText(w: ContextWindow, who: string): string {
  return w.source === 'server' ? `${n(w.tokens)} tokens, as ${who} reports it`
    : w.source === 'owner' ? `${n(w.tokens)} tokens, the owner's figure for this endpoint (local.endpoints' windowTokens), used in place of ${w.reported ? `the ${n(w.reported)} ${who} reports` : `${who}'s, which reports none`}`
    : w.source === 'configured' ? `${n(w.tokens)} tokens, as local.endpoints sets this endpoint up (${who} reports none)`
    : w.source === 'refused' ? `${n(w.tokens)} tokens, as ${who} said when it refused a longer request`
    : `about ${n(w.tokens)} tokens: Lattice Aspect's own estimate after ${who} refused a longer request without naming its window`;
}

/** The stored conversation's tool results by position, numbered as recall_result names them: "r1" is its first. Messages
 * are only ever added to a saved conversation, so a number never moves. */
export function resultIds(messages: readonly ChatMessage[]): Map<number, string> {
  const out = new Map<number, string>(); let k = 0;
  messages.forEach((m, i) => { if (m.role === 'tool') out.set(i, `r${++k}`); });
  return out;
}

/** The tool a result answers: its call, by id, in the same turn before it. */
export function toolOf(messages: readonly ChatMessage[], index: number): string {
  const id = (messages[index] as { tool_call_id?: string }).tool_call_id;
  for (let i = index - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && m.tool_calls) { const c = m.tool_calls.find(x => x.id === id); if (c) return c.function.name.slice(0, 80); }
    if (m.role === 'user') break;
  }
  return 'tool';
}

/** In memory, for the request: every assistant tool call has a result after it (placed after its own results), as strict
 * servers require. A turn stopped between a call and its result, by an older build too, leaves one without. */
export function repairPairs(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!; out.push(m);
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    let j = i + 1; const answered = new Set<string>();
    while (j < messages.length && messages[j]!.role === 'tool') { answered.add((messages[j] as { tool_call_id: string }).tool_call_id); out.push(messages[j]!); j++; }
    for (const c of m.tool_calls) if (!answered.has(c.id)) out.push({ role: 'tool', tool_call_id: c.id, content: NOT_RUN });
    i = j - 1;
  }
  return out;
}
/** In the stored conversation, when a turn ends: the newest assistant message's calls that have no result get one saying
 * they were not run, so the conversation is whole for the next turn. Returns how many were added. */
export function repairTail(messages: ChatMessage[]): number {
  let i = messages.length - 1;
  while (i >= 0 && messages[i]!.role === 'tool') i--;
  const m = messages[i];
  if (!m || m.role !== 'assistant' || !m.tool_calls?.length) return 0;
  const answered = new Set(messages.slice(i + 1).map(x => (x as { tool_call_id: string }).tool_call_id));
  let added = 0;
  for (const c of m.tool_calls) if (!answered.has(c.id)) { messages.push({ role: 'tool', tool_call_id: c.id, content: NOT_RUN }); added++; }
  return added;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
/** The context packet a user message carries in front of its words (context.ts: one line of JSON, then a blank line, as
 * local.ts joins them), or undefined. */
export function packetOf(content: string): string | undefined {
  if (!content.startsWith('{"format":"agentic-context/')) return undefined;
  const at = content.indexOf('\n\n');
  return at >= 0 ? content.slice(0, at) : content;
}
/** A line the app itself framed, under its name or the one it had until 2026-11-21 (shared/brand.ts): saved conversations hold both. */
const OWN_NOTE = /^\[(?:Lattice Aspect|Agentic OS)/;
/** How a turn's request began, in a line: a message Agentic OS framed (a team delivery, the vault's line) ends with its
 * request, so its end; anything else its beginning. A context packet in front of the first message is passed over. */
function askedLine(content: string): string {
  const packet = packetOf(content), t = packet === undefined ? content : content.slice(packet.length + 2);
  const line = oneLine(t);
  return OWN_NOTE.test(line) ? `…${line.slice(-160)}` : clip(line, 160);
}

const leftOutNote = (rid: string | undefined, tool: string, chars: number) => `[Lattice Aspect left out this earlier ${tool} result (${n(chars)} characters) to fit the model's window.${rid ? ` recall_result with id "${rid}" reads it again.` : ''}]`;
const argNote = (chars: number) => `[Lattice Aspect left out ${n(chars)} characters of this earlier argument to fit the model's window]`;
const cutNote = (rid: string | undefined, at: number, of: number) => `\n[Lattice Aspect cut this result at ${n(at)} of ${n(of)} characters to fit the model's window.${rid ? ` recall_result with id "${rid}" and offset ${at} reads the rest.` : ''}]`;

/** The key a call's unreadable arguments go under in a request. */
export const UNPARSED = 'unparsed_arguments';
/** Calls as a request carries them: arguments that are not a JSON object (Agentic OS ran no such call) as one, the words
 * the model sent under "unparsed_arguments", and empty ones as {} (a strict server parses each call's arguments). */
export function sendableCalls(calls: ChatToolCall[]): ChatToolCall[] {
  return calls.map(c => {
    const raw = c.function.arguments ?? '';
    if (!raw.trim()) return { ...c, function: { ...c.function, arguments: '{}' } };
    let args: unknown; try { args = JSON.parse(raw); } catch { args = undefined; }
    return args && typeof args === 'object' && !Array.isArray(args) ? c : { ...c, function: { ...c.function, arguments: JSON.stringify({ [UNPARSED]: raw }) } };
  });
}

/** Earlier tool calls with their long string arguments as a note of their length; arguments that are not a JSON object
 * stay as they are (sendableCalls has made every call's one before this). */
function shortenCalls(calls: ChatToolCall[]): ChatToolCall[] {
  return calls.map(c => {
    let args: unknown; try { args = JSON.parse(c.function.arguments || '{}'); } catch { return c; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return c;
    let changed = false;
    const next = Object.fromEntries(Object.entries(args as Record<string, unknown>).map(([k, v]) => { if (typeof v === 'string' && v.length > ARG_KEEP) { changed = true; return [k, argNote(v.length)]; } return [k, v]; }));
    return changed ? { ...c, function: { ...c.function, arguments: JSON.stringify(next) } } : c;
  });
}

export interface FitInput {
  /** The stored conversation, its instructions first. */
  messages: readonly ChatMessage[];
  marks: ContextMarks;
  window?: ContextWindow;
  perToken: number;
  /** The characters of the tools' definitions the request carries. */
  toolsChars: number;
  /** "Strata at 127.0.0.1:8081": whose window, in the notes. */
  who: string;
  /** Present when the request may carry pictures (the model takes them): each picture's tokens. Absent, a message's
   * pictures are not carried and its words go alone, as before pictures were sent. */
  pictures?: { cost: (ref: ChatImageRef) => number };
}
export interface FitResult {
  /** Ready to send: only the fields a chat request takes. */
  messages: ChatMessage[];
  marks: ContextMarks;
  /** The marks moved: the saved conversation keeps the new ones. */
  moved: boolean;
  chars: number; tokens: number;
  /** The input budget in tokens (the window less the reply's room); absent when the window is not known. */
  budget?: number;
  fits: boolean;
  /** Tokens over the budget, when it does not fit. */
  overBy?: number;
  /** Newest results cut in this request (step 4). */
  cut: Array<{ rid?: string; at: number; of: number }>;
  /** What the model does not receive whole: earlier results shown as a note, and turns left out. */
  leftOut: { results: number; turns: number };
  /** The newest context packet, when the conversation holds one: its size, and whether it is carried because the turn
   * that brought it is left out. It is in every request either way. */
  packet?: { chars: number; carried: boolean };
  /** The pictures this request carries (as `lattice-picture:<message>:<picture>` parts, which the caller replaces with the
   * picture's data), the characters they were counted at (inside `chars`), and the stored pictures it leaves out. */
  pictures: { sent: number; chars: number; leftOut: number };
}

/** The placeholder a fitted request carries for a stored picture: its message's place and its own. */
export const PICTURE_PART = 'lattice-picture:';
/** A message's words, whatever form its content takes. */
export const textOf = (content: string | ChatPart[]): string => (typeof content === 'string' ? content : content.flatMap(p => (p.type === 'text' ? [p.text] : [])).join('\n'));
/** The same for the pictures an app tool returned (2026-11-23, tool-pictures.ts): the tool can be called again. */
const toolPicturesNote = (refs: readonly ChatImageRef[], tool: string) => `[Lattice Aspect left out the ${refs.length === 1 ? 'picture' : `${refs.length} pictures`} ${tool} returned (${refs.map(r => r.name).join(', ').slice(0, 300)}) to fit the model's window. Calling ${tool} again shows ${refs.length === 1 ? 'it' : 'them'} if ${refs.length === 1 ? 'it fits' : 'they fit'}.]`;
const picturesNote = (refs: readonly ChatImageRef[]) => `[Lattice Aspect left out the ${refs.length === 1 ? 'picture' : `${refs.length} pictures`} attached to this message (${refs.map(r => r.name).join(', ').slice(0, 300)}) to fit the model's window. The user can attach ${refs.length === 1 ? 'it' : 'them'} again for you to see.]`;

/** The request for this step: the stored conversation fitted to the window by the rule above. Pure: the caller saves the
 * marks when they moved. */
export function fitConversation(input: FitInput): FitResult {
  const msgs = input.messages, rids = resultIds(msgs), total = msgs.length;
  const sys = msgs[0]?.role === 'system' ? 1 : 0;
  // a message holding the pictures a tool returned (2026-11-23) belongs to the turn its tool ran in: never a turn of its own
  const users = msgs.flatMap((m, i) => (m.role === 'user' && !m.tool ? [i] : []));
  const firstTurn = users[0] ?? total, current = users.at(-1) ?? total;
  // the newest results: the tool messages after the latest assistant message of the current turn
  // (with the message of pictures those results returned after them, 2026-11-23, which is kept whole with them)
  const fromTool = (m: ChatMessage) => m.role === 'user' && !!m.tool;
  let group = total; while (group > current && (msgs[group - 1]!.role === 'tool' || fromTool(msgs[group - 1]!))) group--;
  const newest = group < total && group > current ? Array.from({ length: total - group }, (_, k) => group + k).filter(i => msgs[i]!.role === 'tool') : [];
  // the stored marks, kept inside the conversation and on a turn's start
  const snap = (d: number) => { if (d <= firstTurn) return 0; let best = 0; for (const u of users) if (u <= d) best = u; return best; };
  const start = { shortened: Math.min(Math.max(0, input.marks.shortened | 0), total), dropped: snap(Math.min(input.marks.dropped | 0, current)) };
  const marks: ContextMarks = { ...start };

  // each stored message as the request carries it, whole and shortened, and the placeholders an unanswered call adds
  const whole: Array<ChatMessage | undefined> = [], short: Array<ChatMessage | undefined> = [], sizeWhole: number[] = [], sizeShort: number[] = [], extra: number[] = [];
  // pic: the characters a message's pictures are counted at, when the request carries them
  const pic: number[] = [];
  for (let i = 0; i < total; i++) {
    const m = msgs[i]!;
    if (i < sys) { whole.push(undefined); short.push(undefined); sizeWhole.push(0); sizeShort.push(0); extra.push(0); continue; }
    let w: ChatMessage, s: ChatMessage;
    if (m.role === 'tool') {
      w = { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
      // a result removed to keep the saved conversation within its bound already says so, in fewer words than a note
      const note = leftOutNote(rids.get(i), toolOf(msgs, i), m.content.length);
      s = !removedAlready(m.content) && note.length < m.content.length ? { role: 'tool', tool_call_id: m.tool_call_id, content: note } : w;
    } else if (m.role === 'assistant') {
      const calls = m.tool_calls?.length ? sendableCalls(m.tool_calls) : undefined;
      w = { role: 'assistant', content: m.content ?? null, ...(calls ? { tool_calls: calls } : {}) };
      s = calls ? { ...w, tool_calls: shortenCalls(calls) } : w;
    } else if (m.role === 'user' && input.pictures && m.images?.length) {
      // its pictures after its words; shortened (never the current turn's first message) to its words and a note
      const text = textOf(m.content), refs = m.images;
      w = { role: 'user', content: [{ type: 'text', text }, ...refs.map((_, j) => ({ type: 'image_url' as const, image_url: { url: `${PICTURE_PART}${i}:${j}` } }))] };
      s = i === current ? w : { role: 'user', content: `${text}\n\n${m.tool ? toolPicturesNote(refs, m.tool) : picturesNote(refs)}` };
      pic[i] = Math.ceil(refs.reduce((a, r) => a + input.pictures!.cost(r), 0) * input.perToken);
    } else if (m.role === 'user') { w = { role: 'user', content: textOf(m.content) }; s = w; }
    else { w = { role: m.role, content: m.content }; s = w; }
    whole.push(w); short.push(s); sizeWhole.push(sizeOf(w) + (pic[i] ?? 0)); sizeShort.push(sizeOf(s) + (s === w ? pic[i] ?? 0 : 0));
    let missing = 0;
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const answered = new Set<string>(); for (let j = i + 1; j < total && msgs[j]!.role === 'tool'; j++) answered.add((msgs[j] as { tool_call_id: string }).tool_call_id);
      for (const c of m.tool_calls) if (!answered.has(c.id)) missing += sizeOf({ role: 'tool', tool_call_id: c.id, content: NOT_RUN });
    }
    extra.push(missing);
  }
  const from = (k: ContextMarks) => Math.max(sys, k.dropped > firstTurn ? k.dropped : sys);
  // the newest context packet (the vault's context pack, or the owner's selection with his instructions): the service sends
  // it only in front of the first message after it changes, so once the turn that brought it is left out it is carried
  // whole, as it came, in front of the first message kept (the user's role, where it always is, and counted in the size)
  const packetAt = [...users].reverse().find(u => packetOf((msgs[u] as { content: string }).content) !== undefined);
  const packet = packetAt === undefined ? undefined : packetOf((msgs[packetAt] as { content: string }).content)!;
  const carries = (k: ContextMarks) => packet !== undefined && packetAt! < from(k);
  // the first message kept as the request carries it (shortened or whole: its pictures or their note), the packet in front
  const head = (k: ContextMarks): ChatMessage | undefined => {
    if (!carries(k)) return undefined;
    const first = from(k), base = (first < k.shortened ? short[first] : whole[first]) as { content: string | ChatPart[] };
    return { role: 'user', content: typeof base.content === 'string' ? `${packet}\n\n${base.content}` : base.content.map((p, j) => (j === 0 && p.type === 'text' ? { type: 'text' as const, text: `${packet}\n\n${p.text}` } : p)) };
  };
  const headPictures = (k: ContextMarks) => { const first = from(k); return first < k.shortened && short[first] !== whole[first] ? 0 : pic[first] ?? 0; };
  const note = (k: ContextMarks) => (k.dropped > firstTurn ? droppedNote(msgs, firstTurn, k.dropped, rids, input.window, input.who, carries(k)) : '');
  const system = (k: ContextMarks): ChatMessage | undefined => { if (!sys) return undefined; const base = (msgs[0] as { content: string }).content, add = note(k); return { role: 'system', content: add ? `${base}\n\n${add}` : base }; };
  const size = (k: ContextMarks) => {
    const h = head(k), first = from(k);
    let c = input.toolsChars + (sys ? sizeOf(system(k)) : 0);
    for (let i = first; i < total; i++) c += (i === first && h ? sizeOf(h) + headPictures(k) : i < k.shortened ? sizeShort[i]! : sizeWhole[i]!) + extra[i]!;
    return c;
  };
  const cuts = new Map<number, number>();
  // the newest results' pictures left out as their note, for this request only (step 5 below)
  const noted = new Set<number>();
  const build = (k: ContextMarks): ChatMessage[] => {
    const out: ChatMessage[] = [];
    const s = system(k); if (s) out.push(s);
    const h = head(k), first = from(k);
    for (let i = first; i < total; i++) {
      let m = (i === first && h ? h : i < k.shortened || noted.has(i) ? short[i] : whole[i])!;
      const keep = cuts.get(i);
      if (keep !== undefined && m.role === 'tool') m = { ...m, content: `${m.content.slice(0, keep)}${cutNote(rids.get(i), keep, m.content.length)}` };
      out.push(m);
    }
    return repairPairs(out);
  };
  const counted = (k: ContextMarks) => {
    let results = 0; for (let i = from(k); i < Math.min(k.shortened, total); i++) if (msgs[i]!.role === 'tool' && sizeShort[i]! < sizeWhole[i]!) results++;
    return { results, turns: users.filter(u => u < k.dropped).length };
  };
  // the pictures a request carries, and those it leaves out, from the request as built
  const pictured = (out: readonly ChatMessage[]) => {
    let sent = 0, counted = 0;
    for (const m of out) if (m.role === 'user' && typeof m.content !== 'string') for (const p of m.content) if (p.type === 'image_url' && p.image_url.url.startsWith(PICTURE_PART)) sent++;
    for (let i = from(marks); i < total; i++) if (pic[i] && ((i >= marks.shortened && !noted.has(i)) || short[i] === whole[i])) counted += pic[i]!;
    const stored = input.pictures ? msgs.reduce((n, m) => n + (m.role === 'user' ? m.images?.length ?? 0 : 0), 0) : 0;
    return { sent, chars: counted, leftOut: stored - sent };
  };
  const done = (chars: number, fits: boolean, budget?: number): FitResult => { const messages = build(marks); return {
    messages, marks, moved: marks.shortened !== start.shortened || marks.dropped !== start.dropped, chars, tokens: Math.ceil(chars / input.perToken),
    ...(budget !== undefined ? { budget } : {}), fits, ...(!fits && budget !== undefined ? { overBy: Math.ceil(chars / input.perToken) - budget } : {}),
    cut: [...cuts.entries()].map(([i, at]) => ({ ...(rids.get(i) ? { rid: rids.get(i) } : {}), at, of: (msgs[i] as { content: string }).content.length })), leftOut: counted(marks),
    ...(packet !== undefined ? { packet: { chars: packet.length, carried: carries(marks) } } : {}),
    pictures: pictured(messages),
  }; };

  let chars = size(marks);
  if (!input.window) return done(chars, true);
  const budget = inputBudget(input.window.tokens), budgetChars = Math.floor(budget * input.perToken), low = Math.floor(budgetChars * LOW_MARK);
  if (chars <= budgetChars) return done(chars, true, budget);

  // 1. earlier turns' results and calls, oldest first, down to the low mark
  for (let i = Math.max(marks.shortened, from(marks)); i < current && chars > low; i++) { chars -= sizeWhole[i]! - sizeShort[i]!; marks.shortened = i + 1; }
  // 2. the oldest whole turns, down to the low mark, never the current one; their note counted as it is
  while (chars > low) {
    // the turn after the first one kept: leaving out up to it leaves out one more turn
    const next = users.find(u => u > Math.max(marks.dropped, firstTurn) && u <= current);
    if (next === undefined) break;
    marks.dropped = next; marks.shortened = Math.max(marks.shortened, next);
    chars = size(marks);
  }
  // 3. the current turn's earlier results and calls, oldest first, the newest results kept whole
  const stop = newest.length ? group : total;
  for (let i = Math.max(marks.shortened, from(marks)); i < stop && chars > low; i++) { chars -= sizeWhole[i]! - sizeShort[i]!; marks.shortened = i + 1; }
  chars = size(marks);
  // 4. the newest results cut to what fits, largest first (this request only)
  const cutVersion = (i: number, keep: number): ChatMessage => { const m = msgs[i] as { tool_call_id: string; content: string }; return { role: 'tool', tool_call_id: m.tool_call_id, content: `${m.content.slice(0, keep)}${cutNote(rids.get(i), keep, m.content.length)}` }; };
  for (const i of [...newest].sort((a, b) => sizeWhole[b]! - sizeWhole[a]!)) {
    if (chars <= budgetChars) break;
    const length = (msgs[i] as { content: string }).content.length;
    let keep = length;
    for (let tries = 0; chars > budgetChars && keep > MIN_CUT && tries < 4; tries++) {
      const before = cuts.has(i) ? sizeOf(cutVersion(i, cuts.get(i)!)) : sizeWhole[i]!;
      keep = Math.max(MIN_CUT, keep - (chars - budgetChars) - (tries === 0 ? cutNote(rids.get(i), length, length).length + 16 : 0));
      if (keep >= length) break;
      cuts.set(i, keep);
      chars = chars - before + sizeOf(cutVersion(i, keep));
    }
  }
  // 5. the pictures the newest results returned, as their note, when even so the request does not fit (this request only,
  // 2026-11-23): a picture larger than the window leaves the turn going with the tool's words instead of refusing it
  for (let i = group; i < total && chars > budgetChars; i++) if (fromTool(msgs[i]!) && short[i] !== whole[i]) { chars -= sizeWhole[i]! - sizeShort[i]!; noted.add(i); }
  return done(chars, chars <= budgetChars, budget);
}

/** The note that stands for the turns left out, at the end of the instructions: how each began and ended, in a line each
 * (at most ten listed), and the ids of their results. Deterministic for the same mark, so the beginning stays the same. */
function droppedNote(msgs: readonly ChatMessage[], first: number, end: number, rids: Map<number, string>, window: ContextWindow | undefined, who: string, carried: boolean): string {
  const turns: Array<{ asked: string; ended: string; pictures: number }> = [];
  let firstRid: string | undefined, lastRid: string | undefined;
  for (let i = first; i < end; i++) {
    const m = msgs[i]!;
    if (m.role === 'user' && m.tool) { if (turns.length) turns.at(-1)!.pictures += m.images?.length ?? 0; }
    else if (m.role === 'user') turns.push({ asked: askedLine(textOf(m.content)), ended: '', pictures: m.images?.length ?? 0 });
    else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() && turns.length) turns.at(-1)!.ended = m.content;
    const rid = rids.get(i); if (rid) { firstRid ??= rid; lastRid = rid; }
  }
  const listed: Array<{ asked: string; ended: string; pictures: number } | undefined> = turns.length > 10 ? [...turns.slice(0, 4), undefined, ...turns.slice(-5)] : turns;
  // a turn's pictures go with it (2026-11-23): its line says how many it had
  const lines = listed.map(t => (t ? `- "${t.asked}"${t.pictures ? ` (with ${t.pictures === 1 ? 'a picture' : `${t.pictures} pictures`})` : ''} → ${t.ended ? `"${clip(oneLine(t.ended), 160)}"` : '(no reply text)'}` : `- … ${turns.length - 9} more …`));
  return [
    `[Lattice Aspect: to fit the model's window${window ? ` (${windowText(window, who)})` : ''}, the first ${turns.length} turn${turns.length === 1 ? '' : 's'} of this conversation ${turns.length === 1 ? 'is' : 'are'} left out of what you receive. Lattice Aspect keeps ${turns.length === 1 ? 'it' : 'them'}. How each began and ended:`,
    ...lines,
    ...(carried ? ['The context packet one of them brought (notes and the owner\'s instructions, as Lattice Aspect quoted them) is not left out: it comes whole, as it came, in front of the first message you receive.'] : []),
    ...(firstRid ? [`Their tool results can be read again with ${RECALL_TOOL} (${firstRid === lastRid ? `id ${firstRid}` : `ids ${firstRid} to ${lastRid}`}).]`] : [']']),
  ].join('\n');
}

/** recall_result's definition, offered once something of the conversation has been left out or cut (and from then on). */
export function recallSpec(): unknown {
  return { type: 'function', function: { name: RECALL_TOOL, description: 'Read again a tool result that Lattice Aspect left out or cut to fit the model\'s window, by the id its note gives (r1, r2, …). A long result comes in parts: offset is the first character (from 0) and limit how many.', parameters: { type: 'object', properties: { id: { type: 'string', description: 'The id the note gives, such as r7.' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 } }, required: ['id'], additionalProperties: false } } };
}

/** recall_result: a stored result again, by its id, from offset (characters), at most cap characters, saying what is left. */
export function recallResult(messages: readonly ChatMessage[], args: Record<string, unknown>, cap: number): { ok: boolean; text: string } {
  const rids = resultIds(messages), id = typeof args.id === 'string' ? args.id.trim().toLowerCase() : '';
  const at = [...rids.entries()].find(([, r]) => r === id)?.[0];
  if (at === undefined) return { ok: false, text: rids.size ? `There is no result "${String(args.id ?? '').slice(0, 40)}" in this conversation; its results are r1 to r${rids.size}.` : 'This conversation has no tool results yet.' };
  // a command's output shown as its head and tail keeps the whole of it (local-command.ts), which is what is read again
  const text = (messages[at] as { content: string; full?: string }).full ?? (messages[at] as { content: string }).content;
  const offset = Math.max(0, Math.min(text.length, Math.floor(Number(args.offset) || 0))), limit = Math.max(1, Math.min(cap, Math.floor(Number(args.limit) || cap)));
  const end = Math.min(text.length, offset + limit);
  return { ok: true, text: `Result ${id} (${toolOf(messages, at)}), characters ${offset} to ${end} of ${text.length}:\n${text.slice(offset, end)}${end < text.length ? `\n[More: ${RECALL_TOOL} with id "${id}" and offset ${end}.]` : ''}` };
}

/**
 * A refusal that says the request was longer than the model's window, with the window it names when it names one (the
 * server's own words; llama.cpp's exceed_context_size_error gives n_ctx, vLLM "maximum context length is N", LM Studio
 * "context length of only N") and its own count of the request when it gives one (llama.cpp's n_prompt_tokens, vLLM's
 * "N in the messages" or "your request has N input tokens"). undefined: not such a refusal.
 */
export function contextRefusal(error: unknown): { window?: number; promptTokens?: number; words: string } | undefined {
  const e = error as { status?: unknown; serverText?: unknown };
  if (typeof e?.status !== 'number' || ![400, 413, 422, 500].includes(e.status)) return undefined;
  const text = typeof e.serverText === 'string' ? e.serverText : '';
  if (!/context|n_ctx|too long|maximum[^.]{0,30}length|exceed/i.test(text)) return undefined;
  const num = (re: RegExp) => { const m = re.exec(text); const v = m ? Number(m[1]) : NaN; return Number.isInteger(v) && v >= 256 && v <= 8_388_608 ? v : undefined; };
  const window = num(/"n_ctx"\s*:\s*(\d+)/) ?? num(/maximum context length is (\d+)/i) ?? num(/context length of (?:only )?(\d+)/i) ?? num(/context (?:size|window|length)\D{0,24}(\d{3,7})/i);
  const promptTokens = num(/"n_prompt_tokens"\s*:\s*(\d+)/) ?? num(/(\d+) in the messages/i) ?? num(/messages resulted in (\d+) tokens/i) ?? num(/request has (\d+) (?:input )?tokens/i);
  let words = text;
  try { const v = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown }; const m = typeof v.error === 'string' ? v.error : v.error?.message ?? v.message; if (typeof m === 'string' && m) words = m; } catch { /* the text as it is */ }
  return { ...(window ? { window } : {}), ...(promptTokens ? { promptTokens } : {}), words: clip(oneLine(words), 200) };
}

/**
 * The saved conversation's bound (review of 4.5, 2026-11-11): at most STORE_BOUND characters. Past it, the oldest tool
 * results the model no longer receives whole (behind a mark: shown as a note, or in a turn left out) are replaced by a line
 * saying they were removed, oldest first, until the conversation is within the bound; long arguments of calls behind the
 * marks become the note of their length the model already receives. What the model still receives is never removed, so a
 * conversation whose part still sent is larger stays larger (that part fits the window, when it is known). Positions never
 * move, so result ids keep their meaning. Returns how many messages it changed.
 */
export const STORE_BOUND = 16_000_000;
const REMOVED_START = '[Lattice Aspect removed this earlier ';
/** The same note as it was written until 2026-11-21: a result removed then is not removed again. */
const FORMER_REMOVED_START = '[Agentic OS removed this earlier ';
const removedAlready = (content: string) => content.startsWith(REMOVED_START) || content.startsWith(FORMER_REMOVED_START);
const removedNote = (tool: string, chars: number) => `${REMOVED_START}${tool} result (${n(chars)} characters) from the saved conversation, which it keeps within ${n(STORE_BOUND)} characters; it cannot be read again.]`;
export function boundStored(messages: ChatMessage[], marks: ContextMarks, bound = STORE_BOUND, size = sizeOf(messages)): number {
  if (size <= bound) return 0;
  let total = size, changed = 0;
  const behind = Math.min(messages.length, Math.max(marks.shortened | 0, marks.dropped | 0));
  for (let i = 0; i < behind && total > bound; i++) {
    const m = messages[i]!;
    if (m.role === 'tool' && !removedAlready(m.content)) {
      const note = removedNote(toolOf(messages, i), m.content.length);
      if (note.length >= m.content.length) continue;
      // a command's whole output kept beside it (local-command.ts) goes with it
      total -= sizeOf(m.content) - sizeOf(note) + (m.full !== undefined ? sizeOf(m.full) + 8 : 0); m.content = note; delete m.full; changed++;
    } else if (m.role === 'assistant' && m.tool_calls?.length) {
      const short = shortenCalls(sendableCalls(m.tool_calls)), before = sizeOf(m.tool_calls), after = sizeOf(short);
      if (after < before) { m.tool_calls = short; total -= before - after; changed++; }
    }
  }
  return changed;
}

import { coded } from '../../lib/http.js';
import { modelServerSignal, withSignal } from './limit-signals.js';

/**
 * The Local runtime's client for an OpenAI-compatible model server on this PC (WP11, 2026-11-04, docs/LOCAL-MODELS.md):
 * The owner’s Strata server, read from control\serve\server.py. Loopback addresses only: the model reads the files its tools
 * return, so a server on another machine would carry the work folder off the PC. The key, when the server asks for one,
 * comes from an environment variable named in the config; Strata's own files are never read.
 */

export const LOCAL_PREFIX = 'strata:';
/** How long a model list or status read may take; the server answers these from memory. */
const PROBE_TIMEOUT_MS = 5_000;
/** A long prompt is read before the first token (Strata measured 200K+ tokens at a few hundred per second): a stream
 * that sends nothing for this long is stopped as stalled. Agentic OS's own limit, not the server's. */
export const STREAM_IDLE_MS = 15 * 60_000;

/** label (WP11c): the endpoint's name in messages ("Strata · Flash Next is not running at …"); absent, "Strata".
 * contextTokens (upgrade plan 4.5): the window local.endpoints sets the endpoint's launcher up for, used when its server
 * reports none. windowTokens (review of 4.5): the owner's own figure for the model's window, used in place of the server's. */
export interface LocalEndpoint { origin: string; host: string; key?: string; keyEnv: string; label?: string; contextTokens?: number; windowTokens?: number }
/** images (2026-11-23, local agents see pictures): what the server's own model list says of picture input, read from its
 * `architecture.input_modalities` or llama.cpp's `models[].capabilities` ("multimodal"); absent when it says nothing, in
 * which case `/props` is asked (readPictureInput). Never guessed from a model's name. */
export interface LocalModelInfo { id: string; context?: number; loaded: boolean; images?: boolean }
export interface LocalStatus { model?: string; loaded?: boolean; context?: number; decodeTokensPerSecond?: number; vramUsedMib?: number; vramTotalMib?: number; observedAt: string }

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The configured address as an origin, or a coded refusal: http(s) on a loopback host only, any trailing /v1 dropped. */
export function localEndpoint(url: string, keyEnv: string, env: NodeJS.ProcessEnv = process.env, label?: string): LocalEndpoint {
  let u: URL;
  try { u = new URL(url); } catch { throw coded(`The Local runtime's server address "${String(url).slice(0, 80)}" is not a URL. Set "local.strataUrl" in data/config.json.`, 'UNAVAILABLE'); }
  if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname)) throw coded(`The Local runtime only talks to a server on this PC (127.0.0.1); "${u.host}" is not one. A server on another machine would receive the files its tools read.`, 'FORBIDDEN');
  const name = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(keyEnv) ? keyEnv : 'STRATA_API_KEY';
  const key = env[name]?.trim();
  return { origin: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}`, host: u.host, keyEnv: name, ...(key ? { key } : {}), ...(label ? { label } : {}) };
}

const headers = (e: LocalEndpoint, json = false): Record<string, string> => ({ accept: json ? 'text/event-stream' : 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...(e.key ? { authorization: `Bearer ${e.key}` } : {}) });

/** "Strata is not running at …": the one sentence every caller shows when the server cannot be reached. Since WP11c
 * (2026-11-04) the conversation and New agent offer a Start button for an endpoint with a launcher. */
export const notRunning = (e: LocalEndpoint) => `${e.label ?? 'Strata'} is not running at ${e.host}. Start it with its Start button, or set "local.endpoints" in data/config.json to the address it serves.`;

async function get(e: LocalEndpoint, path: string, signal?: AbortSignal, onRedirect?: () => void): Promise<unknown> {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  let r: Response;
  try { r = await fetch(`${e.origin}${path}`, { headers: headers(e), signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
  catch { throw coded(timeout.aborted ? `${e.label ?? 'Strata'} at ${e.host} did not answer within ${PROBE_TIMEOUT_MS / 1000} seconds.` : notRunning(e), 'UNAVAILABLE'); }
  if (r.redirected) onRedirect?.();
  if (r.status === 401 || r.status === 403) throw coded(`${e.label ?? 'Strata'} at ${e.host} asks for its API key. Set the ${e.keyEnv} environment variable for Lattice Aspect to the key shown in Strata's settings, then restart Lattice Aspect.`, 'UNAVAILABLE');
  if (!r.ok) throw coded(`${e.label ?? 'Strata'} at ${e.host} answered ${r.status} for ${path}.`, 'UNAVAILABLE');
  try { return await r.json(); } catch { throw coded(`${e.label ?? 'Strata'} at ${e.host} sent something that is not JSON for ${path}.`, 'UNAVAILABLE'); }
}

/** GET /v1/models, strictly: an OpenAI list of models with string ids (Strata adds status and meta.n_ctx). Image models
 * (output_modalities without text) are left out: an agent cannot run on them. */
export function parseModelList(value: unknown): LocalModelInfo[] {
  const data = (value as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw coded('The server\'s model list is not an OpenAI model list.', 'UNAVAILABLE');
  const out: LocalModelInfo[] = [], seen = new Set<string>();
  for (const m of data.slice(0, 64)) {
    const id = (m as { id?: unknown })?.id;
    if (typeof id !== 'string' || !/^[\w.:/@+-]{1,200}$/.test(id) || seen.has(id)) continue;
    const outputs = (m as { architecture?: { output_modalities?: unknown } }).architecture?.output_modalities;
    if (Array.isArray(outputs) && !outputs.includes('text')) continue;
    // Strata: meta.n_ctx; vLLM (the 27B, WP11c): max_model_len
    const ctx = Number((m as { meta?: { n_ctx?: unknown } }).meta?.n_ctx ?? (m as { context_length?: unknown }).context_length ?? (m as { max_model_len?: unknown }).max_model_len);
    const status = (m as { status?: { value?: unknown } }).status?.value;
    const images = listedPictureInput(m, (value as { models?: unknown }).models);
    seen.add(id); out.push({ id, ...(Number.isFinite(ctx) && ctx > 0 ? { context: Math.floor(ctx) } : {}), loaded: status !== 'unloaded', ...(images !== undefined ? { images } : {}) });
  }
  return out;
}

/** What a model list entry says of picture input (2026-11-23): `architecture.input_modalities` (the OpenAI-style list some
 * servers and the app's own profiles give) decides when it is a list; else llama.cpp's own `models` array beside `data`,
 * whose entry for the same model lists "multimodal" among its capabilities when the server was started with a vision
 * projector (--mmproj). undefined: the list says nothing either way. */
function listedPictureInput(entry: unknown, models: unknown): boolean | undefined {
  const inputs = (entry as { architecture?: { input_modalities?: unknown } }).architecture?.input_modalities;
  if (Array.isArray(inputs)) return inputs.includes('image');
  if (!Array.isArray(models)) return undefined;
  const id = (entry as { id?: unknown }).id;
  const same = models.find(x => { const v = x as { model?: unknown; name?: unknown }; return v?.model === id || v?.name === id; }) as { capabilities?: unknown } | undefined;
  return Array.isArray(same?.capabilities) ? same.capabilities.includes('multimodal') : undefined;
}

/** Whether the model takes pictures, and how the server said so (2026-11-23): the model list first, then llama.cpp's
 * `/props`, whose `modalities.vision` a server started with a vision projector reports true. A `/props` that is missing,
 * slow or says nothing leaves `takes` false with no source: Lattice Aspect then sends the path, as it always did. */
export interface PictureInput { takes: boolean; source?: 'model list' | '/props' }
export function parseProps(value: unknown): boolean | undefined {
  const vision = (value as { modalities?: { vision?: unknown } } | null | undefined)?.modalities?.vision;
  return typeof vision === 'boolean' ? vision : undefined;
}
export async function readPictureInput(e: LocalEndpoint, info: Pick<LocalModelInfo, 'images'>, signal?: AbortSignal): Promise<PictureInput> {
  if (info.images !== undefined) return { takes: info.images, source: 'model list' };
  let props: unknown;
  try { props = await get(e, '/props', signal); } catch { return { takes: false }; }
  const vision = parseProps(props);
  return vision === undefined ? { takes: false } : { takes: vision, source: '/props' };
}

export async function listModels(e: LocalEndpoint, signal?: AbortSignal, onRedirect?: () => void): Promise<LocalModelInfo[]> { return parseModelList(await get(e, '/v1/models', signal, onRedirect)); }

/** GET /v1/status (Strata's own report): only the figures it gives, never an estimate. */
export function parseStatus(value: unknown, observedAt: string): LocalStatus {
  const v = (value ?? {}) as Record<string, any>, num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
  const t = v.last_timings ?? {}, gpu = v.machine?.gpu ?? {}, vram = v.vram ?? {};
  const decode = num(t.predicted_per_second), used = num(gpu.used_mib) ?? num(vram.used_mib), total = num(gpu.total_mib) ?? num(vram.total_mib);
  return { ...(typeof v.model === 'string' ? { model: v.model.slice(0, 200) } : {}), ...(typeof v.loaded === 'boolean' ? { loaded: v.loaded } : {}), ...(num(v.context?.native) ? { context: num(v.context.native) } : {}),
    ...(decode !== undefined ? { decodeTokensPerSecond: Math.round(decode * 10) / 10 } : {}), ...(used !== undefined ? { vramUsedMib: used } : {}), ...(total !== undefined ? { vramTotalMib: total } : {}), observedAt };
}
export async function readStatus(e: LocalEndpoint, signal?: AbortSignal, onRedirect?: () => void): Promise<LocalStatus> { return parseStatus(await get(e, '/v1/status', signal, onRedirect), new Date().toISOString()); }

// ------------------------------------------------------------------------------------------------ chat completions

export interface ChatToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
/** A part of a user message's content in the OpenAI chat format (2026-11-23): its words, or a picture as a data URL. */
export type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
/** A picture attached to a stored user message (2026-11-23, local-pictures.ts): where the attachment store keeps it, never
 * its bytes, which are read when a request carries it. allowance: Lattice Aspect's own token estimate for it before the
 * server has reported a count (local-pictures.ts pictureAllowance). */
export interface ChatImageRef { path: string; type: 'image/png' | 'image/jpeg' | 'image/webp'; name: string; bytes: number; allowance: number;
  /** A picture an app tool returned (2026-11-23, tool-pictures.ts): the folder its tool read it from, which a later request
   * re-reads it within (an attached picture's are the send's attachment folders). */
  root?: string }
export type ChatMessage =
  | { role: 'system'; content: string }
  /** A stored user message's content is always its words; a request's carries parts when it carries pictures. images: the
   * pictures the model was sent with it (2026-11-23), never sent under that name. tool: the message holds the pictures that
   * app tool returned, after its results (2026-11-23); it is not a turn of its own, and never sent under that name. */
  | { role: 'user'; content: string | ChatPart[]; images?: ChatImageRef[]; tool?: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[] }
  /** full (2026-11-11): a command's whole output as kept when content shows its head and tail; never sent, read by recall_result. */
  | { role: 'tool'; tool_call_id: string; content: string; full?: string };
/** timings (2026-11-23): llama.cpp's own report beside usage (prompt_n, cache_n, predicted_n), kept as it came. */
export interface ChatResult { content: string; toolCalls: ChatToolCall[]; finish?: string; usage?: Record<string, unknown>; timings?: Record<string, unknown> }
export interface ChatRequest { model: string; messages: ChatMessage[]; tools?: unknown[]; effort?: string; maxTokens?: number }

/** Reads an OpenAI chat-completions SSE stream: text deltas as they come, tool calls assembled by index. onTool: a chunk
 * carried part of a tool call (its name or arguments), so a long call still counts as activity. */
export class ChatStreamParser {
  private buffer = ''; private content = ''; private calls = new Map<number, ChatToolCall>(); finish?: string; usage?: Record<string, unknown>; timings?: Record<string, unknown>; done = false;
  constructor(private readonly onText: (delta: string) => void, private readonly onReasoning?: (delta: string) => void, private readonly onTool?: () => void) {}
  push(chunk: string): void {
    this.buffer += chunk;
    for (let i = this.buffer.indexOf('\n'); i >= 0; i = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, i).replace(/\r$/, ''); this.buffer = this.buffer.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { this.done = true; continue; }
      let e: any; try { e = JSON.parse(data); } catch { continue; }
      if (e?.error) throw withSignal(coded(`The model server reported an error: ${String(e.error.message ?? e.error).slice(0, 300)}`, 'UNAVAILABLE'), modelServerSignal(undefined, typeof e.error === 'object' ? e.error : { message: String(e.error) }));
      if (e?.usage && typeof e.usage === 'object') this.usage = e.usage;
      if (e?.timings && typeof e.timings === 'object') this.timings = e.timings;
      const choice = Array.isArray(e?.choices) ? e.choices[0] : undefined; if (!choice) continue;
      const d = choice.delta ?? {};
      if (typeof d.content === 'string' && d.content) { this.content += d.content; this.onText(d.content); }
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === 'string' && reasoning) this.onReasoning?.(reasoning);
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) {
        const index = Number.isInteger(tc?.index) ? tc.index : this.calls.size;
        const cur = this.calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
        if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
        if (typeof tc.function?.name === 'string') cur.function.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') cur.function.arguments += tc.function.arguments;
        this.calls.set(index, cur);
      }
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) this.onTool?.();
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) this.finish = choice.finish_reason;
    }
  }
  result(): ChatResult {
    const toolCalls = [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` })).filter(c => c.function.name);
    return { content: this.content, toolCalls, ...(this.finish ? { finish: this.finish } : {}), ...(this.usage ? { usage: this.usage } : {}), ...(this.timings ? { timings: this.timings } : {}) };
  }
}

const spell = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? '' : 's'}` : `${Math.max(1, Math.round(ms / 1000))} second${Math.round(ms / 1000) === 1 ? '' : 's'}`);
const arrived = (n: number) => (n ? `${n.toLocaleString('en-US')} characters of it had arrived` : 'nothing of it had arrived');

// Only this transport can attest to a complete refusal before stream acceptance. A matching
// error message or status on a broken connection is insufficient to release an in-flight turn.
const refusedStreams = new WeakSet<Error>();
export const refusedBeforeStream = (error: unknown): boolean => error instanceof Error && refusedStreams.has(error);

/**
 * POST /v1/chat/completions with streaming. onFirstByte marks the server's acceptance (its response headers). An abort
 * through signal stops the request at once; what arrived before it is in the thrown error's `partial`.
 *
 * How a reply that does not end properly ends (upgrade plan 4.5, 2026-11-11; measured with Node's fetch on loopback that
 * day): a server that dies mid-reply makes the body throw "terminated" (cause "other side closed"); one that stalls is
 * stopped by the idle limit, which surfaces as "This operation was aborted"; one that closes its stream cleanly without a
 * finish reason or [DONE] ends the loop as if the reply were whole. Each now ends with its own plain reason, and the last is
 * no longer taken for a whole reply, so a tool call that was still arriving is never run. HTTP refusals carry the server's
 * status and its words (`status`, `serverText`), which the adapter reads for a window it names.
 */
/** Replies this service is reading now, by server: work for someone else (server/compute/door.ts) waits for the owner's own. */
const streams = new Map<string, number>();
export const streamsTo = (origin: string): number => streams.get(origin) ?? 0;

export async function streamChat(e: LocalEndpoint, req: ChatRequest, on: { text: (d: string) => void; reasoning?: (d: string) => void; tool?: () => void; accepted?: () => void }, signal: AbortSignal, opts: { idleMs?: number } = {}): Promise<ChatResult> {
  const idleMs = opts.idleMs ?? STREAM_IDLE_MS, who = `${e.label ?? 'Strata'} at ${e.host}`;
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), idleMs);
  const both = AbortSignal.any([signal, idle.signal]);
  const parser = new ChatStreamParser(on.text, on.reasoning, on.tool);
  const body = { model: req.model, messages: req.messages, stream: true, stream_options: { include_usage: true }, ...(req.tools?.length ? { tools: req.tools, tool_choice: 'auto' } : {}), ...(req.effort ? { reasoning_effort: req.effort } : {}), ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}) };
  let accepted = false;
  streams.set(e.origin, streamsTo(e.origin) + 1);
  try {
    let r: Response;
    try { r = await fetch(`${e.origin}/v1/chat/completions`, { method: 'POST', headers: headers(e, true), body: JSON.stringify(body), signal: both }); }
    catch (error) { if (signal.aborted) throw error; throw coded(idle.signal.aborted ? `${who} did not begin its reply within ${spell(idleMs)}, so Lattice Aspect stopped waiting (its own limit for a request that sends nothing, not the server's).` : notRunning(e), 'UNAVAILABLE'); }
    if (r.status === 401 || r.status === 403) {
      const refusal = coded(`${who} asks for its API key (${e.keyEnv}).`, 'UNAVAILABLE');
      refusedStreams.add(refusal);
      throw refusal;
    }
    if (!r.ok || !r.body) {
      const text = await r.text().catch(() => '');
      const error = withSignal(Object.assign(coded(`The model server answered ${r.status}: ${text.slice(0, 300)}`, r.status === 400 ? 'BAD_REQUEST' : 'UNAVAILABLE'), { status: r.status, serverText: text.slice(0, 2000) }), modelServerSignal(r.status, text.slice(0, 4000)));
      if ([400, 404, 405, 413, 415, 422, 429].includes(r.status)) refusedStreams.add(error);
      throw error;
    }
    on.accepted?.(); accepted = true;
    const decoder = new TextDecoder();
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer); timer = setTimeout(() => idle.abort(), idleMs);
      parser.push(decoder.decode(chunk, { stream: true }));
      if (parser.done) break;
    }
    if (idle.signal.aborted) throw coded(stalled(who, idleMs, parser.result().content.length), 'UNAVAILABLE');
    // closed cleanly, but with neither a finish reason nor [DONE]: the reply is not whole, and a tool call in it may be cut
    if (!parser.done && !parser.finish) throw coded(`${who} ended its reply without finishing it (no finish reason and no end marker; ${arrived(parser.result().content.length)}). What arrived is kept in the conversation, and no tool call from it was run.`, 'UNAVAILABLE');
    return parser.result();
  } catch (error) {
    const partial = parser.result();
    // the person's Stop: as it always was (the adapter tells it apart by its own signal)
    if (signal.aborted) throw Object.assign(error as Error, { partial });
    if (idle.signal.aborted) throw Object.assign(coded(accepted ? stalled(who, idleMs, partial.content.length) : `${who} did not begin its reply within ${spell(idleMs)}, so Lattice Aspect stopped waiting (its own limit for a request that sends nothing, not the server's).`, 'UNAVAILABLE'), { partial });
    // Agentic OS's own refusals and the server's reported errors keep their words
    if (typeof (error as { code?: unknown }).code === 'string') throw Object.assign(error as Error, { partial });
    // a reply whose finish reason had arrived is whole, even when the connection was then reset rather than closed
    if (parser.finish) return partial;
    // anything else while the reply was arriving is the connection going: "terminated" (other side closed), a reset
    const cause = (error as { cause?: { message?: unknown; code?: unknown } }).cause, words = typeof cause?.message === 'string' && cause.message ? cause.message : (error as Error).message;
    throw Object.assign(coded(`${who} closed the connection in the middle of its reply (${arrived(partial.content.length)}; ${String(words).slice(0, 120)}). The reply is incomplete: what arrived is kept in the conversation, and no tool call from it was run.`, 'UNAVAILABLE'), { partial });
  } finally { clearTimeout(timer); }
}
const stalled = (who: string, idleMs: number, n: number) => `${who} sent nothing for ${spell(idleMs)} in the middle of its reply, so Lattice Aspect stopped waiting (its own limit for a silent stream, not the server's; ${arrived(n)}). What arrived is kept in the conversation, and no tool call from it was run.`;

/** One non-streaming completion with no tools, for the app's own jobs (the project summary). */
export async function completeOnce(e: LocalEndpoint, req: { model: string; system: string; prompt: string; maxTokens?: number }, timeoutMs: number): Promise<{ text: string; durationMs: number }> {
  const started = Date.now(), signal = AbortSignal.timeout(timeoutMs);
  let content = '';
  const r = await streamChat(e, { model: req.model, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }], maxTokens: req.maxTokens ?? 2048, effort: 'low' }, { text: d => { content += d; } }, signal)
    .catch((error: Error) => { if (signal.aborted) throw coded('The local model took too long and was stopped.', 'UNAVAILABLE'); throw error; });
  return { text: r.content || content, durationMs: Date.now() - started };
}

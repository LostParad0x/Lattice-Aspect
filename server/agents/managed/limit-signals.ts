import type { TurnSignal } from '../../../shared/limits.js';

/**
 * How each adapter reads what its runtime reported about the end of a turn into a TurnSignal (upgrade plan addition A,
 * 2026-11-11). Pure and bounded: each field is copied as the runtime gave it, nothing is interpreted here (shared/limits.ts
 * recognises a limit from it). The shapes, and where each was read from:
 *  - Claude (Agent SDK 0.3.285's types, sdk.d.ts): the result's is_error, api_error_status, terminal_reason and result text;
 *    an assistant message's `error` (SDKAssistantMessageError: rate_limit, billing_error, overloaded...) and its text; the
 *    newest rate_limit_event's rate_limit_info (status, rateLimitType, resetsAt in seconds, overage fields). The same
 *    fields Claude Code writes into its transcripts (isApiErrorMessage, error, apiErrorStatus, quotaLimits), which the
 *    agents list already reads.
 *  - Codex (its app-server protocol): turn/completed's turn.error { message, codexErrorInfo }, where codexErrorInfo is a
 *    word (usageLimitExceeded, contextWindowExceeded...) or an object naming one with its httpStatusCode; the error
 *    notification's error and willRetry; account/rateLimits/updated's rateLimitReachedType.
 *  - Grok and Hermes (ACP, JSON-RPC 2.0): a refused session/prompt answers { code, message, data }.
 *  - Cursor and agy: their result event's error text and status.
 *  - A local model server (OpenAI-compatible): the HTTP status and the JSON body's error { type, code, message }, or an
 *    `error` event in its stream.
 */

const WORDS_MAX = 600;
const text = (v: unknown, max = WORDS_MAX): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const word = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v) ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
const status = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 100 && v < 600 ? v : undefined);
/** Undefined for a signal with nothing in it, so a turn's result carries none. */
const some = (s: TurnSignal): TurnSignal | undefined => (Object.values(s).some((v) => v !== undefined) ? Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as TurnSignal : undefined);

/** Claude's rate_limit_info, the fields a limit is read from. */
export function claudeRateLimit(info: unknown): TurnSignal['rateLimit'] | undefined {
  if (!info || typeof info !== 'object') return undefined;
  const i = info as Record<string, unknown>;
  const out = { status: word(i.status), type: word(i.rateLimitType), resetsAt: typeof i.resetsAt === 'number' && Number.isFinite(i.resetsAt) ? i.resetsAt : undefined, overageStatus: word(i.overageStatus), overageDisabledReason: word(i.overageDisabledReason) };
  return Object.values(out).some((v) => v !== undefined) ? Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as TurnSignal['rateLimit'] : undefined;
}

/**
 * Claude: its result message, the turn's newest assistant message that carried an `error` (with its text), and the
 * turn's newest rate_limit_info. Only a result that is an error gives a signal.
 */
export function claudeSignal(result: Record<string, unknown> | undefined, apiError: { error?: unknown; text?: unknown } | undefined, rateLimit: unknown): TurnSignal | undefined {
  if (!result || (result.subtype === 'success' && result.is_error !== true)) return undefined;
  const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string').join('\n') : undefined;
  return some({
    code: word(apiError?.error),
    httpStatus: status(result.api_error_status),
    terminalReason: word(result.terminal_reason),
    words: text(apiError?.text) ?? text(result.is_error === true ? result.result : undefined) ?? text(errors),
    rateLimit: claudeRateLimit(rateLimit),
  });
}

/** Codex's codexErrorInfo: a word, or an object naming one ({ httpConnectionFailed: { httpStatusCode: 429 } }). */
export function codexErrorInfo(info: unknown): { code?: string; httpStatus?: number } {
  if (typeof info === 'string') return { code: word(info) };
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const [name, inner] = Object.entries(info as Record<string, unknown>)[0] ?? [];
    const code = word(name);
    const http = inner && typeof inner === 'object' ? status((inner as Record<string, unknown>).httpStatusCode) : undefined;
    return { ...(code ? { code } : {}), ...(http ? { httpStatus: http } : {}) };
  }
  return {};
}

/** Codex: turn/completed's turn.error, the turn's last error notification that Codex did not retry, and its reached type. */
export function codexSignal(turnError: unknown, lastError: unknown, reachedType?: unknown): TurnSignal | undefined {
  const te = turnError && typeof turnError === 'object' ? turnError as Record<string, unknown> : undefined;
  const le = lastError && typeof lastError === 'object' ? lastError as Record<string, unknown> : undefined;
  const info = codexErrorInfo(te?.codexErrorInfo ?? le?.codexErrorInfo);
  return some({ code: info.code, httpStatus: info.httpStatus, words: text(te?.message) ?? text(le?.message), reachedType: word(reachedType) });
}

/** A JSON-RPC refusal of a request (ACP's session/prompt): its code, message and, when it is a plain word, data's code. */
export function rpcSignal(error: { code?: unknown; message?: unknown; data?: unknown }): TurnSignal | undefined {
  const data = error.data && typeof error.data === 'object' ? error.data as Record<string, unknown> : undefined;
  return some({ code: word(data?.code) ?? word(data?.type) ?? word(error.code), httpStatus: status(data?.status ?? data?.httpStatus), words: text(error.message) ?? text(data?.message) });
}

/** agy's result that ended its turn with an error. */
export function agySignal(r: { status?: unknown; error?: unknown }): TurnSignal | undefined {
  return some({ code: word(r.status), words: text(r.error) });
}

/** A local model server's error answer: its HTTP status (when it answered one) and its JSON error, when the body is one. */
export function modelServerSignal(httpStatus: number | undefined, body: unknown): TurnSignal | undefined {
  let e: Record<string, unknown> | undefined;
  if (typeof body === 'string') { try { const v = JSON.parse(body); e = v?.error && typeof v.error === 'object' ? v.error : v?.error ? { message: v.error } : undefined; } catch { e = undefined; } }
  else if (body && typeof body === 'object') e = body as Record<string, unknown>;
  // an OpenAI-style string code (context_length_exceeded) says more than its type; llama.cpp's code is the HTTP number and
  // its type says what it is (exceed_context_size_error)
  return some({ code: (typeof e?.code === 'string' ? word(e.code) : undefined) ?? word(e?.type), httpStatus: status(httpStatus), words: text(e?.message) ?? text(typeof body === 'string' ? body : undefined) });
}

/** Attach a signal to an error an adapter throws, so the turn's result can carry it (signalOf reads it back). */
export function withSignal<T extends Error>(error: T, signal: TurnSignal | undefined): T {
  if (signal) Object.defineProperty(error, 'turnSignal', { value: signal, enumerable: false, configurable: true });
  return error;
}
export function signalOf(error: unknown): TurnSignal | undefined {
  const s = error && typeof error === 'object' ? (error as { turnSignal?: unknown }).turnSignal : undefined;
  return s && typeof s === 'object' ? s as TurnSignal : undefined;
}

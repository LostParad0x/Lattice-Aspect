import { coded } from '../lib/http.js';
import { HUB_MAX_FILES, hubFileAddress, isCommit, repoProblem, revisionProblem, type HfAccountSummary, type HfTokenRole, type HubFile, type HubListing, type HubListingExtra, type HubStated } from '../../shared/local-hub.js';
import { setPathProblem } from '../../shared/local-models.js';
import { isRepoName } from '../../shared/local-catalog.js';
import { LANGUAGE_TASKS, searchAddress, sortFrom, taskFrom, termProblem, type HubHeader, type HubRepo, type HubSearch } from '../../shared/local-hub-search.js';
import { parseGgufHeader } from './gguf.js';

/**
 * Hugging Face as a model source (cockpit plan C3, 2026-11-22; docs/LOCAL-MODELS.md §16, docs/NETWORK.md): a repository's
 * file list, read with one GET to the Hub's own API at https://huggingface.co, only when the owner's page presses Look.
 *
 * The host is fixed (hubBase exists only so tests can point it at a loopback stand-in, as allowLoopbackHttp does for the
 * downloader). https only, no redirect followed, 15 s for the whole answer, at most 8 MiB of it, at most 2,000 files read.
 * No key, no cookie, no Authorization header, and a User-Agent with no personal detail: public repositories only. The
 * answer is checked field by field and never trusted; a shape this does not read becomes a sentence, never a crash.
 *
 * What it reads (as gate G3 saw it on 2026-11-21): GET /api/models/<repo>[/revision/<revision>]?blobs=true answers JSON
 * with sha (the 40-hex commit), gated (false, or "auto"/"manual"), siblings [{ rfilename, size, lfs?: { sha256, size } }]
 * and, for some repositories, cardData.license or a "license:…" tag; and (seen 2026-11-22) gguf { total, architecture,
 * context_length, … }, Hugging Face's own reading of the repository's GGUF files.
 *
 * Find a model on Hugging Face (2026-11-22; docs/LOCAL-MODELS.md §24, shared/local-hub-search.ts) adds two reads, each the
 * owner's press, under the same rules:
 *  - hubSearch: one GET of the public model search, /api/models?search=<term>&filter=gguf&sort=…&direction=-1&limit=30
 *    with the fields it shows (expand[]), no redirect followed. The search term is the only thing it sends.
 *  - hubHeader: the first megabyte of one model file at the pinned commit (a Range request), for the layer facts every
 *    quantisation of the model shares. Hugging Face sends a file on to its storage host: at most three redirects are
 *    followed, each to an https address on huggingface.co or hf.co (or the stand-in's own address in tests), and at most
 *    1 MiB is read, then the connection is closed. A failure is a sentence beside the result, never an error.
 */

export const HUB_BASE = 'https://huggingface.co';
/** Canonical Hugging Face download hosts: the Hub itself and its storage subdomains (cdn-lfs…hf.co, cas-bridge.xethub.hf.co, us.aws.cdn.hf.co). */
export const HUB_FILE_HOSTS: readonly string[] = Object.freeze(['huggingface.co', '.huggingface.co', '.hf.co']);
export const HUB_HOSTS_WORDS = "one of Hugging Face's own hosts";
const LIMIT_MS = 15_000, MAX_BYTES = 8 * 1024 * 1024;
const USER_AGENT = 'AgenticOS-model-manager';
/** How much of a model file is read for its layer facts (they sit in the first kilobytes; the tokenizer's lists follow). */
export const HEADER_READ_BYTES = 1024 * 1024;
/** The hosts a file read may be sent on to: Hugging Face's own and its storage (matches HUB_FILE_HOSTS). */
const STORAGE_HOST = /(^|\.)(huggingface\.co|hf\.co)$/i;
const MAX_HOPS = 3;
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function stripSensitiveHubHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!SENSITIVE_HEADERS.has(k.toLowerCase())) out[k] = v;
  return out;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Safe response metadata passed to onMeta: status and copies of rate-limit headers only — never the Response or body. */
export interface HubResponseMeta {
  status: number;
  rateLimit: string | null;
  rateLimitPolicy: string | null;
  retryAfter: string | null;
}

/** Optional bounded 429/5xx retry policy for askHub (off by default for cockpit callers). */
export interface HubRetryOptions {
  maxRetries?: number;
  maxRetryWaitMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: () => void;
}

export interface HubOptions {
  /** Tests only: a loopback stand-in's address in place of https://huggingface.co. */
  hubBase?: string;
  fetch?: Fetch;
  timeoutMs?: number;
  /** Optional caller AbortSignal: stays connected alongside timeoutMs through the entire response body read. */
  signal?: AbortSignal;
  /** Synchronous metadata observer: receives status and rate-limit header strings only, never Response or body. */
  onMeta?: (meta: HubResponseMeta) => void;
  /** Optional bounded 429/5xx retry policy honoring the combined deadline signal. */
  retry?: HubRetryOptions;
  /** Include non-GGUF metadata (pipelineTag, libraryName, tags, baseModel, safetensors) parsed from the same capped listing JSON. */
  includeExtra?: boolean;
  /** Optional Authorization header sent ONLY to the Hub origin (never on public search, never across redirects). */
  authorization?: string;
  /** Tests only: extra loopback redirect origins fetchHubFile may follow (e.g. a second stand-in storage server). Never set in production. */
  testRedirectOrigins?: readonly string[];
}

export interface FetchHubFileOptions extends HubOptions {
  /** Maximum bytes to read from the pinned file (required). */
  maxBytes: number;
  /** Stop cleanly at maxBytes instead of refusing with TOO_LARGE (used by Range header reads). */
  stopAtCap?: boolean;
  /** Optional HTTP Range header (e.g. bytes=0-1048575). */
  range?: string;
  /** Optional Accept header (defaults to '*\/*'). */
  accept?: string;
  /** Optional Authorization header sent ONLY to the initial Hub origin; permanently stripped on any cross-origin redirect. */
  authorization?: string;
  /** Plain-English message when maxBytes is exceeded and stopAtCap is false. */
  tooLargeMessage?: string;
}

export type FetchHubFileResult =
  | { ok: true; data: Buffer; status: number }
  | { ok: false; code: 'BAD_REQUEST' | 'NOT_FOUND' | 'PROVIDER_REFUSED' | 'TOO_LARGE' | 'TIMEOUT' | 'UNAVAILABLE'; reason: string; status?: number };

const LICENCE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; } return false; };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const size = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const sha256 = (v: unknown): string | null => (typeof v === 'string' && /^[a-fA-F0-9]{64}$/.test(v) ? v.toLowerCase() : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? Math.floor(v) : null);
const word = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);
const strOpt = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() && v.length <= max && !hasControl(v) ? v.trim() : null);

function notifyMeta(opts: HubOptions, res: Response): void {
  if (!opts.onMeta) return;
  const meta: HubResponseMeta = {
    status: res.status,
    rateLimit: res.headers.get('ratelimit') ?? res.headers.get('x-ratelimit-remaining'),
    rateLimitPolicy: res.headers.get('ratelimit-policy'),
    retryAfter: res.headers.get('retry-after'),
  };
  try { opts.onMeta(meta); } catch { /* observer error must never break or leak the body */ }
}

/** Combine timeoutMs with an optional caller AbortSignal; cleanup() is called ONLY in finally after body read/cancel. */
function withDeadline(ms: number, callerSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void; callerAborted: () => boolean } {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason ?? new Error('aborted'));
  if (callerSignal?.aborted) {
    onCallerAbort();
    return { signal: controller.signal, cleanup: () => undefined, callerAborted: () => true };
  }
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  return {
    signal: controller.signal,
    callerAborted: () => !!callerSignal?.aborted,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(coded('Hugging Face request timed out or was cancelled.', 'TIMEOUT'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(coded('Hugging Face request timed out or was cancelled.', 'TIMEOUT')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterSecondsFrom(headers: Headers): number | null {
  const ra = headers.get('retry-after');
  if (ra) {
    if (/^\d+$/.test(ra.trim())) return Number(ra.trim());
    const ts = Date.parse(ra);
    if (!Number.isNaN(ts)) return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
  }
  const rl = headers.get('ratelimit');
  const tm = rl ? /\bt=(\d+)/i.exec(rl) : null;
  return tm ? Number(tm[1]) : null;
}

// Node fetch wraps the socket error in TypeError.cause. Only retain known codes, never
// a provider's message, URL, headers, address or arbitrary strings from a custom fetch.
const transportCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL',
  'EADDRINUSE', 'EADDRNOTAVAIL', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EHOSTDOWN', 'EPIPE',
  'EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'ENOBUFS', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
function transportCode(error: unknown): string {
  for (let depth = 0; depth < 5 && error && typeof error === 'object'; depth++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && transportCodes.has(code)) return code;
    error = cause;
  }
  return 'UNKNOWN';
}

/** What one read says when it fails, in its own words. */
interface Words { renamed?: (location: string | null) => string | undefined; what: string; missing: string; refused: string; authRejected?: string; authForbidden?: string; tooLarge: string; notJson: string }

/** One GET of Hugging Face's API: no redirect followed (but the one `renamed` allows, once), one deadline covering headers and body, at most 8 MiB read, JSON. */
async function askHub(address: string, opts: HubOptions, w: Words): Promise<unknown> {
  let url = address;
  const baseOrigin = new URL(opts.hubBase ?? HUB_BASE).origin;
  const reqHeaders: Record<string, string> = { accept: 'application/json', 'user-agent': USER_AGENT };
  let authed = false;
  if (opts.authorization !== undefined) {
    const auth = opts.authorization.trim();
    if (!auth || hasControl(auth)) throw coded('The authorization header was not valid.', 'BAD_REQUEST');
    if (new URL(url).origin !== baseOrigin) throw coded('Hugging Face credentials are sent only to huggingface.co.', 'BAD_REQUEST');
    reqHeaders.authorization = auth;
    authed = true;
  }
  const ms = opts.timeoutMs ?? LIMIT_MS;
  const { signal, cleanup, callerAborted } = withDeadline(ms, opts.signal);
  const doFetch: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const maxRetries = opts.retry ? Math.max(0, Math.min(3, Math.floor(opts.retry.maxRetries ?? 1))) : 0;
  const maxRetryWaitMs = opts.retry?.maxRetryWaitMs ?? 5_000;
  const sleep = opts.retry?.sleep ?? abortableWait;
  let text: string;
  try {
    if (signal.aborted) throw coded(callerAborted() ? 'Hugging Face request timed out or was cancelled.' : `Hugging Face did not answer within ${Math.round(ms / 1000)} seconds. Nothing was read.`, callerAborted() ? 'TIMEOUT' : 'UNAVAILABLE');
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try { res = await doFetch(url, { redirect: 'manual', signal, headers: reqHeaders }); }
      catch (error) {
        if (callerAborted()) throw coded('Hugging Face request timed out or was cancelled.', 'TIMEOUT');
        if (signal.aborted) throw coded(`Hugging Face did not answer within ${Math.round(ms / 1000)} seconds. Nothing was read.`, 'UNAVAILABLE');
        if (attempt < maxRetries) {
          opts.retry?.onRetry?.();
          await sleep(Math.min(maxRetryWaitMs, 800 * (attempt + 1)), signal);
          continue;
        }
        const transport = transportCode(error);
        console.warn('[local/hub] Hugging Face transport failure', transport);
        throw coded('Hugging Face could not be reached (no network, or the site is down). Nothing was read.', 'UNAVAILABLE', { issues: ['Transport ' + transport] });
      }
      notifyMeta(opts, res);
      const refuse = async (message: string, code: string): Promise<never> => { await res.body?.cancel().catch(() => undefined); throw coded(message, code); };
      if (res.status === 429 && opts.retry) {
        const waitSec = retryAfterSecondsFrom(res.headers) ?? 2;
        const waitMs = Math.max(250, waitSec * 1000);
        await res.body?.cancel().catch(() => undefined);
        if (attempt < maxRetries && waitMs <= maxRetryWaitMs) {
          opts.retry.onRetry?.();
          await sleep(waitMs, signal);
          continue;
        }
        throw coded(`Hugging Face rate limit reached (429; retry after ~${waitSec}s).`, 'RATE_LIMITED');
      }
      if (res.status >= 500 && res.status <= 504 && opts.retry && attempt < maxRetries) {
        await res.body?.cancel().catch(() => undefined);
        opts.retry.onRetry?.();
        await sleep(Math.min(maxRetryWaitMs, 1000 * (attempt + 1)), signal);
        continue;
      }
      if (res.status === 404) await refuse(w.missing, 'NOT_FOUND');
      if (res.status === 401) await refuse(authed && w.authRejected ? w.authRejected : w.refused, 'PROVIDER_REFUSED');
      if (res.status === 403) await refuse(authed && w.authForbidden ? w.authForbidden : w.refused, 'PROVIDER_REFUSED');
      const renamed = res.status >= 300 && res.status < 400 && url === address ? w.renamed?.(res.headers.get('location')) : undefined;
      if (renamed) { await res.body?.cancel().catch(() => undefined); url = renamed; continue; }
      if (res.status >= 300 && res.status < 400) await refuse(`Hugging Face sent the request elsewhere (${res.status}). Lattice Aspect follows no redirect for ${w.what}; nothing was read.`, 'UNAVAILABLE');
      if (res.status !== 200) await refuse(`Hugging Face answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}. Nothing was read; try again later.`, 'UNAVAILABLE');
      const len = res.headers.get('content-length');
      if (len && /^\d+$/.test(len) && Number(len) > MAX_BYTES) await refuse(w.tooLarge, 'TOO_LARGE');
      text = (await readCapped(res, signal, ms, w.tooLarge)).toString('utf8');
      break;
    }
  } finally { cleanup(); }
  try { return JSON.parse(text); } catch { throw coded(w.notJson, 'UNAVAILABLE'); }
}

/** The repository's file list at a revision (main when none is given). Refuses a repository or revision that is not one
 * before anything is asked, so neither can change the address. */
export async function hubFiles(rawRepo: unknown, rawRevision?: unknown, opts: HubOptions = {}): Promise<HubListing> {
  const badRepo = repoProblem(rawRepo);
  if (badRepo) throw coded(badRepo, 'BAD_REQUEST');
  const badRev = revisionProblem(rawRevision);
  if (badRev) throw coded(badRev, 'BAD_REQUEST');
  const repo = (rawRepo as string).trim();
  const revision = typeof rawRevision === 'string' && rawRevision.trim() ? rawRevision.trim() : 'main';
  const base = opts.hubBase ?? HUB_BASE;
  const url = `${base}/api/models/${repo}${revision === 'main' ? '' : `/revision/${encodeURIComponent(revision)}`}?blobs=true`;
  // A repository renamed since (2026-12-26: three of the shipped recipes' had been within weeks): Hugging Face sends the old name's
  // list on to the new name's. Followed once, for a pinned commit only, to that same commit on the same site; the address is built
  // here, so all it takes from the answer is the new name.
  const renamed = (location: string | null): string | undefined => {
    if (!location || !/^[0-9a-f]{40}$/.test(revision)) return undefined;
    let to: URL;
    try { to = new URL(location, base); } catch { return undefined; }
    const name = /^\/api\/models\/([^/]+\/[^/]+)\/revision\/([0-9a-f]{40})$/.exec(to.pathname);
    return name && to.origin === new URL(base).origin && name[2] === revision && !repoProblem(name[1]) ? `${base}/api/models/${name[1]}/revision/${revision}?blobs=true` : undefined;
  };
  const raw = await askHub(url, opts, {
    renamed,
    what: 'a file list', missing: 'No repository of that name, or it is private.',
    refused: 'Hugging Face would not list it without a sign-in: the repository is private or gated, or does not exist. Lattice Aspect lists public repositories only.',
    authRejected: 'Hugging Face rejected your saved token (401). Re-enter or remove it under Local models › Models.',
    authForbidden: 'Hugging Face refused access to this repository (403). Accept its terms on Hugging Face with that account, and check that your fine-grained token allows reading gated or private repositories.',
    tooLarge: 'The repository\'s file list is larger than 8 MiB, more than Lattice Aspect reads.', notJson: 'Hugging Face answered with something that is not a file list (not JSON). Nothing was read.',
  });
  return listingFrom(raw, repo, revision, !!opts.includeExtra);
}

/** Internal whoami-v2 result: carries only { name, role } plus whether any classic or fine-grained permission can write. */
export interface HfWhoAmIResult extends HfAccountSummary {
  canWrite: boolean;
}

const WRITE_PERM = /(^|[.:_-])(write|manage|delete|admin|create|update|push)($|[.:_-])/i;

function listHasWritePerm(v: unknown): boolean {
  if (!Array.isArray(v)) return false;
  return v.some((p) => typeof p === 'string' && WRITE_PERM.test(p));
}

function tokenCanWrite(tok: Record<string, unknown> | undefined, role: HfTokenRole): boolean {
  if (role === 'write') return true;
  if (!tok) return false;
  if (tok.canWrite === true || listHasWritePerm(tok.permissions)) return true;
  const fg = isObj(tok.fineGrained) ? tok.fineGrained : undefined;
  if (!fg) return false;
  if (fg.canWrite === true || listHasWritePerm(fg.global) || listHasWritePerm(fg.permissions)) return true;
  if (Array.isArray(fg.scoped)) {
    for (const entry of fg.scoped) {
      if (isObj(entry) && (entry.canWrite === true || listHasWritePerm(entry.permissions))) return true;
    }
  }
  return false;
}

/** Verify a Hugging Face token with /api/whoami-v2 (no redirects, origin-bound). Returns ONLY name, role and write flag. */
export async function hubWhoAmI(authorization: string, opts: HubOptions = {}): Promise<HfWhoAmIResult> {
  const base = opts.hubBase ?? HUB_BASE;
  const raw = await askHub(`${base}/api/whoami-v2`, { ...opts, authorization }, {
    what: 'your Hugging Face account', missing: 'Hugging Face\'s account check did not answer (404). Nothing was read.',
    refused: 'Hugging Face rejected that token (401). Check that it was copied whole and has not been revoked.',
    authRejected: 'Hugging Face rejected that token (401). Check that it was copied whole and has not been revoked.',
    authForbidden: 'Hugging Face refused the token check (403).',
    tooLarge: 'Hugging Face\'s account answer was larger than 8 MiB.', notJson: 'Hugging Face answered with something that is not JSON. Nothing was read.',
  });
  if (!isObj(raw)) throw coded('Hugging Face\'s account answer had an unexpected shape.', 'UNAVAILABLE');
  const name = strOpt(raw.name, 120);
  if (!name) throw coded('Hugging Face\'s account answer did not include a user name.', 'UNAVAILABLE');
  const auth = isObj(raw.auth) ? raw.auth : undefined;
  const tok = auth && isObj(auth.accessToken) ? auth.accessToken : undefined;
  const rawRole = typeof tok?.role === 'string' ? tok.role : undefined;
  const role: HfTokenRole = rawRole === 'read' || rawRole === 'fineGrained' || rawRole === 'write' ? rawRole : 'other';
  return { name, role, canWrite: tokenCanWrite(tok, role) };
}

/** Read a response body up to cap bytes while staying connected to signal (cancels stalled streams on abort). */
export async function readCapped(res: Response, signal: AbortSignal, ms: number, tooLarge: string, cap = MAX_BYTES, stopAtCap = false): Promise<Buffer> {
  if (signal.aborted) {
    await res.body?.cancel().catch(() => undefined);
    throw coded(`Hugging Face did not finish its answer within ${Math.round(ms / 1000)} seconds. Nothing was read.`, 'UNAVAILABLE');
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let got = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(coded(`Hugging Face did not finish its answer within ${Math.round(ms / 1000)} seconds. Nothing was read.`, 'UNAVAILABLE'));
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>;
      try { step = await Promise.race([reader.read(), abortPromise]); }
      catch (err) {
        if ((err as { code?: string } | null)?.code === 'UNAVAILABLE') throw err;
        throw coded(signal.aborted ? `Hugging Face did not finish its answer within ${Math.round(ms / 1000)} seconds. Nothing was read.` : 'The connection to Hugging Face broke. Nothing was read.', 'UNAVAILABLE');
      }
      if (signal.aborted) {
        throw coded(`Hugging Face did not finish its answer within ${Math.round(ms / 1000)} seconds. Nothing was read.`, 'UNAVAILABLE');
      }
      if (step.done) break;
      if (got + step.value.byteLength > cap) {
        if (!stopAtCap) throw coded(tooLarge, 'TOO_LARGE');
        chunks.push(step.value.subarray(0, cap - got));
        got = cap;
        break;
      }
      got += step.value.byteLength;
      chunks.push(step.value);
    }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

function parseBaseModelFrom(raw: Record<string, unknown>): string | null {
  const card = isObj(raw.cardData) ? raw.cardData : undefined;
  const bm = card?.base_model;
  if (typeof bm === 'string' && bm.trim() && !hasControl(bm)) return bm.trim().slice(0, 200);
  if (Array.isArray(bm) && typeof bm[0] === 'string' && bm[0].trim() && !hasControl(bm[0])) return bm[0].trim().slice(0, 200);
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string' && !hasControl(t)) : [];
  const tagBase = tags.find((t) => t.startsWith('base_model:'))?.slice('base_model:'.length);
  return tagBase ? tagBase.replace(/^(adapter|finetune|quantized|merge):/, '').slice(0, 200) : null;
}

function parseSafetensorsFrom(v: unknown): HubListingExtra['safetensors'] {
  if (!isObj(v)) return null;
  const total = typeof v.total === 'number' && Number.isFinite(v.total) && v.total > 0 ? v.total : undefined;
  let parameters: Record<string, number> | undefined;
  if (isObj(v.parameters)) {
    parameters = {};
    for (const [k, val] of Object.entries(v.parameters)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0 && k.length <= 32 && !hasControl(k)) parameters[k] = val;
    }
    if (!Object.keys(parameters).length) parameters = undefined;
  }
  return total || parameters ? { ...(total ? { total } : {}), ...(parameters ? { parameters } : {}) } : null;
}

function extraFrom(raw: Record<string, unknown>): HubListingExtra {
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string' && t.length <= 100 && !hasControl(t)).slice(0, 100)
    : [];
  return {
    pipelineTag: strOpt(raw.pipeline_tag, 60),
    libraryName: strOpt(raw.library_name, 60),
    tags,
    baseModel: parseBaseModelFrom(raw),
    safetensors: parseSafetensorsFrom(raw.safetensors),
  };
}

/** The answer checked field by field. Throws a sentence when it is not a file list at all; leaves out entries that are not
 * files and counts them. When includeExtra is true, also returns non-GGUF metadata from the same capped JSON object. */
export function listingFrom(raw: unknown, repo: string, revision: string, includeExtra = false): HubListing {
  const shape = (what: string) => coded(`Hugging Face's answer is not a file list this version reads (${what}). Nothing was read.`, 'UNAVAILABLE');
  if (!isObj(raw)) throw shape('not an object');
  const sha = typeof raw.sha === 'string' && /^[0-9a-fA-F]{40}$/.test(raw.sha) ? raw.sha.toLowerCase() : undefined;
  if (!sha) throw shape('no 40-hex commit in sha');
  const gated = gatedOf(raw.gated);
  if (!Array.isArray(raw.siblings)) throw shape('no siblings list');
  const files: HubFile[] = [];
  let skipped = 0;
  for (const s of raw.siblings.slice(0, HUB_MAX_FILES)) {
    if (!isObj(s) || typeof s.rfilename !== 'string' || !s.rfilename || s.rfilename.length > 400 || hasControl(s.rfilename) || s.rfilename.includes('\\')) { skipped += 1; continue; }
    const lfs = isObj(s.lfs) ? s.lfs : undefined;
    files.push({ path: s.rfilename, bytes: size(lfs?.size) ?? size(s.size), sha256: sha256(lfs?.sha256) });
  }
  const stated = statedOf(raw.gguf);
  return {
    repo, revision, sha, gated, ...(raw.private === true ? { private: true } : {}), licence: licenceOf(raw), files, truncated: raw.siblings.length > HUB_MAX_FILES, skipped,
    ...(stated ? { stated } : {}),
    ...(includeExtra ? { extra: extraFrom(raw) } : {}),
  };
}

const gatedOf = (g: unknown): false | string => (g === false || g === undefined || g === null ? false : g === true ? 'yes' : typeof g === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(g) ? g : 'yes');
function licenceOf(raw: Record<string, unknown>): string | null {
  const card = isObj(raw.cardData) ? raw.cardData : undefined;
  const fromCard = typeof card?.license === 'string' ? card.license : undefined;
  const fromTag = Array.isArray(raw.tags) ? (raw.tags.find((t) => typeof t === 'string' && t.startsWith('license:')) as string | undefined)?.slice('license:'.length) : undefined;
  return [fromCard, fromTag].find((l): l is string => typeof l === 'string' && LICENCE.test(l)) ?? null;
}
/** Hugging Face's own reading of the GGUF files (its gguf field): the window, the parameter count, the architecture. */
function statedOf(g: unknown): HubStated | undefined {
  if (!isObj(g)) return undefined;
  const ctx = count(g.context_length), params = count(g.total), arch = word(g.architecture, /^[A-Za-z0-9_.-]{1,40}$/);
  const out: HubStated = { ...(ctx && ctx >= 256 && ctx <= 16_777_216 ? { contextTokens: ctx } : {}), ...(params && params > 0 ? { parameters: params } : {}), ...(arch ? { architecture: arch } : {}) };
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------------------------------- the search

/** Find GGUF repositories: one GET of the public model search with the term (none: the most downloaded or most recently
 * changed GGUF repositories). Refuses a term that is not one before anything is asked. */
export async function hubSearch(rawTerm: unknown, rawSort: unknown, opts: HubOptions & { now?: () => number; catalog?: ReadonlyMap<string, string>; task?: unknown } = {}): Promise<HubSearch> {
  const bad = termProblem(rawTerm);
  if (bad) throw coded(bad, 'BAD_REQUEST');
  const term = typeof rawTerm === 'string' ? rawTerm.trim() : '';
  const sort = sortFrom(rawSort);
  // the task filter (2026-11-24): one of the kinds offered, by name, never a value from the request
  const task = taskFrom(opts.task);
  // Public search stays strictly unauthenticated, even if a caller passes HubOptions carrying authorization.
  const { authorization: _neverSendOnSearch, ...pubOpts } = opts;
  void _neverSendOnSearch;
  const { task: _task, ...askOpts } = pubOpts;
  void _task;
  const raw = await askHub(searchAddress(askOpts.hubBase ?? HUB_BASE, term, sort, task), askOpts, {
    what: 'a search', missing: 'Hugging Face\'s model search did not answer where Lattice Aspect asks it (404). Nothing was read.',
    refused: 'Hugging Face refused the search without a sign-in. Lattice Aspect searches without one; nothing was read.',
    tooLarge: 'The search\'s answer is larger than 8 MiB, more than Lattice Aspect reads.', notJson: 'Hugging Face answered with something that is not a list of models (not JSON). Nothing was read.',
  });
  return { ...searchFrom(raw, term, sort, new Date(opts.now?.() ?? Date.now()).toISOString(), opts.catalog), ...(task !== 'all' ? { task } : {}) };
}

/** The search's answer checked field by field: a list of repositories; an entry that is not one is left out and counted,
 * and one Hugging Face files as another kind of model than a language model is left out and counted apart. */
export function searchFrom(raw: unknown, term: string, sort: HubSearch['sort'], at: string, catalog?: ReadonlyMap<string, string>): HubSearch {
  if (!Array.isArray(raw)) throw coded('Hugging Face\'s answer is not a list of models this version reads. Nothing was read.', 'UNAVAILABLE');
  const results: HubRepo[] = [];
  let skipped = 0, left = 0;
  for (const r of raw.slice(0, 100)) {
    const repo = isObj(r) ? (typeof r.id === 'string' ? r.id : typeof r.modelId === 'string' ? r.modelId : undefined) : undefined;
    if (!isObj(r) || !isRepoName(repo)) { skipped += 1; continue; }
    const task = word(r.pipeline_tag, /^[a-z0-9-]{1,60}$/);
    if (task && !LANGUAGE_TASKS.has(task)) { left += 1; continue; }
    const stated = statedOf(r.gguf);
    const updated = typeof r.lastModified === 'string' && !Number.isNaN(Date.parse(r.lastModified)) ? new Date(r.lastModified).toISOString() : null;
    const author = word(r.author, /^[A-Za-z0-9._-]{1,96}$/) ?? repo.slice(0, repo.indexOf('/'));
    const named = catalog?.get(repo.toLowerCase());
    results.push({
      repo, author, downloads: count(r.downloads), likes: count(r.likes), updatedAt: updated, licence: licenceOf(r), gated: gatedOf(r.gated),
      parameters: stated?.parameters ?? null, contextTokens: stated?.contextTokens ?? null, architecture: stated?.architecture ?? null, task, ...(named ? { catalog: named } : {}),
    });
  }
  return { term, sort, results, left, skipped, at };
}

// ---------------------------------------------------------------------------------------------------- pinned file & first-megabyte reads

/**
 * Fetch one pinned file at a 40-hex commit with strict host/redirect checks (at most 2 redirects exclusively to
 * huggingface.co, hf.co, or the test stand-in's own origin), a strict byte cap, and one deadline covering both headers
 * and body. Cancels response bodies on every early return. Never throws on network/HTTP failures.
 */
/** Hard ceiling on bytes fetchHubFile may ever read (8 MiB, matching askHub — P2). */
export const FETCH_HUB_FILE_MAX_BYTES = MAX_BYTES;

/** Matches shared/local-models.ts SEGMENT so GGUF/config names with spaces or parentheses are accepted (P1). */
const SAFE_HUB_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._()+ -]*$/;
function hubFilePathProblem(file: string): boolean {
  if (!file || file.length > 400 || hasControl(file) || file.includes('\\') || file.startsWith('/') || /^[A-Za-z]:/.test(file)) return true;
  const parts = file.split('/');
  for (const seg of parts) {
    if (!seg || seg.length > 200 || seg === '.' || seg === '..' || seg.includes('..') || / $|\.$/.test(seg) || !SAFE_HUB_SEGMENT.test(seg)) return true;
  }
  return false;
}

export async function fetchHubFile(repo: unknown, revision: unknown, filePath: unknown, opts: FetchHubFileOptions): Promise<FetchHubFileResult> {
  const file = typeof filePath === 'string' ? filePath : '';
  if (!isRepoName(repo) || !isCommit(revision) || hubFilePathProblem(file)) {
    return { ok: false, code: 'BAD_REQUEST', reason: 'The file to read was not a valid path of the repository at its commit.' };
  }
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0 || opts.maxBytes > FETCH_HUB_FILE_MAX_BYTES) {
    return { ok: false, code: 'BAD_REQUEST', reason: `Requested byte cap must be between 1 and ${Math.round(FETCH_HUB_FILE_MAX_BYTES / (1024 * 1024))} MiB.` };
  }
  const base = opts.hubBase ?? HUB_BASE, home = new URL(base).origin;
  const ms = opts.timeoutMs ?? LIMIT_MS;
  const { signal, cleanup, callerAborted } = withDeadline(ms, opts.signal);
  const doFetch: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  let url = hubFileAddress(base, repo, revision, file);
  const headers: Record<string, string> = { accept: opts.accept ?? '*/*', 'user-agent': USER_AGENT };
  if (opts.range) headers.range = opts.range;
  if (opts.authorization !== undefined) {
    const auth = opts.authorization.trim();
    if (!auth || hasControl(auth)) {
      cleanup();
      return { ok: false, code: 'BAD_REQUEST', reason: 'The authorization header was not valid.' };
    }
    if (new URL(url).origin !== home) {
      cleanup();
      return { ok: false, code: 'BAD_REQUEST', reason: 'Hugging Face credentials are sent only to huggingface.co.' };
    }
    headers.authorization = auth;
  }
  let crossedOrigin = false;
  const tooLargeMsg = opts.tooLargeMessage ?? `${file} exceeds the ${Math.round(opts.maxBytes / 1024)} KiB metadata cap.`;
  try {
    if (signal.aborted) {
      return { ok: false, code: 'TIMEOUT', reason: callerAborted() ? 'Request timed out or was cancelled' : `Hugging Face did not answer within ${Math.round(ms / 1000)} seconds` };
    }
    for (let hop = 0; ; hop += 1) {
      const hopHeaders = crossedOrigin ? stripSensitiveHubHeaders(headers) : headers;
      let res: Response;
      try { res = await doFetch(url, { redirect: 'manual', signal, headers: hopHeaders }); }
      catch {
        if (callerAborted()) return { ok: false, code: 'TIMEOUT', reason: 'Request timed out or was cancelled' };
        return { ok: false, code: signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE', reason: signal.aborted ? `Hugging Face did not answer within ${Math.round(ms / 1000)} seconds` : 'Hugging Face could not be reached' };
      }
      notifyMeta(opts, res);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get('location');
        let next: URL | undefined;
        try { next = loc ? new URL(loc, url) : undefined; } catch { next = undefined; }
        const allowedTestOrigin = !!opts.hubBase && !!next && !!opts.testRedirectOrigins?.includes(next.origin) && (next.hostname === '127.0.0.1' || next.hostname === 'localhost' || next.hostname === '[::1]');
        if (!next || hop + 1 >= MAX_HOPS || !(next.origin === home || allowedTestOrigin || (next.protocol === 'https:' && STORAGE_HOST.test(next.hostname)))) {
          return { ok: false, code: 'UNAVAILABLE', reason: 'Hugging Face sent the file somewhere Lattice Aspect does not follow', status: res.status };
        }
        if (next.origin !== home) crossedOrigin = true;
        url = next.toString();
        continue;
      }
      if (res.status === 404) { await res.body?.cancel().catch(() => undefined); return { ok: false, code: 'NOT_FOUND', reason: `Hugging Face answered 404 for the file`, status: 404 }; }
      if (res.status === 401 || res.status === 403) { await res.body?.cancel().catch(() => undefined); return { ok: false, code: 'PROVIDER_REFUSED', reason: `Hugging Face answered ${res.status} for the file`, status: res.status }; }
      if (res.status !== 200 && !(opts.range && res.status === 206)) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, code: 'UNAVAILABLE', reason: `Hugging Face answered ${res.status} for the file`, status: res.status };
      }
      if (!opts.stopAtCap) {
        const len = res.headers.get('content-length');
        if (len && /^\d+$/.test(len) && Number(len) > opts.maxBytes) {
          await res.body?.cancel().catch(() => undefined);
          return { ok: false, code: 'TOO_LARGE', reason: tooLargeMsg, status: res.status };
        }
      }
      let buf: Buffer;
      try {
        buf = await readCapped(res, signal, ms, tooLargeMsg, opts.maxBytes, !!opts.stopAtCap);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === 'TOO_LARGE') return { ok: false, code: 'TOO_LARGE', reason: (error as Error).message, status: res.status };
        if (callerAborted() || signal.aborted) return { ok: false, code: 'TIMEOUT', reason: (error as Error).message.replace(/ Nothing was read\.$/, ''), status: res.status };
        return { ok: false, code: 'UNAVAILABLE', reason: (error as Error).message.replace(/ Nothing was read\.$/, ''), status: res.status };
      }
      return { ok: true, data: buf, status: res.status };
    }
  } finally { cleanup(); }
}

/**
 * The first megabyte of one model file at the pinned commit, for its layer facts (the window it was made for, its layers,
 * KV heads and head sizes): a Range request, at most two redirects each to Hugging Face's own hosts over https, at most
 * HEADER_READ_BYTES read. Never throws: a failure is the answer's problem, in a sentence.
 */
export async function hubHeader(repo: unknown, revision: unknown, filePath: unknown, opts: HubOptions = {}): Promise<HubHeader> {
  const file = typeof filePath === 'string' ? filePath : '';
  const fail = (problem: string, readBytes = 0): HubHeader => ({ file, facts: null, problem, readBytes });
  if (!isRepoName(repo) || !isCommit(revision) || setPathProblem(file) || !/\.gguf$/i.test(file)) return fail('The file to read was not a GGUF file of the repository at its commit.');
  const got = await fetchHubFile(repo, revision, file, { ...opts, maxBytes: HEADER_READ_BYTES, stopAtCap: true, range: `bytes=0-${HEADER_READ_BYTES - 1}` });
  if (!got.ok) return got.code === 'PROVIDER_REFUSED' ? { ...fail(got.reason), refused: true } : got.code === 'TIMEOUT' ? { ...fail(got.reason), timedOut: true } : fail(got.reason);
  const parsed = parseGgufHeader(got.data, { cap: HEADER_READ_BYTES, fileName: file.slice(file.lastIndexOf('/') + 1), partial: true });
  if (parsed.kind === 'ok') return { file, facts: parsed.facts, readBytes: got.data.length };
  return fail(parsed.kind === 'bad' ? parsed.reason.replace(/\.$/, '') : 'Its layer facts were not in its first megabyte', got.data.length);
}

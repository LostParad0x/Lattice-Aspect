import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { coded } from '../lib/http.js';

/**
 * Large bodies over node:https (2026-11-22; docs/LOCAL-MODELS.md §10, docs/NETWORK.md). The model manager's download (a
 * file, a set's files, an engine's release files, the one-press setup's and Find a model's downloads: all of them go
 * through ModelLibrary.begin in server/local/models.ts) asks and saves through this, not through fetch.
 *
 * Why: on the owner's PC (a 1 Gbps fibre line, 2026-11-22) the same Hugging Face file in the same minute came at 98 MB/s
 * with curl and 102.6 MB/s through node:https on one connection, but at 7.5 MB/s through Node's built-in fetch (undici
 * 8.12.2 in Node 26.12.1), whether the body was written to a file or thrown away; every download through the app ran at 4
 * to 8 MB/s. The small reads (the Hub's file list and search, the 1 MiB header read, GitHub's release list, each capped at
 * a few MiB) stay on fetch.
 *
 * What it does, and nothing more: a GET with the headers given, each redirect handled here (at most maxRedirects, each
 * target given to checkRedirect first, which throws to refuse it, so the caller's allow-list is applied at every hop), a
 * time limit for the answer's headers across the whole chain, an AbortSignal, and the body saved to a file through
 * pipeline (so a slow disk holds the socket back) with an idle limit (no byte for that long ends it), a byte limit, and
 * each chunk shown to the caller (its checksum and progress). https only; plain http only when the caller allows it and
 * only to 127.0.0.1, [::1] or localhost (tests' stand-in servers). Never an address with a user name or password in it,
 * never a cookie or a sign-in, and no retry or parallel ranges: one connection already reaches the line's speed.
 */

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
/** How much the file stream holds while a write is in flight (written together, with writev). */
const WRITE_BUFFER = 4 * 1024 * 1024;
/** Idle watchdog polling cadence (avoids allocating/cancelling a timer on every 16 KiB socket chunk). */
const IDLE_POLL_MS = 250;
const noop = () => undefined;

/** Copy headers without credential-bearing entries (Authorization, Cookie, Proxy-Authorization), matched case-insensitively. */
export function stripSensitiveHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (!SENSITIVE_HEADERS.has(k.toLowerCase())) out[k] = v;
  return out;
}

/** Remove query and fragment from a URL so presigned download parameters are never retained in Answer.url or error text. */
export function redactUrl(raw: string): string {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}`; } catch { return raw.split(/[?#]/, 1)[0] ?? raw; }
}

/** Strip query/fragment substrings from any URL embedded inside a network error message (presigned URL hygiene). */
function redactErrorText(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (m) => redactUrl(m));
}

/** The answer's headers did not come within headersMs, or no byte came for idleMs. */
export class TransferTimeout extends Error {
  constructor(readonly reason: 'headers' | 'idle', readonly ms: number) {
    super(reason === 'headers' ? `no answer within ${Math.round(ms / 1000)} seconds` : `no data for ${Math.round(ms / 1000)} seconds`);
    this.name = 'TransferTimeout';
  }
}

/** One more chunk would have passed the byte limit; it was not written. */
export class TransferTooLarge extends Error {
  constructor(readonly limit: number) { super(`more than ${limit} bytes arrived`); this.name = 'TransferTooLarge'; }
}

/** The connection failed or broke (refused, a name not found, TLS, a reset, a cut before the end): the network's own
 * words, with no code, so a caller that treats a coded error as its own refusal (server/lib/http.ts coded) reads it as a
 * broken connection, as it read fetch's "fetch failed" and "terminated". The original error is its cause. */
export class TransferBroken extends Error {
  constructor(cause: unknown) { super(redactErrorText((cause as Error)?.message || String(cause)), { cause }); this.name = 'TransferBroken'; }
}

/** A network error as TransferBroken; a timeout, an abort, a refusal of ours or the caller's own error as it is. */
const broken = (error: unknown) => (error instanceof TransferTimeout || error instanceof TransferBroken || (error as Error)?.name === 'AbortError' ? error : new TransferBroken(error));

/** The signal's abort as an AbortError, whichever stream noticed it first (the socket it closed often does). */
const aborted = (signal: AbortSignal) => Object.assign(new Error('The operation was aborted.', { cause: signal.reason }), { name: 'AbortError' });

/** One answer: its status and headers, its body not yet read. */
export interface Answer {
  /** The address that answered (the last one, after any redirects). */
  url: string;
  /** True once any redirect hop left the starting URL's origin (sticky: never resets if a later hop bounces back). */
  crossedOrigin?: boolean;
  status: number;
  statusText: string;
  headers: Headers;
  body: http.IncomingMessage;
  /** Throw the body away and close its connection. */
  discard(): void;
}

export interface GetOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** At most this many redirects are followed (5). */
  maxRedirects?: number;
  /** Each redirect's target, before it is asked: throw to refuse it (the error reaches the caller as it is). */
  checkRedirect?: (next: string) => void;
  /** Every answer as it arrives, redirects included (to read a header a redirect carries). */
  onAnswer?: (a: Answer) => void;
  /** The answer's headers must come within this, counted from the first request across every redirect. */
  headersMs?: number;
  /** Plain HTTP to 127.0.0.1, [::1] or localhost: tests' stand-in servers only. */
  allowLoopbackHttp?: boolean;
}

/** The address as one this asks, or the sentence why not (the same words urlProblem in shared/local-models.ts uses). */
function refusal(u: URL, loopbackHttp: boolean): string | undefined {
  if (u.username || u.password) return 'The address holds a user name or password. Lattice Aspect never sends a sign-in with a download.';
  if (u.protocol === 'https:') return undefined;
  if (u.protocol === 'http:' && loopbackHttp && LOOPBACK.has(u.hostname)) return undefined;
  return 'Only https:// addresses are downloaded, so what arrives cannot be changed on the way.';
}

function headersOf(raw: string[]): Headers {
  const h = new Headers();
  for (let i = 0; i + 1 < raw.length; i += 2) { try { h.append(raw[i]!, raw[i + 1]!); } catch { /* a header the Fetch standard would not hold is left out */ } }
  return h;
}

/** One GET, no redirect followed. Resolves with the response once its headers are in. */
function ask(u: URL, headers: Record<string, string>, signal: AbortSignal | undefined, loopbackHttp: boolean, onRequest: (r: http.ClientRequest) => void): Promise<http.IncomingMessage> {
  const bad = refusal(u, loopbackHttp);
  if (bad) return Promise.reject(coded(bad, 'BAD_REQUEST'));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'GET', headers, ...(signal ? { signal } : {}) });
    onRequest(req);
    req.on('error', (error) => reject(broken(error)));
    req.once('response', (res) => {
      // from here an error reaches whoever reads the body (the stream consumer sees it ended or destroyed); never unhandled
      req.on('error', noop);
      res.on('error', noop);
      resolve(res);
    });
    req.end();
  });
}

function answerOf(url: string, res: http.IncomingMessage, crossedOrigin: boolean): Answer {
  return { url: redactUrl(url), crossedOrigin, status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: headersOf(res.rawHeaders), body: res, discard: () => { res.destroy(); } };
}

/**
 * A GET of `start`, following redirects: at most maxRedirects, each target given to checkRedirect before it is asked.
 * Non-sensitive headers (such as Range, If-Range, Accept, User-Agent) go with every request; credential-bearing headers
 * (Authorization, Cookie, Proxy-Authorization) are stripped permanently as soon as a redirect crosses origin so credentials
 * are never forwarded to storage CDNs or bounced back across origins. Resolves with the first answer that is not a
 * redirect, its body not yet read, and with any presigned query/fragment stripped from Answer.url.
 */
export async function getFollowing(start: string, o: GetOptions = {}): Promise<Answer> {
  const max = o.maxRedirects ?? 5, headers = o.headers ?? {};
  const startUrl = new URL(start);
  const startOrigin = startUrl.origin;
  let url = start, current: http.ClientRequest | undefined, late: TransferTimeout | undefined, crossedOrigin = false;
  const timer = o.headersMs ? setTimeout(() => { late = new TransferTimeout('headers', o.headersMs!); current?.destroy(late); }, o.headersMs) : undefined;
  try {
    for (let hop = 0; ; hop += 1) {
      if (late) throw late;
      const target = new URL(url);
      if (target.origin !== startOrigin) crossedOrigin = true;
      const hopHeaders = crossedOrigin ? stripSensitiveHeaders(headers) : headers;
      const a = answerOf(url, await ask(target, hopHeaders, o.signal, !!o.allowLoopbackHttp, (r) => { current = r; }), crossedOrigin);
      try { o.onAnswer?.(a); } catch (error) { a.discard(); throw error; }
      if (!REDIRECTS.has(a.status)) return a;
      const location = a.headers.get('location');
      a.discard();
      if (!location) throw coded(`The server answered ${a.status} without saying where to go. Nothing was downloaded.`, 'UNAVAILABLE');
      if (hop + 1 > max) throw coded(`The server sent the download on more than ${max} times. Nothing was downloaded.`, 'UNAVAILABLE');
      const next = new URL(location, url);
      if (next.origin !== startOrigin) crossedOrigin = true;
      url = next.toString();
      o.checkRedirect?.(url);
    }
  } catch (error) {
    throw late ?? (o.signal?.aborted ? aborted(o.signal) : error);
  } finally { clearTimeout(timer); }
}

export interface SaveOptions {
  file: string;
  /** Add to the end of the file (a resume); otherwise it is written from its start. */
  append: boolean;
  signal?: AbortSignal;
  /** No byte for this long ends it with TransferTimeout('idle'). Counted from the start; a slow disk counts too. */
  idleMs?: number;
  /** At most this many bytes: a chunk that would pass it is not written, and it ends with TransferTooLarge. */
  limit?: number;
  /** Each chunk as it arrives, before it is written (its checksum, its progress). */
  onData?: (chunk: Buffer) => void;
  /** Once the file stream is made: a way to read how many bytes it has written so far (a download's speed counts those). */
  onOpen?: (written: () => number) => void;
}

/** Save an answer's body to a file. Direct socket→file backpressure (no 16 KiB Transform or per-chunk setTimeout churn;
 * 250 ms interval idle watchdog) so single-stream downloads run near disk/hash speed while keeping every error, limit,
 * abort and partial-file guarantee intact. */
export async function saveBody(a: Answer, o: SaveOptions): Promise<number> {
  let got = 0, lastAt = Date.now(), idle: TransferTimeout | undefined, own: unknown, disk: unknown, netErr: unknown, settled = false;
  const out = fs.createWriteStream(o.file, { flags: o.append ? 'a' : 'w', highWaterMark: WRITE_BUFFER });
  o.onOpen?.(() => out.bytesWritten);
  let wd: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const done = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (wd) clearInterval(wd);
        o.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const fail = (err: unknown) => {
        if (settled) return;
        a.body.destroy();
        out.destroy();
        done(err);
      };
      const onAbort = () => fail(aborted(o.signal!));
      if (o.signal?.aborted) { onAbort(); return; }
      o.signal?.addEventListener('abort', onAbort, { once: true });
      if (o.idleMs) {
        const poll = Math.min(IDLE_POLL_MS, Math.max(25, Math.floor(o.idleMs / 4)));
        wd = setInterval(() => {
          if (Date.now() - lastAt >= o.idleMs!) {
            idle = new TransferTimeout('idle', o.idleMs!);
            fail(idle);
          }
        }, poll);
        wd.unref?.();
      }
      out.on('error', (error) => { if (!a.body.destroyed && !settled) disk ??= error; fail(disk ?? error); });
      a.body.on('error', (error) => { netErr ??= error; fail(error); });
      a.body.on('aborted', () => { netErr ??= new Error('socket hang up'); fail(netErr); });
      a.body.on('close', () => { if (!a.body.complete && !settled) { netErr ??= new Error('stream closed early'); fail(netErr); } });
      a.body.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (o.limit !== undefined && got + chunk.length > o.limit) {
          own = new TransferTooLarge(o.limit);
          fail(own);
          return;
        }
        got += chunk.length;
        lastAt = Date.now();
        try { o.onData?.(chunk); } catch (error) { own = error; fail(error); return; }
        if (!out.write(chunk)) {
          a.body.pause();
          out.once('drain', () => { if (!settled) a.body.resume(); });
        }
      });
      a.body.once('end', () => {
        if (settled) return;
        if (!a.body.complete) { netErr ??= new Error('stream ended early'); fail(netErr); return; }
        out.end();
      });
      out.once('finish', () => done());
    });
  } catch (error) {
    throw idle ?? own ?? disk ?? (o.signal?.aborted ? aborted(o.signal) : broken(netErr ?? error));
  } finally {
    if (wd) clearInterval(wd);
    a.body.destroy();
    if (!out.closed) await new Promise<void>((r) => { out.once('close', () => r()); out.destroy(); });
  }
  return got;
}

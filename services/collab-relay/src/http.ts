import http from 'node:http';
import type { RelayConfig } from './config.js';
import { effective, type GrantClaims, type GrantStore } from './grants.js';
import type { Logger } from './log.js';
import type { Metrics } from './metrics.js';
import { RateLimiter } from './ratelimit.js';
import { clientKey } from './net-addr.js';
import { handleHash, type RecordStore } from './records.js';
import { turnOffer } from './turn.js';
import { forwardedClient, proxyWatch } from './ws-front.js';

/**
 * The rendezvous API on Node's own http module, behind the TLS proxy:
 *   GET    /healthz                    the process is up
 *   GET    /readyz                     the relay listens and the state folder can be written
 *   PUT    /v1/records/<handle>        store an opaque blob (needs a grant)
 *   GET    /v1/records/<handle>        read it back (the handle is the capability; no grant)
 *   DELETE /v1/records/<handle>        delete it (needs the grant that wrote it)
 *   POST   /v1/turn-credentials        short-lived coturn credentials (needs a grant)
 * There is no listing endpoint, on purpose: a record can be found only by someone who already knows its handle.
 *
 * Every body is small and bounded, every request is rate limited by client address and every grant-bearing one by grant
 * as well, and nothing a request carries (the token, the handle, the blob) is written to the log: a request is logged by
 * its route template, its status and, for records, the first eight hex digits of the handle's hash.
 */
export interface ApiOptions {
  config: RelayConfig;
  grants: GrantStore;
  records: RecordStore;
  log: Logger;
  metrics: Metrics;
  ready: () => { relay: boolean; state: boolean; grants: boolean };
  now?: () => number;
}

/** Sockets the API holds open at once (behind Caddy, which pools its connections, far more than it uses). */
export const API_MAX_CONNECTIONS = 1024;

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const B64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) { super(code); }
}

export function createApi(opts: ApiOptions): http.Server {
  const { config, grants, records, log, metrics } = opts;
  const now = opts.now ?? Date.now;
  const limiter = new RateLimiter({ now });
  const requests = metrics.counter('http_requests_total', 'Rendezvous API requests, by route and status');
  const limited = metrics.counter('http_rate_limited_total', 'Requests refused by a rate limit, by scope');
  const recordsWritten = metrics.counter('records_written_total', 'Records stored or replaced');
  const turnIssued = metrics.counter('turn_credentials_issued_total', 'TURN credentials issued');
  const handleRe = new RegExp(`^[A-Za-z0-9_-]{${config.recordHandleMinLength},128}$`);
  const putBodyMax = Math.ceil(config.recordMaxBytes / 3) * 4 + 256;

  // the proxy appends the address it saw (anything to its left was written by the client and proves nothing), and the
  // header is believed only from a proxy in RELAY_TRUSTED_PROXIES: a client that reaches this port around the proxy
  // cannot name an address of its choosing. An IPv6 client is limited by its /64, as the relay limits it
  const watch = proxyWatch(metrics, log, 'api');
  const clientAddress = (req: http.IncomingMessage) => clientKey(forwardedClient(req, config.trustProxy, config.trustedProxies, watch));

  const authenticate = (req: http.IncomingMessage): GrantClaims => {
    const h = req.headers.authorization;
    const m = typeof h === 'string' ? /^Bearer ([^\s]+)$/.exec(h) : null;
    if (!m) throw new HttpError(401, 'unauthorized', { reason: 'missing' });
    const r = grants.verify(m[1]);
    // the revocation list cannot be read: refuse every grant (fail closed) and say it is the service, not the token
    if (!r.ok && r.reason === 'unavailable') throw new HttpError(503, 'revocations-unreadable');
    if (!r.ok) throw new HttpError(401, 'unauthorized', { reason: r.reason });
    if (!limiter.take(`g:${r.grant.id}`, effective(r.grant, 'rate', config.ratePerGrantPerMinute))) { limited({ scope: 'grant' }); throw new HttpError(429, 'rate-limited', { scope: 'grant' }); }
    return r.grant;
  };

  const readBody = (req: http.IncomingMessage, max: number) => new Promise<Buffer>((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > max) { reject(new HttpError(413, 'too-large')); return; }
    const chunks: Buffer[] = [];
    let size = 0, failed = false;
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > max) { failed = true; reject(new HttpError(413, 'too-large')); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!failed) { failed = true; reject(e); } });
  });

  const parseJson = (body: Buffer): Record<string, unknown> => {
    let v: unknown;
    try { v = JSON.parse(body.toString('utf8')); } catch { throw new HttpError(400, 'malformed-json'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'malformed-json');
    return v as Record<string, unknown>;
  };

  async function route(req: http.IncomingMessage, ctx: { route: string; fields: Record<string, unknown> }): Promise<[number, unknown]> {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    const method = req.method ?? 'GET';
    const p = url.pathname;

    if (p === '/healthz') { ctx.route = '/healthz'; if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method-not-allowed'); return [200, { ok: true }]; }
    if (p === '/readyz') {
      ctx.route = '/readyz';
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method-not-allowed');
      const checks = opts.ready();
      const ok = checks.relay && checks.state && checks.grants;
      return [ok ? 200 : 503, { ok, checks }];
    }

    if (!limiter.take(`a:${clientAddress(req)}`, config.ratePerAddressPerMinute)) { limited({ scope: 'address' }); throw new HttpError(429, 'rate-limited', { scope: 'address' }); }

    if (p === '/v1/turn-credentials') {
      ctx.route = '/v1/turn-credentials';
      if (method !== 'POST') throw new HttpError(405, 'method-not-allowed');
      const grant = authenticate(req);
      ctx.fields.grantId = grant.id;
      await readBody(req, 1024);
      if (!config.turnSecret) throw new HttpError(404, 'turn-not-configured');
      // credentials are minted per period anyway (src/turn.ts); asking again and again only costs the service
      if (!limiter.take(`t:${grant.id}`, config.turnRequestsPerGrantPerMinute)) { limited({ scope: 'turn' }); throw new HttpError(429, 'rate-limited', { scope: 'turn' }); }
      turnIssued();
      return [200, turnOffer({ secret: config.turnSecret, turnUrls: config.turnUrls, stunUrls: config.stunUrls, ttlSeconds: config.turnTtlSeconds, grantId: grant.id, grantExpiresAt: grant.exp, nowSeconds: Math.floor(now() / 1000) })];
    }

    if (p.startsWith('/v1/records/')) {
      ctx.route = '/v1/records/:handle';
      const handle = p.slice('/v1/records/'.length);
      if (!handleRe.test(handle)) throw new HttpError(400, 'bad-handle', { minLength: config.recordHandleMinLength });
      ctx.fields.record = handleHash(handle).slice(0, 8);
      if (method === 'GET' || method === 'HEAD') {
        // a revoked grant's records are gone from the moment of revocation, before the sweep deletes the files. The
        // writer is checked in the in-memory index before the file is read, so a revoked record answers as fast as a
        // missing one and timing cannot tell them apart
        const r = await records.get(handle, (writer) => grants.isRevoked(writer));
        if (!r) throw new HttpError(404, 'not-found');
        return [200, { blob: r.blob.toString('base64'), expiresAt: new Date(r.expiresAt).toISOString() }];
      }
      if (method === 'PUT') {
        const grant = authenticate(req);
        ctx.fields.grantId = grant.id;
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'json-required');
        const body = parseJson(await readBody(req, putBodyMax));
        const ttl = body.ttlSeconds, blob = body.blob;
        if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 1) throw new HttpError(400, 'bad-ttl');
        if (typeof blob !== 'string' || !blob.length || !B64.test(blob)) throw new HttpError(400, 'bad-blob');
        const bytes = Buffer.from(blob.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        if (!bytes.length) throw new HttpError(400, 'bad-blob');
        if (bytes.length > config.recordMaxBytes) throw new HttpError(413, 'too-large', { maxBytes: config.recordMaxBytes });
        const ttlSeconds = Math.min(ttl, config.recordMaxTtlSeconds);
        const result = await records.put(handle, grant.id, bytes, ttlSeconds, { perWriter: effective(grant, 'records', config.recordsPerGrant), total: config.recordsTotal });
        if (result === 'taken') throw new HttpError(409, 'handle-taken');
        if (result === 'grant-full') throw new HttpError(403, 'grant-record-quota', { max: effective(grant, 'records', config.recordsPerGrant) });
        if (result === 'store-full') throw new HttpError(507, 'store-full');
        recordsWritten();
        return [result === 'stored' ? 201 : 200, { ttlSeconds, expiresAt: new Date(now() + ttlSeconds * 1000).toISOString() }];
      }
      if (method === 'DELETE') {
        const grant = authenticate(req);
        ctx.fields.grantId = grant.id;
        // a record written by another grant answers as a missing one would, so a grant cannot probe for handles
        if (!(await records.delete(handle, grant.id))) throw new HttpError(404, 'not-found');
        return [204, undefined];
      }
      throw new HttpError(405, 'method-not-allowed');
    }

    throw new HttpError(404, 'not-found');
  }

  const server = http.createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, (req, res) => {
    const started = now();
    const ctx = { route: 'other', fields: {} as Record<string, unknown> };
    const finish = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      requests({ route: ctx.route, status: String(status) });
      log.info('request', { method: req.method, route: ctx.route, status, ms: now() - started, ...ctx.fields });
      if (res.headersSent) return;
      if (status === 204 || body === undefined) { res.writeHead(status, { ...JSON_HEADERS, ...extraHeaders }); res.end(); return; }
      res.writeHead(status, { ...JSON_HEADERS, ...extraHeaders });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    };
    route(req, ctx).then(([status, body]) => finish(status, body), (error: unknown) => {
      if (error instanceof HttpError) {
        finish(error.status, { error: error.code, ...error.extra }, error.status === 429 ? { 'retry-after': '10' } : {});
        // a refused body is not read to its end: close the connection rather than keep it for another request
        if (error.status === 413) req.socket.destroySoon?.();
        return;
      }
      log.error('request failed', { route: ctx.route, error });
      finish(500, { error: 'internal' });
    });
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  // third fix pass: Node checks the two timeouts above only every connectionsCheckingInterval (30 s by default), which
  // let a slow request hold its socket and its 8 KiB of headers for up to 35 s; and the sockets open at once are capped
  server.maxConnections = API_MAX_CONNECTIONS;
  // a request Node cannot parse never reaches the handler: answer it here, close that connection, keep serving others
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : '400 Bad Request';
    requests({ route: 'unparsed', status: status.slice(0, 3) });
    if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); else socket.destroy();
  });
  return server;
}

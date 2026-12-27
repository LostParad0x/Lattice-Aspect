import { Resolver } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { isPublicAddress } from '../mcp-gateway/event-webhook.js';
import { urlPathSecrets } from '../agents/managed/mcp-servers.js';

const FRAME_BYTES = 16 * 1024, SESSION_BYTES = 256 * 1024;
const VERSION = '2025-11-25';
const VERSIONS = new Set([VERSION, '2025-06-18', '2025-03-26']);
export class WatcherMcpFailure extends Error {
  constructor(message: string, readonly terminal: boolean) { super(message); }
}
const frameLimit = () => new WatcherMcpFailure('An MCP frame exceeded 16 KiB.', true);
const protocolError = () => new WatcherMcpFailure('The MCP server did not complete the resource subscription.', false);
type Packet = { jsonrpc?: unknown; id?: unknown; result?: { protocolVersion?: unknown; capabilities?: { resources?: { subscribe?: unknown } } }; method?: unknown; params?: { uri?: unknown } };
type Address = { address: string; family: number };

export function watcherMcpUrl(raw: string): URL | undefined {
  if (raw.length > 2048 || /[?#]/.test(raw)) return;
  try {
    const url = new URL(raw), host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol === 'https:' && !url.username && !url.password && !urlPathSecrets(url).length && !/%/.test(url.pathname)
      && (isIP(host) ? isPublicAddress(host) : host.includes('.') && !host.endsWith('.localhost'))) return url;
  } catch { /* unsupported endpoint */ }
}

async function resolvePublic(host: string, signal: AbortSignal): Promise<Address[]> {
  signal.throwIfAborted();
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  const abort = () => resolver.cancel();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const ips = await Promise.all([4, 6].map(async family => {
      try {
        const found = family === 4 ? await resolver.resolve4(host) : await resolver.resolve6(host);
        return found.map(address => ({ address, family }));
      } catch (err) {
        if (['ENODATA', 'ENOTFOUND'].includes((err as NodeJS.ErrnoException).code ?? '')) return [];
        throw err;
      }
    }));
    return ips.flat();
  } finally { signal.removeEventListener('abort', abort); }
}

function packet(text: string): Packet {
  const v = JSON.parse(text) as Packet;
  if (!v || Array.isArray(v) || v.jsonrpc !== '2.0') throw protocolError();
  return v;
}

async function* frames(res: IncomingMessage, charge: (size: number) => void): AsyncGenerator<Packet> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Buffer[] = [], size = 0, previousTerminated = false, skipLf = false;
  const finish = () => {
    const data = decoder.decode(Buffer.concat(parts, size)).split(/\r\n|\r|\n/).flatMap(line =>
      line.startsWith('data:') ? [line.slice(5).replace(/^ /, '')] : []);
    parts = []; size = 0;
    return data.length ? packet(data.join('\n')) : undefined;
  };
  for await (const chunk of res) {
    const b: Buffer = chunk;
    charge(b.length);
    let start = 0;
    for (let i = 0; i < b.length; i++) {
      const byte = b[i];
      if (skipLf) { skipLf = false; if (byte === 10) { if (start === i) start++; continue; } }
      if (byte !== 10 && byte !== 13) { previousTerminated = false; continue; }
      const part = b.subarray(start, i + 1);
      size += part.length;
      if (size > FRAME_BYTES) throw frameLimit();
      parts.push(part);
      start = i + 1;
      skipLf = byte === 13;
      if (previousTerminated) { const p = finish(); if (p) yield p; }
      previousTerminated = true;
    }
    if (start < b.length) {
      size += b.length - start;
      if (size > FRAME_BYTES) throw frameLimit();
      parts.push(b.subarray(start));
    }
  }
}

async function responsePacket(res: IncomingMessage, charge: (size: number) => void, id: number): Promise<Packet> {
  const type = contentType(res);
  if (type === 'text/event-stream') {
    for await (const p of frames(res, charge)) if (p.id === id) return p;
    throw protocolError();
  }
  if (type !== 'application/json') throw protocolError();
  const parts: Buffer[] = []; let size = 0;
  for await (const chunk of res) {
    charge(chunk.length);
    size += chunk.length;
    if (size > FRAME_BYTES) throw frameLimit();
    parts.push(chunk);
  }
  const p = packet(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size)));
  if (p.id !== id) throw protocolError();
  return p;
}

const contentType = (res: IncomingMessage) => res.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();

export interface WatcherMcpRun {
  url: URL;
  resource: string;
  signal: AbortSignal;
  ready(): void;
  updated(): void;
}
interface TransportDeps {
  resolve?: typeof resolvePublic;
  request?: typeof httpsRequest;
}

/** One bounded Streamable HTTP session. The only server message with an effect is the exact selected resource update. */
export async function runWatcherMcp(run: WatcherMcpRun, deps: TransportDeps = {}): Promise<void> {
  const { url, resource } = run;
  const local = new AbortController(), signal = AbortSignal.any([run.signal, local.signal]);
  const charge = (size: number) => { received += size; if (received > SESSION_BYTES) throw new WatcherMcpFailure('The MCP connection reached its 256 KiB traffic limit.', true); };
  let received = 0, version = VERSION, session: string | undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const setup = setTimeout(() => local.abort(), 10_000);
  setup.unref?.();
  try {
    const addresses = await (deps.resolve ?? resolvePublic)(host, signal);
    if (!addresses.length) throw new WatcherMcpFailure('No DNS address was available for the MCP endpoint.', false);
    if (addresses.length > 64 || addresses.some(a => isIP(a.address) !== a.family || !isPublicAddress(a.address))) throw new WatcherMcpFailure('The MCP endpoint did not resolve to an eligible public address.', true);
    const pinned = addresses[0]!;
    const open = (method: 'POST' | 'GET', payload?: Record<string, unknown>) => new Promise<IncomingMessage>((resolve, reject) => {
      signal.throwIfAborted();
      const body = payload && Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...payload }));
      const headers: RequestOptions['headers'] = {
        accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream', 'accept-encoding': 'identity',
        ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
        ...(!payload || payload.method !== 'initialize' ? { 'mcp-protocol-version': version } : {}),
        ...(session ? { 'mcp-session-id': session } : {}),
      };
      const options: RequestOptions & { autoSelectFamily: false } = {
        method, signal, agent: false, rejectUnauthorized: true, autoSelectFamily: false, maxHeaderSize: 8192, headers,
        lookup: (_name, _options, cb) => cb(null, pinned.address, pinned.family),
      };
      const req = (deps.request ?? httpsRequest)(url, options, res => {
        res.on('error', reject);
        if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300 && (!res.headers['content-encoding'] || res.headers['content-encoding'] === 'identity')) resolve(res);
        else {
          res.destroy();
          if (res.statusCode === 401 || res.statusCode === 403) reject(new WatcherMcpFailure('This MCP endpoint requires credentials or sign-in. Choose a credential-free connection.', true));
          else if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) reject(new WatcherMcpFailure('The MCP endpoint redirected. Select its approved HTTPS endpoint directly.', true));
          else reject(protocolError());
        }
      });
      req.once('error', reject);
      req.end(body);
    });
    const init = await open('POST', { id: 1, method: 'initialize', params: { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'Lattice Aspect Watcher', version: '1' } } });
    const sessionHeader = init.headers['mcp-session-id'];
    if (sessionHeader !== undefined && (typeof sessionHeader !== 'string' || !/^[!-~]{1,256}$/.test(sessionHeader))) { init.destroy(); throw protocolError(); }
    session = sessionHeader;
    const hello = (await responsePacket(init, charge, 1)).result;
    if (typeof hello?.protocolVersion !== 'string' || !VERSIONS.has(hello.protocolVersion) || hello.capabilities?.resources?.subscribe !== true) throw protocolError();
    version = hello.protocolVersion;
    const initialized = await open('POST', { method: 'notifications/initialized' });
    const accepted = initialized.statusCode === 202;
    initialized.destroy();
    if (!accepted) throw protocolError();
    const ack = await responsePacket(await open('POST', { id: 2, method: 'resources/subscribe', params: { uri: resource } }), charge, 2);
    if (!ack.result || typeof ack.result !== 'object' || Array.isArray(ack.result)) throw protocolError();
    const stream = await open('GET');
    if (contentType(stream) !== 'text/event-stream') throw protocolError();
    clearTimeout(setup);
    run.ready();
    for await (const p of frames(stream, charge)) {
      if (p.id === undefined && p.method === 'notifications/resources/updated' && p.params?.uri === resource) run.updated();
    }
  } catch (error) {
    if (local.signal.aborted && !run.signal.aborted) throw new WatcherMcpFailure('The MCP setup timed out.', false);
    throw error;
  } finally { clearTimeout(setup); local.abort(); }
}

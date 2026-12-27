import fs from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { z } from 'zod/v4';
import { GatewayError } from './security.js';
import { eventFilters, messageObservation } from './event-definition.js';
import { issueEventRecord } from './issue-event-definition.js';
import { DELIVERY_PROOF_ROUTE, deliveryNonce, deliveryProof, sameProof } from '../lib/delivery-proof.js';

export function backendOrigin(value: string): string {
  // Literal IPv4 only: no DNS resolution, URL credentials, remote door, path, redirect, or client-selected URL.
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value)) throw new Error('Backend must be http://127.0.0.1:<local-service-port>.');
  const url = new URL(value);
  if (!url.port || Number(url.port) > 65535) throw new Error('Invalid backend port.');
  return url.origin;
}

export const DELIVERY = '/api/platform/mcp/messages' as const;
export const ORCHESTRATE = '/api/platform/mcp/orchestrate' as const;
export const TEAMS = '/api/platform/mcp/teams' as const;
/** Hermes's voice profile acting through a voice call's open job (server/platform/mcp-access.ts). */
export const VOICE_ACTIONS = '/api/platform/mcp/voice/actions' as const;
export const PROPOSALS = '/api/platform/mcp/workspace-proposals' as const;
/** The owner's notes (upgrade plan 2.3b, server/platform/mcp-vault.ts): POSTs that only read, with the caller in the body
 * and the service's delivery key, which since 2026-11-10 (security review H2) a GET of the read allow-list carries too. */
export const VAULT_SEARCH = '/api/platform/mcp/vault/search' as const;
export const VAULT_READ = '/api/platform/mcp/vault/read' as const;
export const VAULT_LIST = '/api/platform/mcp/vault/list' as const;
/** Issues and Releases (package D, server/platform/mcp-issues.ts): the two tools, POSTs with the caller in the body. */
export const ISSUES_READ = '/api/platform/mcp/issues/read' as const;
export const ISSUES_WRITE = '/api/platform/mcp/issues/write' as const;
const WRITES: readonly string[] = [DELIVERY, ORCHESTRATE, TEAMS, VOICE_ACTIONS, PROPOSALS, VAULT_SEARCH, VAULT_READ, VAULT_LIST, ISSUES_READ, ISSUES_WRITE];
const MEMBERS = /^\/api\/platform\/mcp\/teams\/[a-f0-9]{32}\/members$/;
const MANAGED_MESSAGE = /^\/api\/platform\/mcp\/managed\/[a-f0-9]{32}\/messages$/;
export const members = (teamId: string) => `/api/platform/mcp/teams/${teamId}/members` as `/api/platform/mcp/teams/${string}/members`;
export const managedMessage = (id: string) => `/api/platform/mcp/managed/${id}/messages` as `/api/platform/mcp/managed/${string}/messages`;
/** The health route asked to carry the owner's Health list as well (upgrade plan 1.7): one read, as before; reading it
 * runs no check, and a service from before the list ignores the query. */
export const HEALTH_WITH_CHECKS = '/api/health?checks=1' as const;
export const ENDPOINTS =['/api/health', HEALTH_WITH_CHECKS, '/api/agents', '/api/teams', '/api/orchestration/usage', '/api/activity/feed'] as const;
function allowedEndpoint(endpoint: string): boolean {
  return (ENDPOINTS as readonly string[]).includes(endpoint) || /^\/api\/teams\/[a-f0-9]{32}$/.test(endpoint) || /^\/api\/activity\/feed\?window=\d{1,4}&limit=\d{1,2}$/.test(endpoint)
    || /^\/api\/platform\/mcp\/conversations\?offset=\d{1,5}&limit=\d{1,2}&archived=[01]$/.test(endpoint) || /^\/api\/platform\/mcp\/conversations\/[a-f0-9]{32}\/messages\?limit=\d{1,3}(?:&after=\d{1,9})?(?:&before=\d{1,9})?$/.test(endpoint);
}

/** The internal stream's heartbeat (Herdr H3): the service's feed position while nothing was queued for this stream. */
export const streamHeartbeat = z.object({ heartbeat: z.literal(true), epoch: z.string().uuid(), head: z.number().int().nonnegative().safe() }).strict();
export type StreamHeartbeat = z.infer<typeof streamHeartbeat>;
/** 45 s without a line, three missed heartbeats, is a dead stream. */
export const STREAM_SILENCE_MS = 45_000;
/** The stream stayed silent past its limit: the gateway resumes from its checkpoint at once. */
export class StreamSilent extends Error { constructor() { super('The event stream was silent past its limit.'); } }

/** Per-request direct socket: no global fetch dispatcher or proxy-configured global HTTP agent. */
const directFetch: typeof fetch = (input, init) => new Promise<Response>((resolve, reject) => {
  // GET for reads; POST only for the gateway's write routes (Backend.send), with its JSON body and delivery key
  const post = init?.method === 'POST', headers: Record<string, string> = { Accept: 'application/json' };
  for (const [k, v] of new Headers(init?.headers).entries()) if ((post && k === 'content-type') || k === 'x-agentic-os-mcp-delivery' || k === 'x-agentic-os-mcp-client' || k === 'x-agentic-os-mcp-tool') headers[k] = v;
  const req = request(String(input), { method: post ? 'POST' : 'GET', agent: false, headers, signal: init?.signal ?? undefined }, res => {
    try {
      const headers = new Headers();
      for (const name of ['content-type', 'content-length']) {
        const value = res.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const status = res.statusCode ?? 502;
      const noBody = status === 204 || status === 205 || status === 304;
      const body = noBody ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>;
      if (noBody) res.destroy();
      resolve(new Response(body, { status, headers }));
    } catch (error) { res.destroy(); reject(error); }
  });
  req.once('error', reject); req.end(post && typeof init?.body === 'string' ? init.body : undefined);
});

/** Whom a read is for (upgrade plan 4b.5): the client the gateway authenticated, and the tool it called. */
export interface ReadFor { client: string; tool: string }
/** The two headers a read names them in; nothing when the read names no one (a call from a test or an older caller). */
function readFor(who: ReadFor | undefined): Record<string, string> {
  return who && /^[a-z][a-z0-9-]{1,39}$/.test(who.client) && /^[a-z][a-z0-9_.-]{1,63}$/.test(who.tool) ? { 'X-Agentic-OS-MCP-Client': who.client, 'X-Agentic-OS-MCP-Tool': who.tool } : {};
}

/**
 * Whether a 409 is the service's "paused" (upgrade plan 1.2, server/pause): its small JSON body carries code PAUSED.
 * The owner holds new work, and the service refused before anything was sent or started. Anything unreadable is not.
 */
async function saysPaused(response: Response): Promise<boolean> { return saysCode(response, 'PAUSED'); }
/** Whether a refusal's small JSON body carries this code (the service's PAUSED, 1.2; its TURNED_OFF, 4b.5). */
async function saysCode(response: Response, expected: string): Promise<boolean> {
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '') || !response.body) return false;
  const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16 * 1024) return false;
      parts.push(value);
    }
    return (JSON.parse(Buffer.concat(parts).toString('utf8')) as { code?: unknown } | null)?.code === expected;
  } catch { return false; }
  finally { await reader.cancel().catch(() => undefined); }
}

/** A response body as text, or undefined past `max` bytes. */
async function boundedText(body: ReadableStream<Uint8Array>, max: number): Promise<string | undefined> {
  const reader = body.getReader(), parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) return undefined;
      parts.push(value);
    }
    return Buffer.concat(parts).toString('utf8');
  } finally { await reader.cancel().catch(() => undefined); }
}

/**
 * Whether the service's port refused the connection: nothing listens there, so the request never left this process.
 * A connection that was reset, or an answer that never came, is not that: the service may have taken the request.
 */
function refused(error: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return code(error) === 'ECONNREFUSED' || code((error as { cause?: unknown } | null)?.cause) === 'ECONNREFUSED';
}

/** Stateless adapter to the running backend. It never imports/starts app services or reads their data files. */
export class Backend {
  readonly origin: string;
  /**
   * deliveryKeyFile: the service's own delivery key (server/platform/mcp-inbox.ts), read per send; without it nothing is sent.
   * updating: whether an install has the app down right now (updating.ts), asked only when the service's port refuses
   * the connection. Without it, and for every other failure, the answer is what it was.
   */
  constructor(origin: string, private readonly fetcher: typeof fetch = directFetch, private readonly timeoutMs = 4000, private readonly deliveryKeyFile?: string, private readonly updating?: () => boolean) { this.origin = backendOrigin(origin); }
  /** who (upgrade plan 4b.5): the client this read is for and its tool, which the service decides the read for (an assistant
   * The owner turned off reads nothing). Taken from the gateway's own authentication, never from the caller's arguments. */
  async read<T>(endpoint: string, schema: z.ZodType<T>, signal?: AbortSignal, who?: ReadFor): Promise<{ value: T; fetchedAt: string }> {
    if (!allowedEndpoint(endpoint)) throw new GatewayError('FORBIDDEN');
    // The service answers its reads only to the page key or, on exactly these reads, this key (security review H2,
    // 2026-11-10), sent only to a service that proved it holds it. Without a key file the read goes as before, with no
    // key, and the service's refusal is the answer.
    const key = this.deliveryKeyFile ? await this.provenKey(signal) : undefined;
    return this.exchange(endpoint, schema, { method: 'GET', headers: { Accept: 'application/json', ...(key ? { 'X-Agentic-OS-MCP-Delivery': key } : {}), ...readFor(who) } }, signal);
  }
  /** Protected local transcript pages require the existing gateway key, independently of MCP scopes. */
  async readMessagePage<T>(endpoint: string, schema: z.ZodType<T>, signal?: AbortSignal, who?: ReadFor): Promise<{ value: T; fetchedAt: string }> {
    if (!/^\/api\/platform\/mcp\/(?:managed|conversations)\/[a-f0-9]{32}\/messages\/\d{1,16}\?offset=\d{1,16}$/.test(endpoint)) throw new GatewayError('FORBIDDEN');
    return this.exchange(endpoint, schema, { method: 'GET', headers: { Accept: 'application/json', 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal), ...readFor(who) } }, signal);
  }
  /** The writes (a message into a team conversation, an external Orchestrator's action) and the vault reads. Fixed routes, JSON body, the service's delivery key. */
  async send<T>(endpoint: typeof DELIVERY | typeof ORCHESTRATE | typeof TEAMS | typeof VOICE_ACTIONS | typeof PROPOSALS | typeof VAULT_SEARCH | typeof VAULT_READ | typeof VAULT_LIST | typeof ISSUES_READ | typeof ISSUES_WRITE | ReturnType<typeof members> | ReturnType<typeof managedMessage>, payload: Record<string, unknown>, schema: z.ZodType<T>, signal?: AbortSignal): Promise<{ value: T; fetchedAt: string }> {
    if (!WRITES.includes(endpoint) && !MEMBERS.test(endpoint) && !MANAGED_MESSAGE.test(endpoint)) throw new GatewayError('FORBIDDEN');
    const key = await this.provenKey(signal);
    return this.exchange(endpoint, schema, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Agentic-OS-MCP-Delivery': key }, body: JSON.stringify(payload) }, signal);
  }
  private eventKey(): string {
    let key = '';
    try { key = this.deliveryKeyFile ? fs.readFileSync(this.deliveryKeyFile, 'utf8').trim() : ''; } catch { key = ''; }
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new GatewayError('BACKEND_UNAVAILABLE');
    return key;
  }
  /**
   * The delivery key, once the service on the backend port proved it holds it (lib/delivery-proof.ts; review of
   * claude/upgrade-sec-reads, finding 2). Asked before every request that carries the key, with a fresh nonce: each opens a
   * connection of its own, and while the app is closed for an install the port is free for anything to take. Nothing is
   * sent unless it proves. Nothing listening is answered as before (UPDATING while the install's marker says so, else
   * BACKEND_UNAVAILABLE). Since the second review (2026-11-10, item 2) the other answers say what they are, not "updating"
   * for ever: a service with no proof route (404, a build from before the proof) is VERSION_MISMATCH, the gateway and the
   * app being different versions until one of them is changed; an answer without the proof is NOT_PROVEN (usually a
   * delivery key replaced while the app ran, or the gateway reading another data folder's key).
   */
  private async provenKey(signal?: AbortSignal): Promise<string> {
    const key = this.eventKey(), answer = await this.askProof(key, signal);
    if (answer === 'proven') return key;
    if (answer === 'timeout') throw new GatewayError('BACKEND_TIMEOUT');
    if (answer === 'absent') throw new GatewayError(this.updating?.() ? 'UPDATING' : 'BACKEND_UNAVAILABLE');
    if (answer === 'older') throw new GatewayError('VERSION_MISMATCH');
    if (answer === 'wrong') throw new GatewayError('NOT_PROVEN');
    throw new GatewayError('BACKEND_UNAVAILABLE');
  }
  /**
   * Whether the service on the backend port proves it holds the delivery key now, sending no key: "proven"; "older" when
   * it has no proof route (a build from before the proof); "refused" when it answered without the proof; "absent" when
   * nothing listens, or the connection was reset; "silent" when it took the question and did not answer in time;
   * "unavailable" when this gateway has no key to ask with. What the gateway publishes for the install and the app's
   * Health list (backend-state.ts).
   */
  async proofState(signal?: AbortSignal): Promise<'proven' | 'older' | 'refused' | 'absent' | 'silent' | 'unavailable'> {
    let key: string;
    try { key = this.eventKey(); } catch { return 'unavailable'; }
    const answer = await this.askProof(key, signal);
    return answer === 'proven' ? 'proven' : answer === 'older' ? 'older' : answer === 'wrong' ? 'refused' : answer === 'timeout' ? 'silent' : 'absent';
  }
  /**
   * One proof question with a fresh nonce: "proven"; "older" (the route is not there: 404); "wrong" (any other answer
   * without the proof); "absent" (the port refused the connection); "timeout"; or "failed" (a reset or another error).
   */
  private async askProof(key: string, signal?: AbortSignal): Promise<'proven' | 'older' | 'wrong' | 'absent' | 'timeout' | 'failed'> {
    const nonce = deliveryNonce(), port = Number(new URL(this.origin).port);
    const timeout = AbortSignal.timeout(this.timeoutMs), combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response | undefined;
    try {
      response = await this.fetcher(`${this.origin}${DELIVERY_PROOF_ROUTE}?nonce=${nonce}`, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', credentials: 'omit', signal: combined });
      if (response.status === 404) return 'older';
      if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '') || !response.body) return 'wrong';
      const text = await boundedText(response.body, 4096);
      const proof = text === undefined ? undefined : (JSON.parse(text) as { proof?: unknown } | null)?.proof;
      return typeof proof === 'string' && sameProof(proof, deliveryProof(key, port, nonce)) ? 'proven' : 'wrong';
    } catch (error) {
      if (timeout.aborted || signal?.aborted) return 'timeout';
      if (error instanceof SyntaxError) return 'wrong';
      return refused(error) ? 'absent' : 'failed';
    } finally { if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined); }
  }
  /** These three fixed local routes carry event metadata only and require the service's existing gateway key. */
  /** features=1 (Herdr H3, 2026-11-07): a service that offers attention records or heartbeats says so; an older one ignores the
   * query and answers as before, and is then asked for nothing new. */
  async eventHead(signal?: AbortSignal) {
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), features: z.array(z.string().max(32)).max(16).optional() }).strict();
    return (await this.exchange('/api/platform/mcp/events/head?features=1', schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal) } }, signal)).value;
  }
  /**
   * The checks one subscription makes (eventMeta at subscribe and before each delivery, eventResource before each
   * delivery). who (S9, 2026-11-20): the subscription's client, named as an ordinary read names it, so the service decides
   * the check by the owner's level for that assistant (app.ts gatewayReadRefusal: TURNED_OFF for one turned off). A service
   * from before 4b.5 ignores the two headers and answers as before. The head, the history and the stream name no one: they
   * feed every subscription at once.
   */
  async eventMeta(filters: unknown, signal?: AbortSignal, who?: ReadFor) {
    const f = eventFilters.parse(filters), query = new URLSearchParams();
    if (f.team_id) query.set('team_id', f.team_id);
    if (f.conversation_id) query.set('conversation_id', f.conversation_id);
    if (f.all_conversations) query.set('all_conversations', '1');
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), allowed: z.boolean() }).strict();
    return (await this.exchange(`/api/platform/mcp/events/meta?${query}`, schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal), ...readFor(who) } }, signal)).value;
  }
  async eventResource(id: string, kind: 'room' | 'managed', signal?: AbortSignal, who?: ReadFor) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new GatewayError('BACKEND_INVALID');
    const query = new URLSearchParams({ conversation_id: id, ...(kind === 'managed' ? { conversation_kind: 'managed' } : {}) });
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), allowed: z.boolean() }).strict();
    return (await this.exchange(`/api/platform/mcp/events/meta?${query}`, schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal), ...readFor(who) } }, signal)).value;
  }
  /**
   * The issue events' feed (package D, server/platform/mcp-issues.ts): three fixed GETs with the delivery key, each answer
   * checked strictly. A service without the issues module, or from before it, answers 404, which the caller treats as no
   * feed (no issue event is delivered, the message events go on).
   */
  async issueEventHead(signal?: AbortSignal) {
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean() }).strict();
    return (await this.exchange('/api/platform/mcp/issues/events/head', schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal) } }, signal)).value;
  }
  async issueEventHistory(epoch: string, after: number, signal?: AbortSignal) {
    const cursor = z.object({ epoch: z.string().uuid(), after: z.number().int().nonnegative().safe() }).strict().parse({ epoch, after });
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), events: z.array(issueEventRecord).max(500) }).strict();
    return (await this.exchange(`/api/platform/mcp/issues/events/history?epoch=${cursor.epoch}&after=${cursor.after}`, schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal) } }, signal)).value;
  }
  /** Whether this assistant may receive this project's (or every project's) events now. */
  async issueEventMeta(from: string, projectId: string | null, signal?: AbortSignal) {
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(from) || (projectId !== null && !/^[A-Za-z0-9_-]{1,160}$/.test(projectId))) throw new GatewayError('BACKEND_INVALID');
    const query = new URLSearchParams({ from, ...(projectId === null ? { all_projects: '1' } : { project_id: projectId }) });
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), allowed: z.boolean() }).strict();
    return (await this.exchange(`/api/platform/mcp/issues/events/meta?${query}`, schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal) } }, signal)).value;
  }
  /** attention: ask for attention records' meaning; only when the service offered it, since an older one refuses the query. */
  async eventHistory(epoch: string, after: number, signal?: AbortSignal, opts: { attention?: boolean } = {}) {
    const cursor = z.object({ epoch: z.string().uuid(), after: z.number().int().nonnegative().safe() }).strict().parse({ epoch, after });
    const schema = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), events: z.array(messageObservation).max(10_000) }).strict();
    return (await this.exchange(`/api/platform/mcp/events/history?epoch=${cursor.epoch}&after=${cursor.after}${opts.attention ? '&attention=1' : ''}`, schema, { method: 'GET', headers: { 'X-Agentic-OS-MCP-Delivery': await this.provenKey(signal) } }, signal)).value;
  }
  /**
   * heartbeat (Herdr H3, 2026-11-07; pattern after herdr-core ad23942 (Apache-2.0), remote.rs: silence past the limit
   * means stuck): ask for a heartbeat line every 15 s when nothing is queued, and end the stream with StreamSilent after
   * `silenceMs` without any line. Asked only of a service that offered it; without it a heartbeat line is invalid, as before.
   */
  async *eventStream(epoch: string, after: number, signal: AbortSignal, opts: { attention?: boolean; heartbeat?: boolean; silenceMs?: number } = {}): AsyncGenerator<z.infer<typeof messageObservation> | StreamHeartbeat> {
    const cursor = z.object({ epoch: z.string().uuid(), after: z.number().int().nonnegative().safe() }).strict().parse({ epoch, after });
    // asked again on every (re)connect of the stream: the event loop calls this each time it reconnects
    const key = await this.provenKey(signal);
    const endpoint = `${this.origin}/api/platform/mcp/events/stream?epoch=${cursor.epoch}&after=${cursor.after}${opts.attention ? '&attention=1' : ''}${opts.heartbeat ? '&heartbeat=1' : ''}`;
    const silence = new AbortController(), silenceMs = opts.heartbeat ? opts.silenceMs ?? STREAM_SILENCE_MS : undefined;
    let timer: NodeJS.Timeout | undefined;
    const arm = () => { if (silenceMs === undefined) return; clearTimeout(timer); timer = setTimeout(() => silence.abort(), silenceMs); timer.unref?.(); };
    const combined = silenceMs === undefined ? signal : AbortSignal.any([signal, silence.signal]);
    let response: IncomingMessage | undefined, pending = '';
    try {
      arm();
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(endpoint, { method: 'GET', agent: false, signal: combined, headers: { Accept: 'application/x-ndjson', 'X-Agentic-OS-MCP-Delivery': key } }, resolve);
        req.once('error', reject); req.end();
      });
      if (response.statusCode !== 200 || !/^application\/x-ndjson\b/i.test(String(response.headers['content-type'] ?? ''))) throw new GatewayError('BACKEND_UNAVAILABLE');
      for await (const chunk of response) {
        arm();
        pending += Buffer.from(chunk).toString('utf8');
        if (Buffer.byteLength(pending) > 256 * 1024) throw new GatewayError('BACKEND_INVALID');
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          if (!line) throw new GatewayError('BACKEND_INVALID');
          const value: unknown = JSON.parse(line);
          if (opts.heartbeat && typeof value === 'object' && value !== null && 'heartbeat' in value) yield streamHeartbeat.parse(value);
          else yield messageObservation.parse(value);
        }
      }
      if (pending) throw new GatewayError('BACKEND_INVALID');
    } catch (error) {
      if (silence.signal.aborted && !signal.aborted) throw new StreamSilent();
      throw error;
    } finally { clearTimeout(timer); response?.destroy(); }
  }
  private async exchange<T>(endpoint: string, schema: z.ZodType<T>, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }, signal?: AbortSignal): Promise<{ value: T; fetchedAt: string }> {
    const timeout = AbortSignal.timeout(this.timeoutMs), combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response | undefined;
    try {
      response = await this.fetcher(this.origin + endpoint, { ...init, redirect: 'error', credentials: 'omit', signal: combined });
      // a write the pause holds is its own answer, not a bad argument: the caller is told to try again after the release
      if (response.status === 409 && init.method === 'POST' && await saysPaused(response)) throw new GatewayError('PAUSED');
      // what each agent may see (4b.5): the owner's level for this assistant does not cover the call; nothing was done
      if (response.status === 403 && await saysCode(response, 'TURNED_OFF')) throw new GatewayError('TURNED_OFF');
      if (!response.ok) throw new GatewayError(response.status === 404 ? 'NOT_FOUND' : response.status === 400 || response.status === 409 ? 'INVALID_ARGUMENT' : 'BACKEND_UNAVAILABLE');
      if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '') || !response.body) throw new GatewayError('BACKEND_INVALID');
      const maxBytes = 4 * 1024 * 1024;
      if (Number(response.headers.get('content-length')) > maxBytes) throw new GatewayError('BACKEND_INVALID');
      const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) throw new GatewayError('BACKEND_INVALID');
          parts.push(value);
        }
      } finally { await reader.cancel().catch(() => undefined); }
      const parsed = schema.safeParse(JSON.parse(Buffer.concat(parts).toString('utf8')));
      if (!parsed.success) throw new GatewayError('BACKEND_INVALID');
      return { value: parsed.data, fetchedAt: new Date().toISOString() };
    } catch (error) {
      if (timeout.aborted || signal?.aborted) throw new GatewayError('BACKEND_TIMEOUT');
      if (error instanceof GatewayError) throw error;
      if (error instanceof SyntaxError) throw new GatewayError('BACKEND_INVALID');
      // Install and restart (upgrade plan 1.5): the app is closed while its build is replaced. Nothing listens, so
      // nothing was sent, and the install's marker says it is coming back: the caller is told to try again shortly.
      throw new GatewayError(refused(error) && this.updating?.() ? 'UPDATING' : 'BACKEND_UNAVAILABLE');
    } finally { if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined); }
  }
}

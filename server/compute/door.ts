import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { listModels, localEndpoint, streamsTo } from '../agents/managed/local-client.js';
import { coded } from '../lib/http.js';
import { COMPUTE_HEADER, COMPUTE_JOBS, type ComputeJob } from '../../shared/collab/share.js';
import { oneLine, type ComputeOffer, type GuestWork, type OfferPlace, type OfferText } from '../../shared/compute.js';
import { withoutPaths, type GuestMedia } from '../local-media/guests.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';

/**
 * The door for jobs from people a computer of this person is shared with (2026-12-22, docs/SHARED-COMPUTE.md). It listens on
 * 127.0.0.1 only and answers only its key, which only the collaboration engine on this PC has. The engine puts on every
 * request who asks, as the project knows them, and which jobs their grant names; the door checks those again, and which of
 * the owner's computers that person may use.
 *
 *   GET  /offer                               what this person may use here, and what is there
 *   POST /t/<model>/v1/chat/completions       words from a model server that runs here
 *   GET  /t/<model>/health, /v1/models        that it is there, and its name
 *   POST /p/<place>/prompt                    a shipped picture or video model's name, its settings and a starting picture
 *   GET  /p/<place>/history/<id>, /queue      how it goes
 *   GET  /p/<place>/view                      one file of a finished one
 *   POST /p/<place>/interrupt, /queue, /done  stop it; delete it
 *
 * There is nothing else: no workflow, no path, no address, no command. A request to a model server is written anew from the
 * fields named below, and a picture in it is only ever the picture itself, never an address the server would fetch.
 */
export interface DoorModel extends LocalEndpointConfig { computer: string }
export interface DoorOptions {
  /** Whether this person may use this computer of the owner's in this share. */
  allowed(share: string, person: string, computer: string): boolean;
  /** The name they are known by in the project. */
  name(share: string, person: string): string;
  models(): DoorModel[];
  media(): GuestMedia | undefined;
  /** Work is held (Pause): the sentence that says so. */
  paused?(): string | undefined;
  now?: () => number;
  changed?: () => void;
  /** How long a guest's words wait for the owner's own conversation with that model. */
  ownerWaitMs?: number;
}
interface Who { share: string; person: string; jobs: ComputeJob[] }
interface Known { at: number; real?: string; offer?: OfferText }

const BODY_MAX = 48 * 1024 * 1024, SMALL = 64 * 1024, KNOWN_MS = 15_000, WORDS_MS = 20 * 60_000, OWNER_WAIT_MS = 10 * 60_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);
const STATUS: Record<string, number> = { BAD_REQUEST: 400, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, TOO_LARGE: 413, LIMIT: 429 };

/** The person's own id for one of the owner's model servers: the same after a restart, and nothing about the server in it. */
export const modelId = (share: string, endpoint: string): string => createHash('sha256').update(`${share}\n${endpoint}`).digest('hex').slice(0, 10);

/** A chat request with only what a model server needs, every part checked. */
export function chatBody(raw: unknown, model: string): Record<string, unknown> {
  if (!obj(raw) || !Array.isArray(raw.messages) || !raw.messages.length || raw.messages.length > 10_000) throw coded('That is not a conversation.', 'BAD_REQUEST');
  const text = (v: unknown): string => { if (typeof v !== 'string') throw coded('A message’s words are missing.', 'BAD_REQUEST'); return v; };
  const calls = (v: unknown) => (Array.isArray(v) ? v.slice(0, 256).map((c) => { const f = obj(c) && obj(c.function) ? c.function : {}; return { id: text(obj(c) ? c.id : undefined), type: 'function', function: { name: text(f.name), arguments: text(f.arguments) } }; }) : undefined);
  const content = (v: unknown) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return v;
    if (!Array.isArray(v)) throw coded('A message has a part this computer doesn’t take.', 'BAD_REQUEST');
    return v.map((p) => {
      if (obj(p) && p.type === 'text') return { type: 'text', text: text(p.text) };
      const url = obj(p) && p.type === 'image_url' && obj(p.image_url) ? p.image_url.url : undefined;
      if (typeof url === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(url)) return { type: 'image_url', image_url: { url } };
      throw coded('A message has a part this computer doesn’t take: only words and pictures are.', 'BAD_REQUEST');
    });
  };
  const messages = raw.messages.map((m) => {
    if (!obj(m) || !['system', 'user', 'assistant', 'tool'].includes(m.role as string)) throw coded('A message has no speaker this computer knows.', 'BAD_REQUEST');
    const tools = m.role === 'assistant' ? calls(m.tool_calls) : undefined;
    return { role: m.role, content: content(m.content), ...(tools?.length ? { tool_calls: tools } : {}), ...(m.role === 'tool' ? { tool_call_id: text(m.tool_call_id) } : {}) };
  });
  const tools = Array.isArray(raw.tools) ? raw.tools.slice(0, 512).map((t) => {
    const f = obj(t) && obj(t.function) ? t.function : undefined; if (!f) throw coded('A tool has no description.', 'BAD_REQUEST');
    return { type: 'function', function: { name: text(f.name), ...(typeof f.description === 'string' ? { description: f.description } : {}), ...(obj(f.parameters) ? { parameters: f.parameters } : {}) } };
  }) : [];
  const out: Record<string, unknown> = { model, messages, stream: raw.stream === true };
  if (raw.stream === true) out.stream_options = { include_usage: true };
  if (tools.length) { out.tools = tools; if (raw.tool_choice === 'auto' || raw.tool_choice === 'none' || raw.tool_choice === 'required') out.tool_choice = raw.tool_choice; }
  for (const [key, lo, hi] of [['temperature', 0, 5], ['top_p', 0, 1], ['top_k', 0, 10_000], ['min_p', 0, 1], ['seed', 0, Number.MAX_SAFE_INTEGER], ['presence_penalty', -2, 2], ['frequency_penalty', -2, 2], ['max_tokens', 1, 1_000_000]] as const) { const v = num(raw[key], lo, hi); if (v !== undefined) out[key] = v; }
  if (typeof raw.reasoning_effort === 'string' && /^[a-z]{1,12}$/.test(raw.reasoning_effort)) out.reasoning_effort = raw.reasoning_effort;
  if (typeof raw.stop === 'string') out.stop = raw.stop.slice(0, 200); else if (Array.isArray(raw.stop)) out.stop = raw.stop.filter((s): s is string => typeof s === 'string').slice(0, 8).map((s) => s.slice(0, 200));
  return out;
}

export class ComputeDoor {
  readonly key = randomBytes(32).toString('base64url');
  private server?: http.Server;
  private opening?: Promise<number>;
  private readonly known = new Map<string, Known>();
  /** Words under way for a guest, one at a time for each model server. */
  private readonly words = new Map<string, GuestWork & { share: string; stop: AbortController }>();
  private readonly turns = new Map<string, Promise<void>>();
  private seq = 0;
  constructor(private readonly o: DoorOptions) {}

  /** The port, opened when it is first needed. */
  open(): Promise<number> {
    return (this.opening ??= new Promise<number>((resolve, reject) => {
      const s = http.createServer({ maxHeaderSize: 32 * 1024 }, (req, res) => void this.answer(req, res).catch((e: Error & { code?: string }) => this.refuse(req, res, e)));
      s.requestTimeout = 0; s.headersTimeout = 30_000;
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => { s.off('error', reject); s.on('error', () => undefined); this.server = s; resolve((s.address() as net.AddressInfo).port); });
    }).catch((e) => { this.opening = undefined; throw e; }));
  }
  close(): void { for (const w of this.words.values()) w.stop.abort(); this.server?.close(); this.server?.closeAllConnections(); this.server = undefined; this.opening = undefined; }

  /** The words under way, for the owner's list. */
  work(): Array<GuestWork & { share: string }> { return [...this.words.values()].map(({ stop: _stop, ...w }) => w); }
  stop(id: string): boolean { const w = this.words.get(id); w?.stop.abort(); return !!w; }
  /** Words of someone who may not ask any more end at once. */
  recheck(allowed: (share: string, person: string) => boolean): void { for (const w of this.words.values()) if (!allowed(w.share, w.personId)) w.stop.abort(); }

  // ---- who asks ----

  private who(req: http.IncomingMessage): Who | undefined {
    const one = (k: string) => { const v = req.headers[k]; return typeof v === 'string' ? v : ''; };
    const key = Buffer.from(one(COMPUTE_HEADER.key)), mine = Buffer.from(this.key);
    if (key.length !== mine.length || !timingSafeEqual(key, mine)) return undefined;
    const share = one(COMPUTE_HEADER.share), person = one(COMPUTE_HEADER.person), jobs = one(COMPUTE_HEADER.jobs).split(',');
    return share && person ? { share, person, jobs: COMPUTE_JOBS.filter((j) => jobs.includes(j)) } : undefined;
  }
  private refuse(req: http.IncomingMessage, res: http.ServerResponse, e: Error & { code?: string }): void {
    if (res.headersSent) { res.destroy(); return; }
    const status = STATUS[e.code ?? ''];
    req.resume();
    this.json(res, status ?? 503, { error: status ? withoutPaths(e.message) : 'That computer could not do this right now.' });
  }
  private json(res: http.ServerResponse, status: number, body: unknown): void { const b = Buffer.from(JSON.stringify(body)); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'cache-control': 'no-store' }); res.end(b); }
  private async body(req: http.IncomingMessage, max: number): Promise<unknown> {
    const parts: Buffer[] = []; let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) { size += c.length; if (size > max) throw coded('It is more than that computer takes at once.', 'TOO_LARGE'); parts.push(c); }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw coded('That could not be read.', 'BAD_REQUEST'); }
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = this.who(req);
    if (!who) { req.resume(); res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end('This port is for Lattice Aspect only.'); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1'), [, head = '', id = '', ...rest] = url.pathname.split('/'), route = `${req.method} /${rest.join('/')}`;
    if (req.method === 'GET' && url.pathname === '/offer') { this.json(res, 200, await this.offer(who)); return; }
    if (head === 't') return this.text(who, id, route, req, res);
    if (head === 'p') return this.picture(who, id, route, rest, url, req, res);
    throw coded('There is nothing there.', 'NOT_FOUND');
  }

  // ---- what is here ----

  private mayUse(w: Who, computer: string): boolean { return this.o.allowed(w.share, w.person, computer); }
  private async offer(w: Who): Promise<ComputeOffer> {
    const drawn = w.jobs.includes('picture') || w.jobs.includes('video');
    const places: OfferPlace[] = drawn ? this.o.media()?.places((c) => this.mayUse(w, c)) ?? [] : [];
    const text = w.jobs.includes('text') ? (await Promise.all(this.o.models().filter((m) => this.mayUse(w, m.computer)).map(async (m) => (await this.look(w, m)).offer))).filter((t): t is OfferText => !!t) : [];
    return { places, text };
  }
  private async look(w: Who, m: DoorModel): Promise<Known> {
    const key = `${w.share}\n${m.id}\n${m.baseUrl}`, now = (this.o.now ?? Date.now)(), had = this.known.get(key);
    if (had && now - had.at < (had.offer ? KNOWN_MS : KNOWN_MS / 3)) return had;
    let known: Known = { at: now };
    try {
      const list = await listModels(this.at(m), AbortSignal.timeout(4_000)), best = list.find((x) => x.loaded) ?? list[0];
      // a server may name a model by its file: only the file's own name is said
      if (best) known = { at: now, real: best.id, offer: { id: modelId(w.share, m.id), label: oneLine(m.label, 60), model: oneLine(best.id.split(/[\\/]/).at(-1), 120), ...(best.context ? { context: best.context } : {}), ...(best.images !== undefined ? { images: best.images } : {}) } };
    } catch { /* it does not answer now */ }
    if (this.known.size > 256) this.known.clear();
    this.known.set(key, known);
    return known;
  }
  private at(m: DoorModel) { return localEndpoint(m.baseUrl, m.keyEnv ?? 'STRATA_API_KEY', process.env, m.label); }

  // ---- words ----

  private async text(w: Who, id: string, route: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const m = this.o.models().find((x) => modelId(w.share, x.id) === id);
    if (!w.jobs.includes('text') || !m || !this.mayUse(w, m.computer)) throw coded('That model isn’t shared with you, or isn’t running there now.', 'NOT_FOUND');
    const k = await this.look(w, m);
    if (route === 'GET /health') { this.json(res, k.offer ? 200 : 503, { ok: !!k.offer }); return; }
    if (route === 'GET /v1/models') {
      this.json(res, 200, { object: 'list', data: k.offer ? [{ id: k.offer.model, object: 'model', ...(k.offer.context ? { meta: { n_ctx: k.offer.context } } : {}), ...(k.offer.images !== undefined ? { architecture: { input_modalities: k.offer.images ? ['text', 'image'] : ['text'] } } : {}) }] : [] });
      return;
    }
    if (route !== 'POST /v1/chat/completions') throw coded('There is nothing there.', 'NOT_FOUND');
    if (!k.real) throw coded('That model isn’t running there now.', 'CONFLICT');
    const held = this.o.paused?.(); if (held) throw coded('Lattice Aspect is paused there. Try again when it goes on.', 'CONFLICT');
    const body = chatBody(await this.body(req, BODY_MAX), k.real), at = this.at(m);
    const stop = new AbortController(), wid = `words-${++this.seq}`, signal = AbortSignal.any([stop.signal, AbortSignal.timeout(WORDS_MS)]);
    res.on('close', () => stop.abort());
    const item = { id: wid, share: w.share, personId: w.person, kind: 'text' as const, what: k.offer!.model, where: oneLine(m.label, 60), state: 'waiting' as 'waiting' | 'making', since: new Date((this.o.now ?? Date.now)()).toISOString(), stop };
    this.words.set(wid, item); this.o.changed?.();
    let release!: () => void;
    const before = this.turns.get(m.id) ?? Promise.resolve(), mine = new Promise<void>((r) => { release = r; }), tail = before.then(() => mine);
    this.turns.set(m.id, tail);
    try {
      await Promise.race([before, new Promise((_, no) => signal.addEventListener('abort', () => no(Error('stopped')), { once: true }))]);
      await this.afterOwner(at.origin, signal);
      item.state = 'making'; this.o.changed?.();
      const r = await fetch(`${at.origin}/v1/chat/completions`, { method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json', ...(at.key ? { authorization: `Bearer ${at.key}` } : {}) }, body: JSON.stringify(body) });
      if (!r.ok || !r.body) {
        const said = await r.text().catch(() => ''); let message = '';
        try { const j = JSON.parse(said) as { error?: { message?: unknown } | string }; message = typeof j.error === 'string' ? j.error : String(j.error?.message ?? ''); } catch { /* not JSON */ }
        // 401 and 403 are between the owner and their server
        this.json(res, r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403 ? r.status : 503, { error: { message: withoutPaths(message) || 'The model there did not take it.' } });
        return;
      }
      res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      await pipeline(Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]), res, { signal });
    } catch (e) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if ((e as { code?: string }).code === 'LIMIT') throw e;
      this.json(res, 503, { error: { message: stop.signal.aborted ? 'It was stopped on that computer.' : 'The model there did not answer.' } });
    } finally {
      release(); this.words.delete(wid); if (this.turns.get(m.id) === tail) this.turns.delete(m.id); this.o.changed?.();
    }
  }
  /** The owner's own conversation with that model goes first. */
  private async afterOwner(origin: string, signal: AbortSignal): Promise<void> {
    const until = Date.now() + (this.o.ownerWaitMs ?? OWNER_WAIT_MS);
    while (streamsTo(origin) > 0) {
      if (signal.aborted) throw Error('stopped');
      if (Date.now() > until) throw coded('Its owner is using that model. Try again later.', 'LIMIT');
      await new Promise((r) => setTimeout(r, 250).unref());
    }
  }

  // ---- pictures and video ----

  private async picture(w: Who, place: string, route: string, rest: string[], url: URL, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const media = this.o.media();
    if (!media || !(w.jobs.includes('picture') || w.jobs.includes('video')) || !media.places((c) => this.mayUse(w, c)).some((p) => p.id === place)) throw coded('That computer isn’t shared with you for this.', 'NOT_FOUND');
    if (route === 'POST /prompt') {
      const b = await this.body(req, BODY_MAX), j = obj(b) && obj(b.job) ? b.job : undefined, id = obj(b) ? b.prompt_id : undefined;
      if (!j || typeof id !== 'string' || !UUID.test(id) || typeof j.recipe !== 'string' || !obj(j.values) || (j.picture !== undefined && typeof j.picture !== 'string') || (j.strength !== undefined && typeof j.strength !== 'number')) throw coded('That is not a job this computer takes.', 'BAD_REQUEST');
      media.take({ id, share: w.share, person: w.person, name: oneLine(this.o.name(w.share, w.person), 60) || 'someone', place, jobs: w.jobs, job: { recipe: j.recipe, values: j.values as never, ...(typeof j.picture === 'string' ? { picture: j.picture, ...(typeof j.strength === 'number' ? { strength: j.strength } : {}) } : {}) } });
      this.json(res, 200, { prompt_id: id });
      return;
    }
    if (req.method === 'GET' && rest[0] === 'history' && UUID.test(rest[1] ?? '') && rest.length === 2) {
      const id = rest[1]!, s = media.look(id, w.person);
      this.json(res, 200, s?.state === 'done' ? { [id]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: { '1': { images: (s.files ?? []).map((filename) => ({ filename, subfolder: id, type: 'output' })) } } } }
        : s?.state === 'failed' || s?.state === 'stopped' ? { [id]: { ended: s.state, error: s.note ?? '' } } : {});
      return;
    }
    if (route === 'GET /queue') {
      const mine = media.work().filter((x) => x.personId === w.person), of = (state: string) => mine.filter((x) => x.state === state).map((x) => [0, x.id]);
      const note = mine.length ? media.look(mine[0]!.id, w.person)?.note : undefined;
      this.json(res, 200, { queue_running: of('making'), queue_pending: of('waiting'), ...(note ? { note } : {}) });
      return;
    }
    if (route === 'GET /view') {
      const f = media.file(url.searchParams.get('subfolder') ?? '', w.person, url.searchParams.get('filename') ?? '');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.size, 'cache-control': 'no-store' });
      await pipeline(fs.createReadStream(f.path), res);
      return;
    }
    if (route === 'POST /interrupt' || route === 'POST /queue' || route === 'POST /done') {
      const b = await this.body(req, SMALL), ids = obj(b) ? [b.prompt_id, ...(Array.isArray(b.delete) ? b.delete.slice(0, 8) : [])] : [];
      for (const id of ids) if (typeof id === 'string' && UUID.test(id)) { if (route === 'POST /done') await media.done(id, w.person); else await media.stop(id, w.person); }
      this.json(res, 200, {});
      return;
    }
    throw coded('There is nothing there.', 'NOT_FOUND');
  }
}

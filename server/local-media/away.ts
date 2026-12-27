import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { coded } from '../lib/http.js';
import { isInside } from '../lib/paths.js';
import type { PauseGate } from '../../shared/pause.js';
import type { ComfyInstall, ComfyStats } from '../../shared/local-media.js';
import type { MediaRunFile } from '../../shared/local-media-generate.js';
import { fetchesElsewhere, type FetchFilePlan, type FetchView } from '../../shared/local-media-fetch.js';
import { DISK_FOLDERS, MODEL_FOLDERS, cardFromComfyStats, type FolderListing, type MediaCardInfo, type Recipe } from '../../shared/local-media-recipes.js';
import type { RunPlace, StudioReport } from '../../shared/local-media-studio.js';
import { startAnswersOf, type EngineFile, type EngineView } from '../../shared/machines.js';
import type { Machines, PictureServer } from '../machines/service.js';
import { VIEW_MAX_BYTES, type GenerateServer, type MediaGenerate } from './generate.js';
import type { GuestSpot } from './guests.js';
import { expectedSums, type MediaFetchOptions } from './fetch.js';
import { MediaStudio, type StudioFetching, type StudioHost, type StudioTarget } from './studio.js';

/**
 * Pictures and video on another computer of the person's own (2026-12-22, docs/SHARED-COMPUTE.md, "Run on"). Creative Studio
 * asks a ComfyUI for its files, sends it a graph, follows it and cancels it on a port of 127.0.0.1; here that port is the one
 * SSH carries from that computer (server/machines: only that service answers behind it). Each such ComfyUI has a Studio of
 * its own over the one run store, so the checks, the record, Cancel and the gallery are the same code as on this PC.
 *
 * What differs:
 * - What it made is brought here before a run counts as done, into <dataDir>/local-media/away/<its id>/output/<run>/, and
 *   then deleted there (as is the starting picture). A connection that drops meanwhile is waited for; ComfyUI goes on.
 * - Start is the other computer's own (Machines.startServer), with its questions: a model server that would have to stop, a
 *   graphics card in use. They go to the person; nothing is stopped or shared without the answer.
 * - The model files it has are read from its disk, so a missing one is said before anything is started there.
 * - Names in its answers are not trusted: a file is written only below that folder, under a plain name.
 */
export interface AwayOptions {
  /** <dataDir>/local-media */
  dir: string;
  generate: () => MediaGenerate;
  machines: () => Pick<Machines, 'pictures' | 'look' | 'startServer' | 'stopServer' | 'addModels' | 'cancelEngine' | 'tidy'> | undefined;
  /** An install on this PC, for a result made here that the gallery shows beside the others. */
  installHere: (id: string) => ComfyInstall | undefined;
  pause?: PauseGate; closing: () => boolean; now: () => number; modelsMs?: number; viewMaxBytes?: number;
  /** Tests only: a stand-in for Hugging Face's file list. */
  hub?: Pick<Partial<MediaFetchOptions>, 'hubBase' | 'fetch'>;
}

/** An add-on is put into the ComfyUI on this PC only (addon.ts), so far. */
const addonElsewhere = (r: Pick<Recipe, 'model' | 'addons'>, label: string): string | undefined => (r.addons?.length ? `${r.model} needs the ComfyUI add-on ${r.addons.map((a) => a.name).join(' and ')}, which Lattice Aspect adds on this PC only for now, not on ${label}.` : undefined);
const PLACE = /^away-([a-f0-9]{8})$/, START_LIMIT_MS = 300_000, BRING_MS = 1_800_000;
export const awayId = (p: { ssh: string; server: { unit: string } }): string => createHash('sha256').update(`comfyui\n${p.ssh}\n${p.server.unit}`).digest('hex').slice(0, 8);
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N} ._()+-]{0,199}$/u;
const plain = (name: string): boolean => NAME.test(name) && !/[. ]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);

/**
 * Bring what a run made here, each file whole or not at all. Its record then names the copy here: ComfyUI there counts its
 * names from one again once they are deleted, so each run has a folder of its own.
 */
export async function bringFiles(from: string, base: string, run: string, files: readonly MediaRunFile[], signal: AbortSignal, max: number): Promise<MediaRunFile[]> {
  const dir = path.join(base, run), out: MediaRunFile[] = [];
  for (const f of files) {
    if (f.kind === 'other') continue;
    const file = path.join(dir, f.filename);
    if (!plain(f.filename) || !isInside(base, file) || out.some((o) => o.filename.toLowerCase() === f.filename.toLowerCase())) throw coded('It named a file Lattice Aspect doesn’t accept.', 'BAD_REQUEST');
    const mine: MediaRunFile = { ...f, subfolder: run, type: 'output', path: file };
    out.push(mine);
    if (fs.existsSync(file)) continue; // brought before the connection dropped
    fs.mkdirSync(dir, { recursive: true });
    const r = await fetch(`${from}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type }).toString()}`, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(BRING_MS)]) });
    if (r.status === 404) { await r.body?.cancel().catch(() => undefined); throw coded('The file is not there any more.', 'NOT_FOUND'); }
    if (r.status !== 200 || !r.body) { await r.body?.cancel().catch(() => undefined); throw Error(`HTTP ${r.status}`); }
    const said = Number(r.headers.get('content-length') ?? NaN); let got = 0;
    if (said > max) { await r.body.cancel().catch(() => undefined); throw coded(`It is larger than ${Math.round(max / 1024 / 1024)} MB, the most Lattice Aspect brings over.`, 'TOO_LARGE'); }
    const part = `${file}.part`;
    try {
      await pipeline(Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({ transform(chunk: Buffer, _e, done) { got += chunk.length; done(got > max ? coded('It is larger than Lattice Aspect brings over.', 'TOO_LARGE') : null, chunk); } }), createWriteStream(part), { signal });
      if (!got || (Number.isFinite(said) && got !== said)) throw Error('the connection ended early');
      fs.renameSync(part, file);
    } catch (e) { fs.rmSync(part, { force: true }); throw e; }
  }
  return out;
}

export class AwayMedia {
  private readonly studios = new Map<string, MediaStudio>();
  /** What each download was for, so its progress shows on the right model. */
  private readonly fetching = new Map<string, string>();
  private readonly jobs = new Map<string, string>();
  constructor(private readonly opts: AwayOptions) {}

  private all(): PictureServer[] { return this.opts.machines()?.pictures() ?? []; }
  private find(id: string): PictureServer | undefined { return this.all().find((p) => awayId(p) === id); }
  private name(p: PictureServer): string { return `ComfyUI on ${p.label}`; }

  /** Where Creative Studio can make something besides this PC. */
  places(): RunPlace[] {
    const all = this.all();
    return all.map((p) => {
      const several = all.filter((x) => x.machine === p.machine).length > 1, t = this.target(awayId(p));
      return { id: `away-${awayId(p)}`, label: several && !p.ours ? `${p.label} (${p.server.label})` : p.label, kind: 'mine' as const, ready: t.kind !== 'none', ...(this.studios.get(awayId(p))?.preparing || this.opts.generate().busyOn(awayId(p)) ? { busy: true as const } : {}), ...(t.kind === 'none' && t.why ? { note: t.why } : p.card ? { note: p.card.name } : {}) };
    });
  }
  /** The Studio that runs there. */
  studio(place: string): MediaStudio {
    const id = PLACE.exec(place)?.[1];
    if (!id || !this.find(id)) throw coded('That computer is not in the list any more. Choose where to run it again.', 'NOT_FOUND');
    let s = this.studios.get(id);
    if (!s) { s = this.make(id); this.studios.set(id, s); }
    return s;
  }
  /** Every Studio made so far, to find an attempt by its id. */
  made(): MediaStudio[] { return [...this.studios.values()]; }
  async report(place: string): Promise<StudioReport> {
    const s = this.studio(place), id = PLACE.exec(place)![1]!;
    await this.opts.machines()?.look(this.find(id)!.machine).catch(() => undefined);
    this.sync();
    return s.report();
  }

  // ---- what the Studio asks of a ComfyUI, answered for one there ----

  private target(id: string): StudioTarget {
    const p = this.find(id);
    if (!p) return { kind: 'none', why: 'That computer is not in the list any more.' };
    const t = { profile: id, name: this.name(p) }, s = p.server;
    if (p.phase !== 'connected') return { kind: 'none', why: p.phase === 'connecting' ? `Lattice Aspect is connecting to ${p.label}.` : p.detail ?? `${p.label} isn’t connected. Connect it in Local models, Other computers.` };
    if (p.port) return { kind: 'running', ...t };
    if (s.state === 'starting') return { kind: 'starting', ...t };
    if (s.state === 'stopping') return { kind: 'stopping', ...t };
    return s.state === 'running' ? { kind: 'none', why: s.detail ?? `${t.name} runs but doesn’t answer.` } : { kind: 'start', ...t };
  }
  private root(id: string): string { return path.join(this.opts.dir, 'away', id); }
  /** Where what it made is kept here, in the shape of an install, so the gallery finds it as it finds any other. */
  install(id: string): ComfyInstall | undefined {
    if (!/^[a-f0-9]{8}$/.test(id) || !(this.find(id) || fs.existsSync(this.root(id)))) return undefined;
    const root = this.root(id);
    return { id, kind: 'manual', folder: root, root, python: '', mainArg: 'main.py', pythonSha256: '', mainSha256: '', customNodes: [], modelPaths: [], readAt: '' };
  }
  has(id: string): boolean { return !!this.find(id); }
  /** That ComfyUI for the run store: undefined when this is not one of ours. */
  server(id: string): GenerateServer | string | undefined {
    const p = this.find(id); if (!p) return undefined;
    if (!p.port || !p.server.run) return p.phase === 'connected' ? `${this.name(p)} is not running.` : `${p.label} isn’t connected.`;
    const port = p.port;
    return {
      name: this.name(p), port, install: this.install(id)!, ...(p.card ? { card: p.card.name } : {}),
      away: {
        label: p.label, run: p.server.run,
        bring: (run, files, signal) => bringFiles(`http://127.0.0.1:${port}`, path.join(this.root(id), 'output'), run, files, signal, this.opts.viewMaxBytes ?? VIEW_MAX_BYTES),
        tidy: (files, inputs) => { if (p.ours && (files.length || inputs.length)) void this.opts.machines()?.tidy(p.machine, files.map(({ filename, subfolder, type }) => ({ filename, subfolder, type })), inputs).catch(() => undefined); },
      },
    };
  }
  /** What the helper read on that disk, as ComfyUI would list it. Known only where Lattice Aspect set ComfyUI up. */
  private folders(id: string): FolderListing | undefined {
    const p = this.find(id); if (!p?.ours || !p.engine) return undefined;
    return Object.fromEntries(MODEL_FOLDERS.filter((folder) => !DISK_FOLDERS.includes(folder)).map((folder) => [folder, p.engine!.models.filter((m) => m.folder === folder).map((m) => m.name)])) as FolderListing;
  }
  private card(id: string): MediaCardInfo | undefined {
    const p = this.find(id), c = p?.card && cardFromComfyStats({ device: p.card.name, vramTotal: p.card.memoryMib * 1048576 } as ComfyStats);
    return c ? { ...c, sourceNote: `the card in ${p!.label}` } : undefined;
  }

  private make(id: string): MediaStudio { return new MediaStudio({ generate: this.opts.generate(), modelsMs: this.opts.modelsMs, fetching: () => this.fetch(id), host: this.host(id) }); }
  /** For what is made here for someone else (guests.ts): each of these ComfyUIs, with its Studio and how to stop it. */
  spots(): GuestSpot[] {
    return this.all().map((p) => {
      const id = awayId(p);
      return { place: `away-${id}`, computer: p.machine, label: p.label, host: this.host(id), owner: this.studio(`away-${id}`), stop: () => this.opts.machines()!.stopServer(p.machine, p.server.id), ...(p.card ? { card: { name: p.card.name, memoryMib: p.card.memoryMib } } : {}) };
    });
  }
  private host(id: string): StudioHost {
    return {
      where: () => this.find(id)?.label ?? 'that computer',
      trouble: () => { const s = this.find(id)?.server; return s?.state === 'failed' ? s.detail ?? 'It stopped after it was started. Its log in Local models, Other computers, says why.' : undefined; },
      folders: () => this.folders(id),
      target: () => this.target(id), server: (x) => this.server(x), install: (x) => this.install(x) ?? this.opts.installHere(x), profile: () => undefined,
      startFor: async (_, how) => { const p = this.find(id)!; await this.opts.machines()!.startServer(p.machine, p.server.id, startAnswersOf(how)); return id; },
      settled: async () => { const end = this.opts.now() + START_LIMIT_MS; while (!this.opts.closing() && this.opts.now() < end && this.target(id).kind === 'starting') await new Promise((r) => setTimeout(r, 500).unref()); },
      runKey: (x) => { const s = this.server(x); return typeof s === 'object' ? `${x}:${s.away!.run}` : undefined; },
      card: () => this.card(id), pause: this.opts.pause, closing: this.opts.closing, now: this.opts.now,
    };
  }

  // ---- model files there ----

  private missing(p: PictureServer, r: Recipe): Recipe['files'] { return r.files.filter((f) => !p.engine?.models.some((m) => m.folder === f.folder && m.name === f.name && (f.bytes === undefined || m.bytes === f.bytes))); }
  private fetch(id: string): StudioFetching {
    return {
      plan: (r) => {
        const p = this.find(id), missing = p?.engine && p.phase === 'connected' ? this.missing(p, r) : [];
        if (!p || !missing.length || r.own) return undefined;
        const can = (f: Recipe['files'][number]) => p.ours && fetchesElsewhere(f);
        const files = missing.map((f): FetchFilePlan => ({ name: f.name, role: f.role, folder: f.folder, ...(f.bytes ? { bytes: f.bytes } : {}), ...(f.source ? { source: f.source } : {}), ...(can(f) ? {} : { self: `${f.source?.gated ? 'Its publisher asks for your Hugging Face sign-in, which stays on this PC. ' : ''}Put it in the ${f.sub ? `${f.folder}/${f.sub}` : f.folder} folder of ComfyUI on ${p.label} yourself.` }) }));
        const fetchBytes = missing.filter(can).reduce((n, f) => n + f.bytes!, 0), free = p.engine!.freeBytes, busy = p.engine!.job?.state === 'working';
        const blocked = this.opts.pause?.holding() ?? addonElsewhere(r, p.label) ?? (busy ? `${p.label} is already downloading.` : free !== undefined && free < fetchBytes + 2e9 ? `${p.label} has too little free space for them.` : undefined);
        return { recipe: r.id, files, fetchCount: missing.filter(can).length, fetchBytes, ...(blocked ? { blocked } : {}), note: `They are downloaded by ${p.label} itself, to its own disk.`, ...(free !== undefined ? { room: [{ drive: p.label, freeBytes: free, neededBytes: fetchBytes, enough: free >= fetchBytes + 2e9 }] } : {}) };
      },
      view: () => this.fetchView(id),
      filesHere: (r) => { const p = this.find(id); return p?.ours && p.engine && !this.missing(p, r).length ? 'verified' : undefined; },
    };
  }
  private fetchView(id: string): FetchView | null {
    const p = this.find(id), j: EngineView['job'] = p?.engine?.job; if (!p || j?.kind !== 'models') return null;
    const list = j.files ?? [], studio = this.studios.get(id), at = this.fetching.get(id), r = studio?.recipes().find((x) => (at ? x.id === at : list.length > 0 && list.every((f) => x.files.some((y) => y.name === f.name))));
    const state = ({ working: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled' } as const)[j.state], current = list.findIndex((f) => f.received < f.bytes);
    return {
      id: `${id}-models`, recipe: r?.id ?? '', recipeName: r?.name ?? 'Model files', model: r?.model ?? 'Model files', state, step: state === 'running' ? 'download' : 'end',
      files: list.map((f) => ({ name: f.name, folder: r?.files.find((x) => x.name === f.name)?.folder ?? 'checkpoints', dir: p.label, bytes: f.bytes, receivedBytes: f.received, state: state === 'done' ? 'done' : f.received >= f.bytes ? (state === 'running' ? 'verifying' : 'done') : state === 'running' ? 'downloading' : 'stopped', ...(state === 'done' ? { verified: true } : {}) })),
      ...(current >= 0 && state === 'running' ? { current } : {}), receivedBytes: j.received, totalBytes: j.total, bytesPerSecond: null, startedAt: j.at, ...(state === 'running' ? {} : { endedAt: j.at }), ...(j.detail ? { detail: j.detail } : {}), by: 'owner',
    };
  }
  async startFetch(place: string, recipe: unknown): Promise<void> {
    const s = this.studio(place), id = PLACE.exec(place)![1]!, p = this.find(id)!, r = s.recipeOf(recipe);
    if (!r || r.own) throw coded('Choose a model.', 'BAD_REQUEST');
    if (!p.ours) throw coded(`Lattice Aspect didn’t set up ComfyUI on ${p.label}, so it doesn’t add files to it.`, 'CONFLICT');
    const addon = addonElsewhere(r, p.label);
    if (addon) throw coded(`${addon} Nothing was downloaded.`, 'CONFLICT');
    const want = this.missing(p, r).filter(fetchesElsewhere);
    if (!want.length) throw coded(`${p.label} already has the files of ${r.model} that Lattice Aspect can download.`, 'CONFLICT');
    // a file the recipe has no SHA-256 for gets the publisher's, read here, and that computer checks what it downloads by it
    const bare = want.filter((f) => !f.sha256), sums = bare.length ? await expectedSums(bare, this.opts.hub).catch((e: Error) => { throw coded(e.message, 'CONFLICT'); }) : [];
    const files = want.map((f): EngineFile => ({ name: f.name, folder: f.folder, bytes: f.bytes!, sha256: f.sha256 ?? sums![bare.indexOf(f)]!.sha256, ...f.source! }));
    this.fetching.set(id, r.id);
    await this.opts.machines()!.addModels(p.machine, files);
  }
  async cancelFetch(place: string): Promise<void> { this.studio(place); const p = this.find(PLACE.exec(place)![1]!)!; await this.opts.machines()!.cancelEngine(p.machine); }

  /** Something changed on one of the computers: a run whose ComfyUI ended ends too, and one that answers says what it has. */
  sync(): void {
    if (this.opts.closing()) return;
    for (const p of this.all()) {
      const id = awayId(p), s = p.server, job = p.engine?.job, studio = this.studios.get(id);
      if (p.phase === 'connected' && s.state !== 'unknown') this.opts.generate().awayNow(id, s.state === 'stopped' || s.state === 'failed' || s.state === 'missing' ? '' : s.run, `${this.name(p)} ended before it was finished.`);
      const was = this.jobs.get(id), is = job ? `${job.state} ${job.at}` : ''; this.jobs.set(id, is);
      if (studio && p.port) { if (was !== undefined && was !== is && job?.kind === 'models' && job.state === 'done') void studio.listingFor(id, true).catch(() => undefined); else studio.serverUp(id); }
    }
  }
  shutdown(): void { for (const s of this.studios.values()) s.shutdown(); }
}

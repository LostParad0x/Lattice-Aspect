import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import type { PauseGate } from '../../shared/pause.js';
import type { ComputeJob } from '../../shared/collab/share.js';
import type { OfferPlace } from '../../shared/compute.js';
import type { ComfyInstall, ComfyStats } from '../../shared/local-media.js';
import { MODEL_FOLDERS, cardFromComfyStats, type FolderListing } from '../../shared/local-media-recipes.js';
import type { RunPlace, StudioReport } from '../../shared/local-media-studio.js';
import { bringFiles } from './away.js';
import { VIEW_MAX_BYTES, loopback, type GenerateServer, type MediaGenerate } from './generate.js';
import { MediaStudio, type StudioHost, type StudioTarget } from './studio.js';

/**
 * Pictures and video on a computer someone in a shared project lets this person use (2026-12-22, docs/SHARED-COMPUTE.md).
 * It is a Studio like the one for the person's own other computers (away.ts), with less reach: what goes there is a shipped
 * model's name, its settings and the starting picture; the workflow is built there, and nothing there is started, stopped,
 * downloaded or looked at from here. The result comes here as a file and is then deleted there.
 */
export interface SharedPlace {
  /** Eight letters, the same after a restart; Run on names it "shared-<id>". */
  id: string;
  /** "Sam’s PC" */
  label: string;
  jobs: readonly ComputeJob[];
  /** Where it answers now, as an address on 127.0.0.1 without its last slash; absent while it can't be reached. */
  at?: { port: number; path: string };
  detail?: string;
  offer: OfferPlace;
}
export interface SharedMediaOptions {
  /** <dataDir>/local-media */
  dir: string;
  generate: () => MediaGenerate;
  places: () => readonly SharedPlace[];
  /** Ask that computer again what it has, when what is known is older than a few seconds. */
  look: (id: string) => Promise<void>;
  /** An install on this PC, for a result made here that the gallery shows beside the others. */
  installHere: (id: string) => ComfyInstall | undefined;
  pause?: PauseGate; closing: () => boolean; now: () => number; viewMaxBytes?: number;
}

const PLACE = /^shared-([a-f0-9]{8})$/, ID = /^[a-f0-9]{8}$/, BRIEF_MS = 5_000;
const GONE = 'That computer isn’t shared with you any more.';

export class SharedMedia {
  private readonly studios = new Map<string, MediaStudio>();
  constructor(private readonly opts: SharedMediaOptions) {}

  private find(id: string): SharedPlace | undefined { return this.opts.places().find((p) => p.id === id); }
  /** Whether Run on names one of these. */
  owns(place: unknown): boolean { return typeof place === 'string' && PLACE.test(place); }
  /** Whether a run went to one of these, also one that is not shared any more. */
  has(id: string): boolean { return !!this.find(id) || (ID.test(id) && fs.existsSync(this.root(id))); }
  /** What someone lets this person use for pictures or video, for Run on. */
  places(): RunPlace[] {
    return this.opts.places().map((p) => {
      const t = this.target(p.id), busy = this.studios.get(p.id)?.preparing || this.opts.generate().busyOn(p.id) || p.offer.busy;
      return { id: `shared-${p.id}`, label: p.label, kind: 'shared' as const, ready: t.kind !== 'none', ...(busy ? { busy: true as const } : {}), ...(t.kind === 'none' && t.why ? { note: t.why } : p.offer.card ? { note: p.offer.card } : {}) };
    });
  }
  studio(place: string): MediaStudio {
    const id = PLACE.exec(place)?.[1];
    if (!id || !this.find(id)) throw coded(`${GONE} Choose where to run it again.`, 'NOT_FOUND');
    let s = this.studios.get(id);
    if (!s) { fs.mkdirSync(this.root(id), { recursive: true }); s = new MediaStudio({ generate: this.opts.generate(), host: this.host(id) }); this.studios.set(id, s); }
    return s;
  }
  made(): MediaStudio[] { return [...this.studios.values()]; }
  async report(place: string): Promise<StudioReport> {
    const s = this.studio(place);
    await this.opts.look(PLACE.exec(place)![1]!).catch(() => undefined);
    return s.report();
  }

  private target(id: string): StudioTarget {
    const p = this.find(id);
    if (!p) return { kind: 'none', why: GONE };
    if (!p.at) return { kind: 'none', why: p.detail ?? `${p.label} can’t be reached now.` };
    return p.offer.ready ? { kind: 'running', profile: id, name: p.label } : { kind: 'none', why: p.offer.note ?? `${p.label} can’t make pictures right now.` };
  }
  private root(id: string): string { return path.join(this.opts.dir, 'shared', id); }
  /** Where what it made is kept here, in the shape of an install, so the gallery finds it as it finds any other. */
  install(id: string): ComfyInstall | undefined {
    if (!this.has(id)) return undefined;
    const root = this.root(id);
    return { id, kind: 'manual', folder: root, root, python: '', mainArg: 'main.py', pythonSha256: '', mainSha256: '', customNodes: [], modelPaths: [], readAt: '' };
  }
  /** That computer for the run store: undefined when this is not one of these. */
  server(id: string): GenerateServer | string | undefined {
    const p = this.find(id);
    if (!p) return this.has(id) ? GONE : undefined;
    if (!p.at) return p.detail ?? `${p.label} can’t be reached now.`;
    const at = { port: p.at.port, path: `${p.at.path}/p/${p.offer.id}` };
    return {
      name: p.label, ...at, install: this.install(id)!, ...(p.offer.card ? { card: p.offer.card } : {}),
      away: {
        label: p.label, job: true, run: 'shared',
        bring: (run, files, signal) => bringFiles(`http://127.0.0.1:${at.port}${at.path}`, path.join(this.root(id), 'output'), run, files, signal, this.opts.viewMaxBytes ?? VIEW_MAX_BYTES),
        // the person has it, or gave up on it: that computer deletes everything of it
        tidy: (_files, _inputs, promptId) => { if (promptId) void loopback(at, '/done', 'POST', { prompt_id: promptId }, BRIEF_MS, 4_096); },
      },
    };
  }
  private host(id: string): StudioHost {
    const p = () => this.find(id);
    return {
      shippedOnly: true,
      kinds: () => p()?.jobs ?? [],
      where: () => p()?.label ?? 'that computer',
      target: () => this.target(id), server: (x) => this.server(x), install: (x) => this.install(x) ?? this.opts.installHere(x), profile: () => undefined,
      startFor: async () => { throw coded('That computer starts what it needs by itself.', 'CONFLICT'); }, settled: async () => undefined,
      runKey: (x) => (typeof this.server(x) === 'object' ? `${x}:shared` : undefined),
      folders: () => { const f = p()?.offer.files; return f && Object.fromEntries(MODEL_FOLDERS.map((folder) => [folder, f[folder] ?? []])) as FolderListing; },
      card: () => { const o = p()?.offer, c = o?.card && o.memoryMib && cardFromComfyStats({ device: o.card, vramTotal: o.memoryMib * 1048576 } as ComfyStats); return c ? { ...c, sourceNote: `the card in ${p()!.label}` } : undefined; },
      pause: this.opts.pause, closing: this.opts.closing, now: this.opts.now,
    };
  }

  /** What is shared is read again, all of it: a run on a computer that is not shared any more ends here. */
  sync(): void {
    if (this.opts.closing()) return;
    for (const r of [...this.opts.generate().studioRuns()]) if (r.state === 'running' && r.away?.run === 'shared' && !this.find(r.profile)) this.opts.generate().awayNow(r.profile, '', GONE);
  }
  shutdown(): void { for (const s of this.studios.values()) s.shutdown(); }
}

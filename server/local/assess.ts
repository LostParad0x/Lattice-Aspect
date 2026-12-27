import path from 'node:path';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { HfRevisionCache, type HfCacheEntry } from './hf-cache.js';
import { OnDemandAssessmentService } from './hf-on-demand.js';
import { LocalIntelligenceStore } from './intelligence.js';
import type { CatalogReport, CatalogView } from '../../shared/local-catalog.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { HfRepoInspection } from '../../shared/local-hf-analyzer.js';
import type { HubListing } from '../../shared/local-hub.js';
import type { HubHeader, HubOpen } from '../../shared/local-hub-search.js';
import type { BenchmarkRecord } from '../../shared/local-intelligence.js';
import { buildUserModelAssessment } from '../../shared/local-assessment.js';
import { analyzeOptionsOf, buildAssessmentView, freshWords, runPlan, type AssessOptions, type AssessmentView, type BesideInput, type FreshView } from '../../shared/local-assessment-view.js';

/**
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24; docs/LOCAL-MODELS.md §29, shared/local-assessment-view.ts).
 * The service side of an opened result's assessment, which routes.ts hubOpened calls for the panel, the agents'
 * local_models_open and the voice alike:
 *
 *  - One OnDemandAssessmentService per app: every open's reads run in one of its three slots under one 15 s deadline.
 *  - The saved copy: each public, ungated repository's inspection is kept by repo@commit (hf-cache.ts, under
 *    data/local-intelligence/hf-cache). It answers a selector's change, a pause and an outage, with its date and commit. A
 *    gated or private repository's inspection is never kept, so nothing read with the owner's token reaches an agent.
 *  - Measured evidence (intelligence.ts: the shipped ledger, the catalog's runs and the owner's *.intel.json files). Only a
 *    record Lattice Aspect wrote itself counts as measured on this PC; slice 1 writes none, so every this-PC claim (a user
 *    file's included) is passed as measured on another PC (elsewhereOnly).
 * Only the repository's name goes to Hugging Face; no fact about this PC leaves it.
 */

export interface Assessor {
  cache: HfRevisionCache;
  intelligence: LocalIntelligenceStore;
  service: OnDemandAssessmentService;
  /** The owner's open sheet (M2, review of 2026-11-24): his page's last read, gated and private repositories included, so a
   * selector's change is worked out from it with nothing sent. In memory only, one at a time, OWNER_COPY_MS at most; never
   * written to disk and never read by an agent or the voice (only hubOpened's ownerPage path reads it). */
  owner?: { read: OpenRead; at: number };
}
/** How long the owner's open sheet is answered from memory. */
export const OWNER_COPY_MS = 10 * 60_000;
const assessors = new WeakMap<AppContext, Assessor>();

/** One assessor per app, so the three slots and the saved copies hold for every caller. Tests pass their own. */
export function localAssessor(ctx: AppContext, opts: { replace?: Assessor; catalog?: () => CatalogView } = {}): Assessor {
  if (opts.replace) assessors.set(ctx, opts.replace);
  let a = assessors.get(ctx);
  if (!a) {
    const cache = new HfRevisionCache({ dataDir: ctx.config.dataDir });
    const intelligence = new LocalIntelligenceStore({ dataDir: ctx.config.dataDir, includeShipped: true, ...(opts.catalog ? { catalog: opts.catalog } : {}) });
    a = { cache, intelligence, service: new OnDemandAssessmentService({ cache, intelligence }) };
    assessors.set(ctx, a);
  }
  return a;
}

/** Every record's this-PC claim not written by Lattice Aspect itself (intelligence.isAppWritten) is read as measured
 * elsewhere, so a user-dropped *.intel.json file can never promote itself to "Verified on this PC". */
export function elsewhereOnly(records: readonly BenchmarkRecord[], isAppWritten: (r: BenchmarkRecord) => boolean = () => false): BenchmarkRecord[] {
  return records.map((r) => (r.provenance.measuredOnThisPc && !isAppWritten(r) ? { ...r, provenance: { ...r.provenance, measuredOnThisPc: false, ...(r.provenance.evidenceTier === 'first-party-local' ? { evidenceTier: 'published-benchmark' as const } : {}) } } : r));
}

/** What an open read, from Hugging Face just now or from the saved copy. authenticated: read with the owner's token
 * (only ever on the owner's sheet). */
export interface OpenRead { listing: HubListing; header: HubHeader | null; inspection: HfRepoInspection; metadataSources: string[]; at: string; authenticated?: boolean }

/** Keep a public, ungated repository's inspection as its saved copy; whether it was kept. A gated or private repository's
 * is never kept: its header may have been read with the owner's token, and the saved copy answers agents too. */
export function keepCopy(a: Assessor, read: OpenRead): boolean {
  if (read.listing.gated || read.listing.private || read.authenticated || !read.inspection.sha) return false;
  return a.cache.put({ repo: read.listing.repo, sha: read.inspection.sha, inspection: read.inspection, metadataSources: read.metadataSources, fetchNotes: [] });
}

/** The owner's open sheet is this read (replacing any other). Called only from the owner's page. */
export function holdOwnerCopy(a: Assessor, read: OpenRead, now = Date.now()): void { a.owner = { read, at: now }; }
/** The owner's open sheet for a repository, while it is fresh; dropped once it is not. Read only from the owner's page. */
export function ownerCopy(a: Assessor, repo: string, now = Date.now()): OpenRead | null {
  const o = a.owner;
  if (!o) return null;
  if (now - o.at > OWNER_COPY_MS) { a.owner = undefined; return null; }
  return o.read.listing.repo.toLowerCase() === repo.toLowerCase() ? o.read : null;
}
/** The sheet closed: the owner's copy is dropped. */
export const dropOwnerCopy = (a: Assessor): void => { a.owner = undefined; };

/** The saved copy of a repository, as an open's read: the file list and first megabyte rebuilt from the inspection. */
export function savedRead(a: Assessor, repo: string): OpenRead | null {
  const e: HfCacheEntry | null = a.cache.getLatest(repo);
  if (!e) return null;
  const i = e.inspection;
  const files = i.siblings.filter((s) => !(s.path === 'model.safetensors' && !s.sha256 && e.metadataSources.includes('hf-file:model.safetensors.index.json'))).map((s) => ({ path: s.path, bytes: s.bytes, sha256: s.sha256 ?? null }));
  const stated = i.hfGguf ? { ...(i.hfGguf.contextLength ? { contextTokens: i.hfGguf.contextLength } : {}), ...(i.hfGguf.total ? { parameters: i.hfGguf.total } : {}), ...(i.hfGguf.architecture ? { architecture: i.hfGguf.architecture } : {}) } : undefined;
  const listing: HubListing = {
    repo: i.repo, revision: 'main', sha: e.sha, gated: i.gated ?? false, licence: i.licence ?? null, files, truncated: false, skipped: 0,
    ...(stated && Object.keys(stated).length ? { stated } : {}),
    extra: { pipelineTag: i.pipelineTag ?? null, libraryName: i.libraryName ?? null, tags: i.tags ?? [], baseModel: i.baseModel ?? null, safetensors: i.safetensors ?? null },
  };
  const file = e.metadataSources.find((m) => m.startsWith('hf-range-1mb:'))?.slice('hf-range-1mb:'.length);
  const header: HubHeader | null = file ? { file, facts: i.ggufHeader ?? null, readBytes: 0 } : null;
  return { listing, header, inspection: i, metadataSources: e.metadataSources, at: e.cachedAt, authenticated: false };
}

/** The smallest vision projector's size, for the projector selector. */
const projectorBytesOf = (listing: HubListing): number | null => listing.files.filter((f) => /mmproj/i.test(f.path) && f.bytes).map((f) => f.bytes!).sort((x, y) => x - y)[0] ?? null;

/** Refused while paused when there is no saved copy: nothing is sent. */
export const pausedNoCopy = (held: string, repo: string) => coded(`${held} Nothing was sent to Hugging Face, and ${repo} has no saved copy on this PC yet.`, 'PAUSED');

/** The assessment of an opened result: the run worked out from the window ladder, the analyser asked with that run, the view. */
export function assessmentOf(a: Assessor, i: { read: OpenRead; open: HubOpen; hardware: HardwareProfile | null; catalog: CatalogReport | null; options: AssessOptions; file?: string; fresh: { status: FreshView['status']; reason?: string }; owner: boolean; authenticated: boolean; termsNotAccepted?: boolean; capabilities?: { flashAttention: boolean } | null; beside?: BesideInput | null }): AssessmentView {
  const { read, open, hardware } = i;
  // the build's cached capabilities (the estimator's branch): the page plans flash attention as every other screen does; the
  // library and the download folder: a vision projector already beside the model is one set-up loads (besideProjector)
  const plan = runPlan({ open, header: read.header, hardware, catalog: i.catalog, options: i.options, projectorBytes: projectorBytesOf(read.listing), ...(i.file ? { file: i.file } : {}), capabilities: i.capabilities ?? null, beside: i.beside ?? null });
  // a gated repository the owner's token opened is judged as the owner sees it
  const inspection: HfRepoInspection = i.authenticated && read.listing.gated ? { ...read.inspection, gated: false } : read.inspection;
  const assessment = buildUserModelAssessment(inspection, hardware, elsewhereOnly(a.intelligence.benchmarksForRepo(read.listing.repo), (r) => a.intelligence.isAppWritten(r)), {
    cacheStatus: i.fresh.status === 'live' ? 'live' : 'cached-offline-stale', cachedAt: read.at, revision: read.listing.sha, metadataSources: read.metadataSources, requestedOptions: analyzeOptionsOf(plan, i.options, i.capabilities ?? null),
  });
  const fresh: FreshView = { status: i.fresh.status, at: read.at, commit: read.listing.sha, says: freshWords(i.fresh.status, read.at, read.listing.sha, i.fresh.reason) };
  // H1: app-recorded server starts show only as an evidence sheet under Show the working, never feeding fit or verdict
  const chosenFile = plan.choice?.files[0]?.path ? path.basename(plan.choice.files[0].path) : undefined;
  const starts = a.intelligence.startsMatching({ repo: read.listing.repo, ...(chosenFile ? { file: chosenFile } : {}) });
  return buildAssessmentView({ assessment, open, plan, hardware, options: i.options, fresh, owner: i.owner, ...(i.termsNotAccepted ? { termsNotAccepted: true } : {}), ...(starts.length ? { starts } : {}) });
}

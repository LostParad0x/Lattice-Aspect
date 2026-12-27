import os from 'node:os';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { DEFAULT_STRATA_URL } from '../config.js';
import { resolveEndpoints, withLiveEndpoints, type LocalEndpointConfig } from './endpoints.js';
import { MACHINE_ID, isMachineEndpoint, startAnswersOf } from '../../shared/machines.js';
import { isSharedEndpoint } from '../../shared/compute.js';
import { elsewhere } from '../compute/attach.js';
import { LocalServers } from './servers.js';
import { HardwareProfiler } from './hardware.js';
import { BackendDetector } from './detect.js';
import { bodyLimit } from 'hono/body-limit';
import { CATALOG_MAX_BYTES, LocalCatalog } from './catalog.js';
import { sameKey } from '../lib/page-key.js';
import { catalogSet, hubLook } from '../../shared/local-hub.js';
import { LOCAL_ENDPOINT_ID } from '../../shared/local-runtimes.js';
import fs from 'node:fs';
import path from 'node:path';
import { readDrive, type OneClickDeps } from './oneclick.js';
import { addLocalToTeam, localTeam } from './team.js';
import { oneClickFolders, profileDisplayName, sizeText, windowFrom } from '../../shared/local-oneclick.js';
import { catalogRepos, hubRefProblem, markHere, openView, type HubOpen, type HubTarget } from '../../shared/local-hub-search.js';
import { downloadActive, normaliseSha256, setActive } from '../../shared/local-models.js';
import { DEFAULT_SLOTS } from '../../shared/local-hardware.js';
import { cardByName, catalogModelsFor, countedCards, engineChoices, pinCard, resolveCard } from '../../shared/local-setup.js';
import { ASSESS_BODY_MAX, COMPARE_MAX_TARGETS, COMPARE_RANKED_BY, NOT_FOUND_WHY, TERMS_NOT_ACCEPTED_WHY, assessBodySchema, assessOptionsSchema, buildEvidenceView, compareBodySchema, rankCompared, targetOf, type AssessOptions, type AssessmentView, type CompareItemView, type CompareResultView, type EvidenceQuery, type EvidenceView, type FreshView } from '../../shared/local-assessment-view.js';
import type { IntelBackend, IntelOsFamily } from '../../shared/local-intelligence.js';
import { assessmentOf, dropOwnerCopy, elsewhereOnly, holdOwnerCopy, keepCopy, localAssessor, ownerCopy, pausedNoCopy, savedRead, type OpenRead } from './assess.js';
import type { VerifiedStartEvent } from './profiles.js';
import { ON_DEMAND_DEFAULTS } from './hf-on-demand.js';

/**
 * The Local endpoints' servers (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8):
 *   GET  /api/local/endpoints            every endpoint's state (not running, starting, running with its models, failed)
 *   GET  /api/local/endpoints/:id        one endpoint's state
 *   POST /api/local/endpoints/:id/start  run its configured launcher (nothing from the request becomes a command)
 *   POST /api/local/endpoints/:id/stop   run its configured clean stop, only where one is configured
 * The changes need the page key (the app's originGuard) and, as every managed change, this start's approval token and
 * the app's own Origin. The id is the only input; an id that is not configured is NOT_FOUND.
 *
 * Local models (upgrade plan 4.1, 2026-11-10):
 *   GET  /api/local/hardware[?fresh=1]   this PC's graphics cards, memory and acceleration routes, each fact with its
 *                                        source and an "as of" time; kept a minute, read again with fresh=1 (one
 *                                        reading at a time, and never twice within a few seconds). Read-only commands.
 *
 * Backend detection (upgrade plan 4.2, 2026-11-10):
 *   GET  /api/local/backends             the last detection report (null before the first), and whether one runs now.
 *                                        Never starts a check.
 *   POST /api/local/backends/check       run a check, { fresh?: boolean }: kept five minutes unless fresh, one pass at a
 *                                        time. It starts read-only commands and loopback requests, so it holds what a
 *                                        change holds: the page key, this start's approval token and the app's Origin.
 *
 * Launch profiles (upgrade plan 4.4, 2026-11-10; profiles.ts):
 *   GET  /api/local/profiles             every profile with its state, its full command and the catalog's backends.
 *                                        Runs nothing.
 *   POST /api/local/profiles             add one; POST /api/local/profiles/:id changes one; …/:id/delete removes one
 *   POST /api/local/profiles/:id/start   run its argument list (no shell), refused while paused or its port is in use
 *   POST /api/local/profiles/:id/stop    end the server this service started for it, and nothing else
 *   POST /api/local/profiles/:id/health  one GET of the backend's health route on 127.0.0.1
 *   Each POST holds the page key, this start's approval token and the app's Origin.
 *
 * Server settings in depth (cockpit plan C2, 2026-11-21; capabilities.ts):
 *   POST /api/local/profiles/capabilities  { executable }: what that llama.cpp build can do, from its own --help (kept
 *                                          by path, size and time; else one run, 15 s)
 *   POST /api/local/profiles/devices       { executable }: the devices that build reports (--list-devices, 20 s)
 *   Both start a process, so each holds the page key, this start's approval token and the app's Origin, and is refused
 *   while Agentic OS is paused. The program must be llama-server by name and exist (the profiles' own check).
 *
 * The model manager (upgrade plan 4.3, 2026-11-10; models.ts):
 *   GET  /api/local/models[?fresh=1]          the library's folders, each model file with its header's facts and the
 *                                             profiles that name it, disk use, free space, and the download; kept 15 s.
 *                                             Reads files only.
 *   GET  /api/local/models/download           the current or last download, and (cockpit plan C3) the current or last set
 *                                             as `set`, for following their progress
 *   POST /api/local/models/folders            { add: path } or { remove: path }: the list only, never a file
 *   POST /api/local/models/download           { url, folder, fileName?, sha256? }: one at a time, never while paused
 *   POST /api/local/models/download/cancel    stops it, keeping its part for a resume
 *   POST /api/local/models/partials/discard   { folder, fileName }: deletes a part Agentic OS kept, and nothing else
 *   Each POST holds the page key, this start's approval token and the app's Origin. Removing a model file is not offered.
 *
 * Hugging Face as a model source (cockpit plan C3, 2026-11-22; hub.ts, shared/local-hub.ts):
 *   POST /api/local/models/hub/files          { repo, revision? }: one GET of that public repository's file list at
 *                                             huggingface.co (no sign-in), answered as choices with a fit from the
 *                                             hardware reading already held. A POST because it reaches the network.
 *   POST /api/local/models/hub/download       { repo, revision (the 40-hex commit), files: [{ path, bytes, sha256 }],
 *                                             folder, checkExisting? }: a set, one file after another through the download
 *                                             above, never beside it and never while paused
 *   POST /api/local/models/hub/cancel         stops the set, keeping its finished files and the part of the one it was on
 *   POST /api/local/models/catalog/download   { model, folder, roles? }: a catalog model's set, with its own files and hashes
 *   Each holds the page key, this start's approval token and the app's Origin.
 *
 * Find a model on Hugging Face (2026-11-22; docs/LOCAL-MODELS.md §24, shared/local-hub-search.ts):
 *   POST /api/local/models/hub/search         { term?, sort?: 'downloads' | 'updated', task?: 'chat' | 'vision' }: one GET of
 *                                             Hugging Face's public model search, GGUF repositories only, at most 30, with the
 *                                             task as its pipeline_tag (2026-11-24); with no term, the starting list, asked
 *                                             once per sort and task while the service runs
 *   POST /api/local/models/hub/open           { repo }: its file list and the first megabyte of one model file (the layer
 *                                             facts), answered as each choice's fit and window on this PC, the pick and why,
 *                                             and where Download puts it. Kept for the two below.
 *   POST /api/local/models/hub/get            { repo, revision, choice }: Download. The choice's model files from the result
 *                                             opened (never from the request), into the folder the one-press setup uses
 *                                             (made and added to the library on the press, after the space check), through
 *                                             the set download above; never while paused
 *   Download and set up is POST /api/local/oneclick/start { hub: { repo, revision, choice } } (below).
 *   Each holds the page key, this start's approval token and the app's Origin.
 *
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24; docs/LOCAL-MODELS.md §29, assess.ts):
 *   POST /api/local/models/hub/open           also takes a Hugging Face link as repo, and options (the selectors); answers with
 *                                             `assessment` as well (shared/local-assessment-view.ts)
 *   POST /api/local/models/hub/assess         { target, options?, refresh? }: { assessment, opened }, from the saved copy
 *                                             unless refresh or there is none (then as open)
 *   POST /api/local/models/hub/close          the sheet closed: the owner's in-memory copy of it is dropped; sends nothing.
 *                                             Saving, replacing or removing the token drops it too (2026-11-24)
 *   Each body is at most 4 KiB; each holds the page key, this start's approval token and the app's Origin. Each open runs in
 *   one of three slots under one 15 s deadline; while paused only a kept copy answers and nothing is sent. A selector's change
 *   is answered from the owner's open sheet (his page only, in memory, 10 minutes) or the saved copy on disk (public, ungated
 *   repositories); with neither, it reads the file list and the first megabyte again.
 *
 * The catalog (cockpit plan C1, 2026-11-21; catalog.ts):
 *   GET  /api/local/catalog                   the shipped entries and the user's own files (data/local-catalog/*.json),
 *                                             validated and merged, each engine and profile with its verdict against the
 *                                             hardware reading already held (none: null), the problems and the folder;
 *                                             kept 15 s. Reads files only: never starts a hardware reading or a process.
 *                                             Since C6 it also lists the user's files, each with how many entries it gave.
 *
 * The owner's own builds (cockpit plan C6, 2026-11-22; catalog.ts):
 *   POST /api/local/catalog/files             { name, content }: add a catalog file of the owner's (a bare *.json name not
 *                                             taken yet, the file's text, at most 1 MiB). Written only when it validates
 *                                             with no problem at all; otherwise the problems are the answer and nothing is
 *                                             written. A file there is never replaced or edited.
 *   POST /api/local/catalog/files/remove      { name }: remove one plain file directly in that folder, never a link
 *   Each holds the page key, this start's approval token and the app's Origin. Adding a file adds entries: it installs,
 *   downloads and starts nothing.
 *
 * Engines, native (cockpit plan C4, 2026-11-22; engines.ts, releases.ts):
 *   GET  /api/local/engines                   the engines folder and its free space, each catalog engine with its verdict,
 *                                             whether it is installable here, its installs, its last check, hipblas.dll for
 *                                             a ROCm build, winget's two lines or the installer page; the install that runs
 *                                             or the last; Ollama, LM Studio and Strata from the last detection. Reads
 *                                             files and state only: starts nothing and asks no other machine.
 *   POST /api/local/engines/folder            { path }: choose the engines folder (the folder rules in engines.ts)
 *   POST /api/local/engines/check             { engine }: one read of its ten newest releases at api.github.com, and the
 *                                             newest that holds the engine's files
 *   POST /api/local/engines/install           { engine, tag }: read the releases again and choose again (the tag the page's
 *                                             Check showed is only compared: a newer choice refuses), download, unpack,
 *                                             check, put in place;
 *                                             one at a time, never beside a model download or a set, never while paused
 *   POST /api/local/engines/cancel            stops the install at whatever step it is on; nothing is left half installed
 *   POST /api/local/engines/remove            { engine, tag }: deletes that recorded build's folder, and nothing else
 *   Each holds the page key, this start's approval token and the app's Origin, and is refused while Agentic OS is paused.
 *
 * The one-click setup (2026-11-22; oneclick.ts, shared/local-oneclick.ts, docs/LOCAL-MODELS.md §23):
 *   GET  /api/local/oneclick[?model=&folder=] the plan for this PC (the model, its speed here, the download, the space it
 *                                             needs and has, the folders, each step with its size) and the run, current or
 *                                             last. Reads state only: starts, fetches and writes nothing.
 *   POST /api/local/oneclick/start            { model?, folder? }: the press. The plan is made again from what is true now;
 *                                             refused unless it can start. Then the six steps run in order, each through the
 *                                             call a tab makes (above).
 *   POST /api/local/oneclick/retry            resume at the step that did not finish
 *   POST /api/local/oneclick/cancel           stop the step under way through its own Cancel or Stop
 *   Each POST holds the page key, this start's approval token and the app's Origin; start and retry are refused while
 *   Agentic OS is paused.
 *
 * A running model joins the team (2026-11-23; team.ts, shared/local-team.ts, docs/LOCAL-MODELS.md §26):
 *   GET  /api/local/team                      every Local · Strata agent bound to an endpoint (the card offers to open it)
 *   POST /api/local/team                      { endpoint, projectId?, idempotencyKey? }: one managed Local · Strata agent on
 *                                             that running endpoint, with New agent's own permissions; sends nothing
 *   The POST holds the page key, this start's approval token and the app's Origin.
 * Since 2026-11-23 GET /api/local/endpoints also lists each launch profile whose server is not answering (its state, and its
 * own Start), and /api/local/endpoints/:id/start and /stop take a profile's endpoint through the profile's own Start and Stop.
 */

const servers = new WeakMap<AppContext, LocalServers>();
const hardware = new WeakMap<AppContext, HardwareProfiler>();
/** One profiler per app, so its minute's cache and its one-at-a-time hold for every caller. Tests pass their own. */
export function localHardware(ctx: AppContext, replace?: HardwareProfiler): HardwareProfiler {
  if (replace) hardware.set(ctx, replace);
  let h = hardware.get(ctx);
  if (!h) { h = new HardwareProfiler(); hardware.set(ctx, h); }
  return h;
}
const catalogs = new WeakMap<AppContext, LocalCatalog>();
/** One catalog per app, so its 15 s hold for every caller. Tests pass their own. */
export function localCatalog(ctx: AppContext, replace?: LocalCatalog): LocalCatalog {
  if (replace) catalogs.set(ctx, replace);
  let c = catalogs.get(ctx);
  if (!c) { c = new LocalCatalog({ dataDir: ctx.config.dataDir }); catalogs.set(ctx, c); }
  return c;
}
const detectors = new WeakMap<AppContext, BackendDetector>();
/** One detector per app, so its five minutes and its one pass at a time hold for every caller. Tests pass their own. */
export function localDetector(ctx: AppContext, replace?: BackendDetector): BackendDetector {
  if (replace) detectors.set(ctx, replace);
  let d = detectors.get(ctx);
  if (!d) { d = new BackendDetector({ endpoints: () => configuredEndpoints(ctx), managed: () => ctx.localEngines?.managedPrograms() ?? [] }); detectors.set(ctx, d); }
  return d;
}
/** The endpoints as configured now: the resolved list, which is empty on an install that names no model server (upgrade
 * plan 1.10); or, for a configuration built without a list (a test, a setup from before WP11c), its one address. */
export const configuredEndpoints = (ctx: AppContext): readonly LocalEndpointConfig[] => ctx.config.local?.endpoints ?? resolveEndpoints(undefined, ctx.config.local?.strataUrl ?? DEFAULT_STRATA_URL).endpoints;
/** The configured endpoints, then those of launch profiles whose servers answer now (upgrade plan 4.4): the list New agent
 * offers and the usage row reads. A profile's endpoint has no launcher, so it never shows a Start of its own there. */
export const usableEndpoints = (ctx: AppContext): readonly LocalEndpointConfig[] => withLiveEndpoints(configuredEndpoints(ctx), '', [...(ctx.localProfiles?.endpoints() ?? []), ...(ctx.machines?.endpoints() ?? []), ...(ctx.sharedCompute?.endpoints() ?? [])]) ?? [];
/** What the one-click setup reads (oneclick.ts), each asked through ctx when it is needed, so a replaced service (a
 * test's) is the one used. The default folders go under the user's home: the home the service's per-user paths were
 * worked out from (config.paths.home, lib/user-paths.ts), so a test or a stand-in that sets its own never points at the
 * real one (2026-11-22). */
export function oneClickDeps(ctx: AppContext): OneClickDeps {
  return {
    home: ctx.config.paths?.home ?? os.homedir(),
    hardware: () => localHardware(ctx).latest(),
    catalog: () => localCatalog(ctx).report(localHardware(ctx).latest()),
    detection: () => localDetector(ctx).latest(),
    engines: () => ctx.localEngines,
    models: () => ctx.localModels,
    profiles: () => ctx.localProfiles,
    endpoints: () => usableEndpoints(ctx),
    paused: () => ctx.pause.holding(),
    hubPick: (ref, opts) => { if (!ctx.localModels) throw coded('The model manager is not available in this service.', 'UNAVAILABLE'); return ctx.localModels.hubPick(ref, opts); },
    devices: (exe) => ctx.localProfiles?.capabilities?.devices(exe),
    capabilities: (exe) => ctx.localProfiles?.capabilities?.cached(exe),
  };
}

/** The cached --help read of the llama.cpp build the walk and the one-press setup would use (P2, 2026-11-24), so every
 * screen plans flash attention as they do. Read from the capabilities cache only: a page load never starts a process. */
export async function walkCapabilities(ctx: AppContext): Promise<{ flashAttention: boolean } | undefined> {
  const engines = (await ctx.localEngines?.report().catch(() => null)) ?? null;
  const have = engineChoices(engines, localDetector(ctx).latest())[0];
  const caps = have ? ctx.localProfiles?.capabilities?.cached(have.program) : undefined;
  return caps ? { flashAttention: caps.flashAttention } : undefined;
}

/** Where Download puts a Hugging Face choice (2026-11-22): the folder the one-press setup uses for models (the library's
 * first folder, else <home>\Lattice Aspect\models), whether it is in the library, and its drive's free space. */
export async function hubTarget(ctx: AppContext): Promise<HubTarget> {
  const library = (await ctx.localModels?.report().catch(() => null)) ?? null;
  const f = oneClickFolders({ home: oneClickDeps(ctx).home, library, engines: null });
  const d = await readDrive(f.models);
  return { folder: f.models, inLibrary: f.modelsInLibrary, drive: d.drive, freeBytes: d.freeBytes };
}
/** Find a model on Hugging Face (2026-11-22): the search, each result named with the catalog model it is; the panel's and the
 * agents' one way. task (2026-11-24): the panel's filter for what the model is for, sent as Hugging Face's own task filter
 * (pipeline_tag) by name; agents and the voice search without it. */
export function hubSearchFor(ctx: AppContext, term: unknown, sort: unknown, task?: unknown) {
  if (!ctx.localModels) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  // while paused the search is held as the open is (2026-11-24, L2): the starting list already asked answers, saying so;
  // anything else is refused, and nothing is sent
  const held = ctx.pause.holding();
  if (held) {
    const kept = term === undefined || term === null || (typeof term === 'string' && !term.trim()) ? ctx.localModels.hubSearchKept(sort, task) : undefined;
    if (kept) return Promise.resolve({ ...kept, paused: true });
    throw coded(`${held} Nothing was sent to Hugging Face: the search runs once Lattice Aspect is no longer paused.`, 'PAUSED');
  }
  return ctx.localModels.hubSearch(term, sort, catalogRepos(localCatalog(ctx).report(localHardware(ctx).latest())), task);
}
const watchedProfiles = new WeakSet<NonNullable<AppContext['localProfiles']>>();

/** Infer the llama.cpp backend from a launch profile's devices/executable (defaulting to vulkan on discrete GPUs). */
function inferProfileBackend(p: VerifiedStartEvent['profile']): IntelBackend {
  const dev = (p.devices ?? '').toLowerCase();
  if (/cuda/.test(dev)) return 'cuda';
  if (/rocm|hip/.test(dev)) return 'hip';
  if (/sycl/.test(dev)) return 'sycl';
  if (/metal/.test(dev)) return 'metal';
  if (/vulkan/.test(dev)) return 'vulkan';
  if (dev === 'none' || dev === 'cpu') return 'cpu';
  const exe = (p.executable ?? '').toLowerCase();
  if (/cuda/.test(exe)) return 'cuda';
  if (/rocm|hip/.test(exe)) return 'hip';
  if (/sycl/.test(exe)) return 'sycl';
  return 'vulkan';
}

/** Extract a GGUF quant token from a filename when the header wasn't read. */
function quantFromFile(fileName: string): string | undefined {
  const m = /(UD-I?Q\d_[A-Z0-9_]+|I?Q\d_[A-Z0-9_]+|MXFP4|BF16|F16|FP16|FP8)(?:-\d+-of-\d+)?\.gguf$/i.exec(fileName);
  return m?.[1]?.toUpperCase();
}

/** Record an app-owned start entry in local-starts/starts.json once a llama.cpp server Lattice Aspect started answers /health + /props (evidence sheet only; never promotes verdict or fit). */
export async function recordProfileVerifiedStart(ctx: AppContext, ev: VerifiedStartEvent): Promise<void> {
  const hw = localHardware(ctx).latest();
  const cards = hw ? countedCards(hw) : [];
  const p = ev.profile;
  const firstDev = (p.devices ?? '').split(',').map((s) => s.trim()).find(Boolean);
  const devMatch = firstDev ? ev.deviceNames?.find((d) => d.id.toLowerCase() === firstDev.toLowerCase()) : undefined;
  const card = (devMatch ? cardByName(cards, devMatch.name) : undefined)
    ?? (p.cardName ? cardByName(cards, p.cardName) : undefined)
    ?? (p.card ? resolveCard(hw, p.card) : undefined)
    ?? (cards.length === 1 ? cards[0] : undefined);
  const gpuFact = card && hw ? hw.gpus.find((g) => g.id === card.id) : undefined;
  const gpuName = card?.name ?? p.cardName ?? devMatch?.name ?? 'Unknown GPU';
  const gpuVendor = card?.vendor ?? 'other';
  const vramGiB = card?.totalBytes ? card.totalBytes / 1024 ** 3 : 1;
  const plat = hw?.platform ?? process.platform;
  const osFamily: IntelOsFamily = plat === 'win32' ? 'windows' : plat === 'linux' ? 'linux' : plat === 'darwin' ? 'macos' : 'unknown';

  const samePath = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
  const libReport = await ctx.localModels?.report(false).catch(() => null) ?? null;
  const libModel = libReport?.models.find((m) => samePath(m.path, p.model));
  const catalogReport = localCatalog(ctx).report(hw);
  const catModel = libModel ? catalogModelsFor(libModel, catalogReport)[0] : undefined;
  const fileName = libModel?.fileName ?? path.basename(p.model);
  let fileBytes = libModel?.bytes;
  if (!fileBytes) { try { fileBytes = fs.statSync(p.model).size; } catch { /* leave unset */ } }
  const repo = libModel?.record?.repo ?? (catModel?.source.kind === 'huggingface' ? catModel.source.repo : undefined);
  const revision = libModel?.record?.revision;
  const sha256 = libModel?.record?.verified && libModel.record.holds ? libModel.record.sha256 : undefined;
  const quantization = libModel?.header?.facts?.quantization ?? quantFromFile(fileName);
  const build = p.executable ? (path.basename(path.dirname(p.executable)) || 'llama.cpp') : 'llama.cpp';

  assessorFor(ctx).intelligence.recordLocalStart({
    modelId: catModel?.id ?? repo ?? fileName,
    ...(repo ? { repo } : {}),
    ...(revision ? { revision } : {}),
    ...(fileName ? { fileName } : {}),
    ...(fileBytes ? { fileBytes } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(quantization ? { quantization } : {}),
    gpuName,
    gpuVendor,
    ...(gpuFact?.deviceId ? { gpuDeviceId: gpuFact.deviceId } : {}),
    vramGiB,
    osFamily,
    backend: inferProfileBackend(p),
    build,
    requestedContextTokens: p.contextTokens ?? ev.servedWindow,
    servedContextTokens: ev.servedWindow,
    kvCacheType: p.kvCacheType ?? 'f16',
    flashAttention: p.flashAttention ?? 'auto',
    slots: ev.slots ?? p.concurrentRequests ?? DEFAULT_SLOTS,
    ...(ev.vision !== undefined ? { vision: ev.vision } : {}),
    loadSeconds: ev.loadSeconds,
    profileId: p.id,
    recordedAt: ev.recordedAt,
  });
}

/** Attach the start-recording listener once per LaunchProfiles instance (never touches server/app.ts). */
export function watchVerifiedStarts(ctx: AppContext): void {
  const lp = ctx.localProfiles;
  if (!lp || watchedProfiles.has(lp)) return;
  watchedProfiles.add(lp);
  lp.onVerifiedStart((ev) => { void recordProfileVerifiedStart(ctx, ev).catch(() => undefined); });
}

/** Zero-network evidence lookup (Model Intelligence slice 4, 2026-11-25): reads only local intelligence store (with
 * elsewhereOnly applied), app-owned local starts (stamped with this installation's id), and any saved HF copy on disk. */
export function evidenceFor(ctx: AppContext, raw: EvidenceQuery): EvidenceView {
  const repo = typeof raw.repo === 'string' && raw.repo.trim().length > 0 && raw.repo.trim().length <= 200 ? raw.repo.trim() : undefined;
  const revision = typeof raw.revision === 'string' && /^[a-f0-9]{40}$/i.test(raw.revision.trim()) ? raw.revision.trim().toLowerCase() : undefined;
  const file = typeof raw.file === 'string' && raw.file.trim().length > 0 && raw.file.trim().length <= 300 ? path.basename(raw.file.trim()) : undefined;
  const sha256 = normaliseSha256(raw.sha256);
  const query: EvidenceQuery = { ...(repo ? { repo } : {}), ...(revision ? { revision } : {}), ...(file ? { file } : {}), ...(sha256 ? { sha256 } : {}) };
  const a = assessorFor(ctx);
  const matched = elsewhereOnly(a.intelligence.recordsMatching(query), (r) => a.intelligence.isAppWritten(r));
  const starts = a.intelligence.startsMatching(query);
  const cached = repo ? a.cache.getLatest(repo) : null;
  const savedCopy = cached ? { at: cached.cachedAt, commit: cached.sha, repo: cached.inspection.repo, metadataSources: cached.metadataSources } : null;
  return buildEvidenceView({ query, records: matched, starts, hardware: localHardware(ctx).latest(), savedCopy });
}

/** The app's one assessor, always made with the catalog's measured runs (2026-11-24): whichever route asks first after a
 * start (close, the token's routes or an open) makes the same one, so "close" first never leaves the runs out. */
export const assessorFor = (ctx: AppContext) => {
  watchVerifiedStarts(ctx);
  return localAssessor(ctx, { catalog: () => localCatalog(ctx).read().catalog });
};
/**
 * An opened result (2026-11-22): its file list and first megabyte, judged for this PC with the pick and where Download puts
 * it; the panel's, the agents' and the voice's one way. Only the owner's page passes ownerPage: true (M1).
 *
 * "Can it run here?" (2026-11-24, docs/LOCAL-MODELS.md §29): it takes a Hugging Face link as well as owner/name, and answers
 * with `assessment` (shared/local-assessment-view.ts) as well. The open's reads (the file list once, the first megabyte once,
 * and only the tiny config files a repository has) run in one of three slots under one 15 s deadline (assess.ts). saved: a
 * selector changed, so the saved copy answers and nothing is asked of Hugging Face (when there is one). While Lattice Aspect is
 * paused only the saved copy answers, and nothing is sent; when Hugging Face cannot be reached in time, the saved copy answers
 * with its date and commit, and without one the reason is the answer.
 */
/** Build the HubOpen + AssessmentView pair from an already-read OpenRead (shared by hubOpened and strict hubSavedOpen). */
async function assessOpenedRead(
  ctx: AppContext,
  lib: NonNullable<AppContext['localModels']>,
  a: ReturnType<typeof assessorFor>,
  target: { repo: string; file?: string },
  read: OpenRead,
  fresh: { status: FreshView['status']; reason?: string },
  opts: { ownerPage: boolean; options?: AssessOptions; held?: string | null },
): Promise<{ open: HubOpen; assessment: AssessmentView; termsNotAccepted: boolean }> {
  const hw = localHardware(ctx).latest();
  // a choice already in the library is marked (2026-11-23): its card offers Set it up without a download
  const library = (await lib.report().catch(() => null)) ?? null;
  // the owner's own answer for a repository his token read (decision G1); never an agent's or the voice's
  const authenticated = opts.ownerPage && (read.authenticated === true || (!opts.held && (await lib.hubAuthenticated())));
  const catalog = localCatalog(ctx).report(hw);
  // the card chosen in Find a model (2026-11-24): every choice's fit and the pick are judged for that card alone; the
  // assessment keeps the whole reading, so its selector still lists every card
  const chosen = opts.options?.card && hw ? resolveCard(hw, opts.options.card) : undefined;
  const judged = chosen && hw ? pinCard(hw, chosen.id) : hw;
  // the cached engine capabilities (the estimator's branch, 2026-11-25): the same flash-attention decision as the other screens
  const capabilities = await walkCapabilities(ctx);
  const downloadTo = await hubTarget(ctx);
  const open = markHere(openView({ listing: read.listing, header: read.header, hardware: judged, catalog: chosen ? localCatalog(ctx).report(judged) : catalog, target: downloadTo, authenticated, ...(capabilities ? { capabilities } : {}) }), library);
  // what lies in the library and where Download puts a model: a vision projector already beside it is one set-up loads
  const beside = { models: (library?.models ?? []).map((m) => ({ path: m.path, role: m.role, bytes: m.bytes })), folder: downloadTo.folder };
  // The owner has a token and Hugging Face refused it the gated file: his account has not accepted the terms (2026-11-24)
  const termsNotAccepted = opts.ownerPage && authenticated && !!read.listing.gated && read.header?.refused === true;
  const assessment = assessmentOf(a, { read, open, hardware: hw, catalog, options: opts.options ?? {}, ...(target.file ? { file: target.file } : {}), fresh, owner: opts.ownerPage, authenticated, termsNotAccepted, capabilities: capabilities ?? null, beside });
  return { open, assessment, termsNotAccepted };
}

/**
 * Strict saved-only assessment read (model-card interface B1, 2026-11-26): reads ONLY the public saved copy on disk
 * (never ownerCopy, never lib.hubOpen, never any network; ownerPage: false). Honours opts.options (including options.card).
 * Returns null when no kept copy exists (evicted, or never saved because of HEADER_CUT_WORDS) and never throws for a missing copy.
 */
export async function hubSavedOpen(ctx: AppContext, repo: string, opts: { options?: AssessOptions } = {}): Promise<{ opened: HubOpen; assessment: AssessmentView } | null> {
  const lib = ctx.localModels;
  if (!lib) return null;
  const target = targetOf(repo);
  if ('problem' in target) return null;
  const a = assessorFor(ctx);
  const read = savedRead(a, target.repo);
  if (!read) return null;
  const { open, assessment } = await assessOpenedRead(ctx, lib, a, target, read, { status: 'saved' }, { ownerPage: false, options: opts.options });
  return { opened: open, assessment };
}

export async function hubOpened(ctx: AppContext, input: unknown, opts: { ownerPage?: boolean; options?: AssessOptions; saved?: boolean; signal?: AbortSignal; holdOwner?: boolean } = {}) {
  const lib = ctx.localModels;
  if (!lib) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  const target = targetOf(input);
  if ('problem' in target) throw coded(target.problem, 'BAD_REQUEST');
  const ownerPage = opts.ownerPage === true;
  const a = assessorFor(ctx);
  const held = ctx.pause.holding();
  let read: OpenRead | null = null, fresh: { status: FreshView['status']; reason?: string } = { status: 'live' };
  // the copies that may answer without asking Hugging Face: the owner's open sheet (his page only, in memory, M2), then the
  // saved copy on disk (public, ungated repositories). An agent or the voice never reaches the owner's sheet.
  const kept = () => (ownerPage ? ownerCopy(a, target.repo) : null) ?? savedRead(a, target.repo);
  if (held) {
    read = kept();
    if (!read) throw pausedNoCopy(held, target.repo);
    fresh = { status: 'paused' };
  } else if (opts.saved && (read = kept())) {
    fresh = { status: 'saved' };
  } else {
    try {
      const token = ownerPage && (await lib.hubAuthenticated());
      read = await a.service.run(async (signal, soft) => {
        // the first megabyte has the gentler signal (2026-11-24): cut short before the deadline, the file list still answers
        // with a note, and nothing more is asked of Hugging Face for this open
        const opened = await lib.hubOpen(target.repo, { ownerPage, signal, headerSignal: soft });
        // only a header that ran out of time (before or after its headers arrived) is said to be cut short, by the flag the
        // read carries (review R1), never by its words; another failure keeps its own words
        const cut = soft.aborted && !signal.aborted && !!opened.header && !opened.header.facts && opened.header.timedOut === true;
        const got = cut ? { ...opened, header: { ...opened.header!, problem: HEADER_CUT_WORDS } } : opened;
        const inspected = await lib.hubInspect(got, { signal, ...(cut ? { noFurtherReads: true } : {}) });
        // read with the token: a private listing (the owner's retry), or a gated one whose first megabyte was read with it
        const authenticated = ownerPage && (got.listing.private === true || (!!got.listing.gated && token));
        return { listing: got.listing, header: got.header, inspection: inspected.inspection, metadataSources: inspected.metadataSources, at: new Date().toISOString(), authenticated };
      }, { owner: ownerPage, ...(opts.signal ? { signal: opts.signal } : {}) });
      // an open whose first megabyte was cut short is never saved to disk; the owner's sheet holds it all the same (L6), so
      // the panel's "a selector sends nothing for 10 minutes" stays true (the page says the facts were not read, and
      // Read again reads them)
      if (read.header?.problem !== HEADER_CUT_WORDS) keepCopy(a, read);
      if (ownerPage && opts.holdOwner !== false) holdOwnerCopy(a, read);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const saved = code === 'UNAVAILABLE' || code === 'TIMEOUT' || code === 'RATE_LIMITED' ? kept() : null;
      if (!saved) throw error;
      read = saved;
      fresh = { status: 'offline', reason: (error as Error).message.replace(/ Nothing (was read|was kept from this try)\.$/, '') };
    }
  }
  const { open, assessment, termsNotAccepted } = await assessOpenedRead(ctx, lib, a, target, read, fresh, { ownerPage, options: opts.options, held });
  // his account has not accepted the terms (L8): no choice is offered, each says why, so no Download that would fail is shown
  if (termsNotAccepted) return { ...open, choices: open.choices.map((c) => ({ ...c, offered: false, why: TERMS_NOT_ACCEPTED_WHY })), pick: null, termsNotAccepted: true as const, assessment };
  return { ...open, assessment };
}

/**
 * Compare 1 to 3 Hugging Face repositories side by side on this PC (Model Intelligence slice 3, 2026-11-25): each target
 * runs through hubOpened under its 15 s deadline and one shared 20 s compare deadline, using the assessor's concurrency
 * slots (leaving one slot for the owner's page when an agent or the voice compares). A target that fails or runs out of
 * time stays in the answer with its reason so the others still rank. Ranked by verdict tier, longest plain-fit window,
 * measured speed on this card, and chosen file size.
 */
export async function hubCompare(ctx: AppContext, targetsInput: unknown, opts: { ownerPage?: boolean; options?: AssessOptions; refresh?: boolean; compareDeadlineMs?: number } = {}): Promise<CompareResultView> {
  if (!ctx.localModels) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  if (!Array.isArray(targetsInput) || targetsInput.length < 1 || targetsInput.length > COMPARE_MAX_TARGETS) {
    throw coded(`Give 1 to ${COMPARE_MAX_TARGETS} Hugging Face links or owner/name repositories to compare.`, 'BAD_REQUEST');
  }
  const seen = new Set<string>();
  const entries: Array<{ raw: string; repo: string }> = [];
  for (const raw of targetsInput) {
    const parsed = targetOf(raw);
    if ('problem' in parsed) throw coded(parsed.problem, 'BAD_REQUEST');
    const key = `${parsed.repo.toLowerCase()}${parsed.file ? `#${parsed.file.toLowerCase()}` : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ raw: (raw as string).trim(), repo: parsed.repo });
  }
  if (!entries.length) throw coded(`Give 1 to ${COMPARE_MAX_TARGETS} Hugging Face links or owner/name repositories to compare.`, 'BAD_REQUEST');
  const ownerPage = opts.ownerPage === true;
  const deadlineMs = Math.max(50, Math.min(ON_DEMAND_DEFAULTS.maxDeadlineMs, Math.floor(opts.compareDeadlineMs ?? ON_DEMAND_DEFAULTS.compareDeadlineMs)));
  const shared = new AbortController();
  const timer = setTimeout(() => shared.abort(coded(`Compare did not finish within ${Math.round(deadlineMs / 1000)} seconds.`, 'TIMEOUT')), deadlineMs);
  try {
    const settled = await Promise.all(entries.map(async ({ raw, repo }): Promise<Omit<CompareItemView, 'rank'>> => {
      try {
        const opened = await hubOpened(ctx, raw, { ownerPage, ...(opts.options ? { options: opts.options } : {}), ...(opts.refresh === true ? { saved: false } : {}), signal: shared.signal, holdOwner: false });
        return { target: raw, repo: opened.repo, opened, assessment: opened.assessment };
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        const msg = !ownerPage && (code === 'PROVIDER_REFUSED' || code === 'NOT_FOUND')
          ? NOT_FOUND_WHY
          : shared.signal.aborted
            ? `Did not finish within the ${Math.round(deadlineMs / 1000)}-second compare limit.`
            : (error instanceof Error ? error.message : String(error));
        return { target: raw, repo, error: msg };
      }
    }));
    const items = rankCompared(settled);
    const card = items.find((i) => i.assessment?.how?.card)?.assessment?.how?.card;
    return { items, ...(card ? { card } : {}), rankedBy: COMPARE_RANKED_BY };
  } finally {
    clearTimeout(timer);
  }
}

/** The first megabyte cut short to keep the open inside its deadline (2026-11-24): what the page says in its place. */
export const HEADER_CUT_WORDS = 'Its first megabyte did not arrive in time, so its layer facts were not read and the fits below are rougher. Open it again to try once more.';

/** Refused while Agentic OS is paused, in the pause's own words and the action's ("Nothing was downloaded."). */
const refuseWhilePaused = (ctx: AppContext, what: string) => { const h = ctx.pause.holding(); if (h) throw coded(`${h} ${what}`, 'PAUSED'); };

/**
 * The one-press models folder made ready for `totalBytes` of `name` (2026-11-22, Download's own steps): the space first,
 * then the folder, made and added to the library, so nothing is made for a download that cannot fit. Its path.
 */
export async function downloadTarget(ctx: AppContext, totalBytes: number, name: string): Promise<string> {
  const lib = ctx.localModels;
  if (!lib) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  const target = await hubTarget(ctx), reserve = 1024 ** 3;
  if (target.freeBytes !== null && totalBytes + reserve > target.freeBytes) throw coded(`There is not enough free space on ${target.drive} for ${name}: it needs ${sizeText(totalBytes + reserve)} with 1 GiB kept spare, and has ${sizeText(target.freeBytes)}. Nothing was downloaded.`, 'CONFLICT');
  if (!fs.existsSync(target.folder)) fs.mkdirSync(target.folder, { recursive: true });
  if (!target.inLibrary && !lib.list().some(f => f.toLowerCase() === target.folder.toLowerCase())) lib.addFolder(target.folder);
  return target.folder;
}

/**
 * Download (2026-11-22), the panel's and the agents' one way (server/local/agent-tools.ts): { repo, revision, choice } of a
 * result opened, its model files taken from the result the service holds (never from the request), into the one-press
 * folder, through the set download; never while paused, never beside another download. Only the owner's page passes
 * ownerPage: true (M1).
 */
export async function hubDownload(ctx: AppContext, b: Record<string, unknown>, opts: { ownerPage?: boolean } = {}) {
  const bad = hubRefProblem(b);
  if (bad) throw coded(bad, 'BAD_REQUEST');
  refuseWhilePaused(ctx, 'Nothing was downloaded.');
  const lib = ctx.localModels;
  if (!lib) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  if (downloadActive(lib.download()) || setActive(lib.setView())) throw coded('A model download is running. One at a time: Download can start once it ends.', 'CONFLICT');
  const ownerPage = opts.ownerPage === true;
  const pick = await lib.hubPick({ repo: b.repo as string, revision: b.revision as string, choice: b.choice as string }, { ownerPage });
  const folder = await downloadTarget(ctx, pick.files.reduce((n, f) => n + f.bytes, 0), pick.fullName);
  return lib.startSet({ repo: pick.repo, revision: pick.revision, files: pick.files, folder }, { ownerPage });
}

/**
 * A catalog model's verified set into the folder Download uses, with Download's checks: never while paused, never beside
 * another download, the space first (2026-11-23; lifted unchanged out of the agents' local_models_download so the voice's
 * action, server/voice/local-actions.ts, starts it the same one way). Only the owner's page passes ownerPage: true (M1).
 */
export async function catalogDownload(ctx: AppContext, modelId: string, opts: { ownerPage?: boolean } = {}) {
  const lib = ctx.localModels;
  if (!lib) throw coded('The model manager is not available in this service.', 'UNAVAILABLE');
  refuseWhilePaused(ctx, 'Nothing was downloaded.');
  if (downloadActive(lib.download()) || setActive(lib.setView())) throw coded('A model download is running. One at a time: Download can start once it ends.', 'CONFLICT');
  const model = localCatalog(ctx).read().catalog.models.find((m) => m.id === modelId);
  if (!model) throw coded('There is no model with that id in the catalog.', 'NOT_FOUND');
  const ownerPage = opts.ownerPage === true;
  const picked = catalogSet(model, undefined, { authenticated: ownerPage && (await lib.hubAuthenticated()) });
  if (picked.problem) throw coded(picked.problem, 'BAD_REQUEST');
  return lib.startSetFromCatalog(model, await downloadTarget(ctx, picked.files.reduce((n, f) => n + f.bytes, 0), model.name), undefined, { ownerPage });
}

/** One LocalServers per app, so a start in progress is seen by every route and by the usage row. */
export function localServers(ctx: AppContext): LocalServers {
  let s = servers.get(ctx);
  // cockpit plan M1: an endpoint with a gpu also asks whether a ComfyUI profile or a launch profile holds that card
  // 2026-11-23: a launch profile's endpoint is a server here whether or not it runs (its own Start and Stop)
  if (!s) {
    s = new LocalServers({ dataDir: ctx.config.dataDir, endpoints: () => usableEndpoints(ctx), cardCheck: (card, asker) => ctx.cards?.(card, asker) ?? Promise.resolve(undefined), machines: () => elsewhere(ctx), profiles: () => ctx.localProfiles,
      profileLabel: (v) => profileDisplayName(v, localCatalog(ctx).report(localHardware(ctx).latest())),
      profileObservation: (endpoint) => isMachineEndpoint(endpoint.id) || isSharedEndpoint(endpoint.id) || configuredEndpoints(ctx).some(e => e.id === endpoint.id) ? undefined : ctx.localProfiles?.endpointObservation(endpoint) ?? null,
    });
    servers.set(ctx, s);
  }
  return s;
}

export function registerLocalRoutes(api: Hono, ctx: AppContext): void {
  watchVerifiedStarts(ctx);
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const id = (c: Context) => { const v = c.req.param('id') ?? ''; if (!LOCAL_ENDPOINT_ID.test(v)) throw coded('There is no Local endpoint with that id in data/config.json.', 'NOT_FOUND'); return v; };
  api.get('/local/endpoints', wrap(async c => ({ endpoints: await localServers(ctx).allWithProfiles(c.req.query('fresh') === '1'), ...(ctx.config.local?.endpointProblems?.length ? { problems: ctx.config.local.endpointProblems } : {}) })));
  api.get('/local/endpoints/:id', wrap(c => localServers(ctx).state(id(c))));
  api.post('/local/endpoints/:id/start', wrap(c => localServers(ctx).start(id(c)), true));
  api.post('/local/endpoints/:id/stop', wrap(c => localServers(ctx).stop(id(c)), true));
  // other computers (2026-12-22, server/machines): each change needs the page's own token, as a model server's Start does
  const machines = () => { if (!ctx.machines) throw coded('Other computers are not available in this service.', 'UNAVAILABLE'); return ctx.machines; };
  const mid = (c: Context, key = 'id') => { const v = c.req.param(key) ?? ''; if (!MACHINE_ID.test(v)) throw coded('That computer is not in the list any more.', 'NOT_FOUND'); return v; };
  const said = async (c: Context) => { const b = await c.req.json().catch(() => undefined) as unknown; if (!b || typeof b !== 'object' || Array.isArray(b)) throw coded('Send a JSON object.', 'BAD_REQUEST'); return b as Record<string, unknown>; };
  /** The person's answers to what a start asked. A plain yes that doesn't say to what is no answer. */
  api.get('/local/machines', wrap(c => machines().report(c.req.query('fresh') === '1')));
  api.post('/local/machines', wrap(async c => machines().add(await said(c)), true));
  api.post('/local/machines/:id/connect', wrap(async c => machines().setConnect(mid(c), (await said(c)).on !== false), true));
  api.post('/local/machines/:id/helper', wrap(c => machines().installHelper(mid(c)), true));
  api.post('/local/machines/:id/remove', wrap(c => machines().remove(mid(c)), true));
  api.get('/local/machines/:id/found', wrap(c => machines().discover(mid(c))));
  api.post('/local/machines/:id/servers', wrap(async c => machines().choose(mid(c), await said(c)), true));
  api.post('/local/machines/:id/servers/:server/start', wrap(async c => { const b = await said(c); return machines().startServer(mid(c), mid(c, 'server'), startAnswersOf(b)); }, true));
  api.post('/local/machines/:id/servers/:server/stop', wrap(c => machines().stopServer(mid(c), mid(c, 'server')), true));
  // pictures and video there (docs/SHARED-COMPUTE.md): set up, stopped half-way, or taken away again, each by the person's press
  api.post('/local/machines/:id/engine', wrap(async c => {
    const what = (await said(c)).do, m = machines(), id = mid(c);
    if (what === 'setup') return m.setUpEngine(id);
    if (what === 'cancel') return m.cancelEngine(id);
    if (what === 'remove') return m.removeEngine(id);
    throw coded('Choose what to do with pictures and video there.', 'BAD_REQUEST');
  }, true));
  api.get('/local/machines/:id/servers/:server/log', wrap(c => machines().log(mid(c), mid(c, 'server'))));
  api.get('/local/hardware', wrap(async c => ({ profile: await localHardware(ctx).read(c.req.query('fresh') === '1') })));
  api.get('/local/backends', wrap(() => ({ report: localDetector(ctx).latest(), checking: localDetector(ctx).busy() })));
  api.post('/local/backends/check', wrap(async c => {
    const body = await c.req.json().catch(() => ({})) as { fresh?: unknown };
    return { report: await localDetector(ctx).check(body?.fresh === true) };
  }, true));
  // Launch profiles (upgrade plan 4.4): reading the list runs nothing; every change, Start, Stop and Health is an action
  const profiles = () => { if (!ctx.localProfiles) throw coded('Launch profiles are not available in this service.', 'UNAVAILABLE'); return ctx.localProfiles; };
  const pid = (c: Context) => { const v = c.req.param('id') ?? ''; if (!/^[a-f0-9]{8}$/.test(v)) throw coded('There is no launch profile with that id.', 'NOT_FOUND'); return v; };
  const json = async (c: Context) => { const b = await c.req.json().catch(() => undefined) as unknown; if (!b || typeof b !== 'object' || Array.isArray(b)) throw coded('Send the profile as a JSON object.', 'BAD_REQUEST'); return b; };
  api.get('/local/profiles', wrap(() => profiles().report()));
  // WP-7 ephemeral compute consumer paths for Local AI Cockpit (gated OFF by default; registered before /local/profiles/:id)
  api.get('/local/profiles/compute/targets', wrap(async () => ({
    enabled: profiles().isComputeEnabled(),
    targets: await profiles().computeTargets(),
    runs: profiles().listComputeRuns(),
  })));
  api.post('/local/profiles/compute/preview', wrap(async c => ({ preview: await profiles().previewComputeTask(await json(c)) }), true));
  api.post('/local/profiles/compute/run', wrap(async c => ({
    run: await profiles().runComputeTask(await json(c), { ownerApprovalId: c.req.header('x-agentic-os-approval') ?? undefined }),
  }), true));
  api.post('/local/profiles/compute/:allocationId/stop', wrap(async c => {
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
    return { allocation: await profiles().stopComputeAllocation(c.req.param('allocationId') ?? '', reason) };
  }, true));
  // C2: a build's capabilities and devices; registered before /local/profiles/:id, which would answer for them
  const reader = () => { const r = profiles().capabilities; if (!r) throw coded('Reading a llama.cpp build is not available in this service.', 'UNAVAILABLE'); return r; };
  const exe = async (c: Context) => { const b = await c.req.json().catch(() => undefined) as { executable?: unknown } | undefined; if (!b || typeof b !== 'object' || typeof b.executable !== 'string') throw coded('Send { executable: "<full path of llama-server.exe>" }.', 'BAD_REQUEST'); return b.executable; };
  api.post('/local/profiles/capabilities', wrap(async c => reader().readCapabilities(await exe(c)), true));
  api.post('/local/profiles/devices', wrap(async c => reader().listDevices(await exe(c)), true));
  api.post('/local/profiles', wrap(async c => profiles().create(await json(c)), true));
  api.post('/local/profiles/:id', wrap(async c => profiles().update(pid(c), await json(c)), true));
  api.post('/local/profiles/:id/delete', wrap(c => profiles().remove(pid(c)), true));
  api.post('/local/profiles/:id/start', wrap(c => profiles().start(pid(c)), true));
  api.post('/local/profiles/:id/stop', wrap(c => profiles().stop(pid(c)), true));
  api.post('/local/profiles/:id/health', wrap(c => profiles().health(pid(c)), true));
  // The model manager (upgrade plan 4.3): reading looks at files only; every change and the download are the owner's
  const models = () => { if (!ctx.localModels) throw coded('The model manager is not available in this service.', 'UNAVAILABLE'); return ctx.localModels; };
  const object = async (c: Context) => { const b = await c.req.json().catch(() => undefined) as unknown; if (!b || typeof b !== 'object' || Array.isArray(b)) throw coded('Send a JSON object.', 'BAD_REQUEST'); return b as Record<string, unknown>; };
  api.get('/local/models', wrap(async c => {
    const report = await models().report(c.req.query('fresh') === '1');
    const engineCapabilities = await walkCapabilities(ctx);
    return engineCapabilities ? { ...report, engineCapabilities } : report;
  }));
  api.get('/local/models/download', wrap(() => ({ download: models().download(), set: models().setView() })));
  // Zero-network evidence sheets for any model (Model Intelligence slice 4, 2026-11-25): works offline and while paused
  api.get('/local/models/evidence', wrap((c) => evidenceFor(ctx, {
    ...(c.req.query('repo') ? { repo: c.req.query('repo')! } : {}),
    ...(c.req.query('revision') ? { revision: c.req.query('revision')! } : {}),
    ...(c.req.query('file') ? { file: c.req.query('file')! } : {}),
    ...(c.req.query('sha256') ? { sha256: c.req.query('sha256')! } : {}),
  })));
  api.post('/local/models/folders', wrap(async c => {
    const b = await object(c);
    if (b.add !== undefined) return models().addFolder(b.add);
    if (b.remove !== undefined) return models().removeFolder(b.remove);
    throw coded('Send { add: "<folder>" } or { remove: "<folder>" }.', 'BAD_REQUEST');
  }, true));
  api.post('/local/models/download', wrap(async c => models().startDownload(await object(c)), true));
  api.post('/local/models/download/cancel', wrap(() => models().cancelDownload(), true));
  api.post('/local/models/partials/discard', wrap(async c => models().discardPartial(await object(c)), true));
  // Hugging Face as a source (cockpit plan C3): the file list reaches the network, so it is the owner's page's POST too
  api.post('/local/models/hub/files', wrap(async c => {
    const b = await object(c);
    const m = models();
    return hubLook(await m.hubFiles(b.repo, b.revision, { ownerPage: true }), localHardware(ctx).latest(), { authenticated: !ctx.pause.holding() && (await m.hubAuthenticated()) });
  }, true));
  // Optional Hugging Face token (Stage 2, 2026-11-24): stored in SecretStore, never returned, only { name, role } shown.
  // Paired devices through the remote door may read, save, replace, check and clear it, the same as on the PC (the owner,
  // 2026-11-24); every route keeps the page key / paired-device, trusted-Origin, approval-token, pause and body-limit guards.
  const hubAuth = () => { if (!ctx.localHubAuth) throw coded('Hugging Face account settings are not available in this service.', 'UNAVAILABLE'); return ctx.localHubAuth; };
  const authBody = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'The request body is larger than 4 KiB. Nothing was sent to Hugging Face.', code: 'TOO_LARGE' }, 413) });
  api.get('/local/models/hub/auth', wrap(() => hubAuth().readyView({ allowNetwork: !ctx.pause.holding() })));
  api.post('/local/models/hub/auth', authBody, wrap(async c => {
    refuseWhilePaused(ctx, 'Nothing was sent to Hugging Face.');
    const b = await object(c);
    // a new or replaced token: the owner's open sheet, read with the one before, is dropped at once (2026-11-24)
    dropOwnerCopy(assessorFor(ctx));
    return hubAuth().save(b.token);
  }, true));
  api.post('/local/models/hub/auth/check', wrap(async () => {
    refuseWhilePaused(ctx, 'Nothing was sent to Hugging Face.');
    return hubAuth().check();
  }, true));
  // removing the token drops the owner's open sheet at once (2026-11-24): nothing read with it answers after it is gone
  api.post('/local/models/hub/auth/clear', wrap(() => { dropOwnerCopy(assessorFor(ctx)); return hubAuth().clear(); }, true));
  api.post('/local/models/hub/download', wrap(async c => models().startSet(await object(c), { ownerPage: true }), true));
  api.post('/local/models/hub/cancel', wrap(() => models().cancelSet(), true));
  api.post('/local/models/catalog/download', wrap(async c => {
    const b = await object(c);
    const id = typeof b.model === 'string' ? b.model : '';
    return models().startSetFromCatalog(localCatalog(ctx).read().catalog.models.find(m => m.id === id), b.folder, b.roles, { ownerPage: true });
  }, true));
  // Find a model on Hugging Face (2026-11-22): the search and an opened result reach the network, so each is the owner's
  // page's POST; Download takes the choice's files from the result the service opened, never from the request
  api.post('/local/models/hub/search', wrap(async c => { const b = await object(c); return hubSearchFor(ctx, b.term, b.sort, b.task); }, true));
  // "Can it run here?" (2026-11-24, docs/LOCAL-MODELS.md §29): open takes a link too and answers with the assessment; assess
  // asks again with the selectors, from the saved copy unless refresh (or there is none). Each body is at most 4 KiB.
  const assessBody = bodyLimit({ maxSize: ASSESS_BODY_MAX, onError: (c) => c.json({ error: 'The request body is larger than 4 KiB. Nothing was sent to Hugging Face.', code: 'TOO_LARGE' }, 413) });
  const optionsOf = (v: unknown): AssessOptions => { if (v === undefined) return {}; const p = assessOptionsSchema.safeParse(v); if (!p.success) throw coded(`The options are not ones this reads: ${p.error.issues.map(i => `${i.path.join('.') || 'options'} ${i.message}`).join('; ')}.`, 'BAD_REQUEST'); return p.data; };
  api.post('/local/models/hub/open', assessBody, wrap(async c => { const b = await object(c); return hubOpened(ctx, b.repo, { ownerPage: true, options: optionsOf(b.options) }); }, true));
  api.post('/local/models/hub/assess', assessBody, wrap(async c => {
    const p = assessBodySchema.safeParse(await object(c));
    if (!p.success) throw coded(`Send { target, options?, refresh? }: ${p.error.issues.map(i => `${i.path.join('.') || 'body'} ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
    const opened = await hubOpened(ctx, p.data.target, { ownerPage: true, options: p.data.options ?? {}, saved: p.data.refresh !== true });
    return { assessment: opened.assessment, opened };
  }, true));
  // Compare 1–3 repositories side by side (Model Intelligence slice 3, 2026-11-25)
  api.post('/local/models/hub/compare', assessBody, wrap(async c => {
    const p = compareBodySchema.safeParse(await object(c));
    if (!p.success) throw coded(`Send { targets: [1 to 3 links or owner/name], options?, refresh? }: ${p.error.issues.map(i => `${i.path.join('.') || 'body'} ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
    return hubCompare(ctx, p.data.targets, { ownerPage: true, options: p.data.options ?? {}, refresh: p.data.refresh === true });
  }, true));
  // the sheet closed (Back, another result): the owner's in-memory copy is dropped (M2); nothing is sent anywhere
  api.post('/local/models/hub/close', wrap(() => { dropOwnerCopy(assessorFor(ctx)); return { ok: true }; }, true));
  api.post('/local/models/hub/get', wrap(async c => hubDownload(ctx, await object(c), { ownerPage: true }), true));
  // The catalog (cockpit plan C1): files only, and the hardware reading already held; it never asks for a new one
  api.get('/local/catalog', wrap(() => localCatalog(ctx).report(localHardware(ctx).latest())));
  // The owner's own catalog files (cockpit plan C6): the one writer adds a new file or removes one, nothing else
  const fileBody = bodyLimit({ maxSize: CATALOG_MAX_BYTES * 2 + 64 * 1024, onError: (c) => c.json({ error: 'A catalog file is at most 1 MiB. Nothing was written.', code: 'TOO_LARGE' }, 413) });
  api.post('/local/catalog/files', fileBody, wrap(async c => { const b = await object(c); return localCatalog(ctx).addFile(b.name, b.content); }, true));
  api.post('/local/catalog/files/remove', wrap(async c => { const b = await object(c); return localCatalog(ctx).removeFile(b.name); }, true));
  // Engines, native (cockpit plan C4): the report reads files and state; every change is the owner's page's, never paused
  const engines = () => { if (!ctx.localEngines) throw coded('Installing engines is not available in this service.', 'UNAVAILABLE'); return ctx.localEngines; };
  const held = (what: string) => refuseWhilePaused(ctx, what);
  api.get('/local/engines', wrap(() => engines().report()));
  api.post('/local/engines/folder', wrap(async c => { const b = await object(c); held('The engines folder was not changed.'); return engines().setFolder(b.path); }, true));
  api.post('/local/engines/check', wrap(async c => { const b = await object(c); held('Nothing was asked of GitHub.'); return engines().check(b.engine); }, true));
  api.post('/local/engines/install', wrap(async c => { const b = await object(c); held('The install was not started.'); return engines().install(b.engine, b.tag); }, true));
  api.post('/local/engines/cancel', wrap(() => engines().cancel(), true));
  api.post('/local/engines/remove', wrap(async c => { const b = await object(c); held('Nothing was removed.'); return engines().remove(b.engine, b.tag); }, true));
  // The one-click setup (2026-11-22): the plan reads state only; the press, Try again and Cancel are the owner's page's
  const oneClick = () => { if (!ctx.localOneClick) throw coded('The one-click setup is not available in this service.', 'UNAVAILABLE'); return ctx.localOneClick; };
  api.get('/local/oneclick', wrap(c => {
    const window = windowFrom(c.req.query('window'));
    return oneClick().report({ ...(c.req.query('model') ? { model: c.req.query('model')! } : {}), ...(c.req.query('folder') ? { folder: c.req.query('folder')! } : {}), ...(window ? { window } : {}), ...(c.req.query('another') === '1' ? { another: true } : {}), ...(c.req.query('card') ? { card: c.req.query('card')! } : {}) });
  }));
  api.post('/local/oneclick/start', wrap(async c => { const b = await object(c); held('Nothing was set up.'); return oneClick().begin(b, { ownerPage: true }); }, true));
  api.post('/local/oneclick/retry', wrap(() => { held('Nothing was tried again.'); return oneClick().retry({ ownerPage: true }); }, true));
  api.post('/local/oneclick/cancel', wrap(() => oneClick().cancel(), true));
  // A running model joins the team (2026-11-23, team.ts): the list reads the managed agents; adding makes one agent and
  // sends nothing
  api.get('/local/team', wrap(() => localTeam(ctx)));
  api.post('/local/team', wrap(async c => addLocalToTeam(ctx, await object(c)), true));
}

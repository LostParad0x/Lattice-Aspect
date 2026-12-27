import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { writeDurable } from '../orchestration/store.js';
import { defaultDrive, type DriveSpace, type ModelLibrary } from './models.js';
import type { LocalEngines } from './engines.js';
import type { LaunchProfiles } from './profiles.js';
import type { LocalEndpointConfig } from './endpoints.js';
import type { PauseGate } from '../../shared/pause.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { DetectionReport } from '../../shared/local-backends.js';
import type { CatalogReport } from '../../shared/local-catalog.js';
import { installActive, type InstallView } from '../../shared/local-engines.js';
import { setActive, type LibraryReport } from '../../shared/local-models.js';
import { aliasFor, displayCardName, profileEndpointId, settingsFromCatalog, type LaunchProfileInput, type LlamaCapabilities, type LlamaDevice } from '../../shared/local-profiles.js';
import { SUGGESTED_ENGINE, catalogProfileFor, engineChoices, heldMemory, serverDraft } from '../../shared/local-setup.js';
import type { FlashAttentionPlan } from '../../shared/local-calibration-runs.js';
import { catalogSet } from '../../shared/local-hub.js';
import { hubFilesPresent, hubRefProblem, type HubPick, type HubRef } from '../../shared/local-hub-search.js';
import {
  LIBRARY_PICK, ONECLICK_STEPS, ONECLICK_STEP_WORDS, driveOf, filesPresent, folderNameProblem, oneClickActive, oneClickFolders, planOneClick, profileDisplayName, programWords, resolveProfileWindow, windowFrom,
  type DriveRead, type OneClickChoice, type OneClickFacts, type OneClickReport, type OneClickRunView, type OneClickStepId,
} from '../../shared/local-oneclick.js';

/**
 * The one-click setup's run (2026-11-22; shared/local-oneclick.ts makes the plan, docs/LOCAL-MODELS.md §23). One press of
 * Set it up runs six steps in order, each through the very function a tab of Local models already calls, and nothing else:
 *  1. folders  make the models and engines folders the plan names (only those missing), add the first to the model library
 *              (ModelLibrary.addFolder) and choose the second as the engines folder (LocalEngines.setFolder);
 *  2. engine   skipped when a llama.cpp server is on this PC; else Check for the newest Vulkan build and Install it
 *              (LocalEngines.check, LocalEngines.install), followed until the install ends;
 *  3. model    skipped when the model's files are in the library at their sizes; else its catalog set
 *              (ModelLibrary.startSetFromCatalog), downloaded and verified, followed until the set ends;
 *  4. profile  the walk's own choices (serverDraft: port, MTP, projector, the card from the build's own device list) with
 *              the plan's window (2026-11-22), checked against the file's header and lowered to the model's own maximum
 *              with a sentence when it is above it, and the catalog profile's other settings, saved as a launch profile
 *              (LaunchProfiles.create); skipped when one already runs this file with this program;
 *  5. start    the launch profile's Start (LaunchProfiles.start), waited for until it answers or fails;
 *  6. connect  its healthy server listed as a Local endpoint new conversations can use (the list New agent reads).
 * One run at a time for the PC. Each step reports its progress (bytes for the downloads), and a failure stops the run with one
 * sentence naming the step. Try again resumes at that step; earlier steps are not run again. Cancel stops the step under way
 * cleanly: an install through its own Cancel, a download through the set's own Cancel, a server starting through its own
 * Stop. Nothing runs without the press, nothing is retried by itself, and nothing is ever sent to a model.
 *
 * Kept in <data>/local-oneclick/run.json (written at each step's start and end), so a restart shows where it stopped: a run
 * that was under way when Lattice Aspect closed reads as stopped at its step.
 *
 * Download and set up (2026-11-22; docs/LOCAL-MODELS.md §24): the press may name a choice of a Hugging Face result opened
 * ({ hub: { repo, revision, choice } }). The service resolves it from the result it read (ModelLibrary.hubPick: the files,
 * sizes and SHA-256 from Hugging Face's file list, never from the page). A choice that is a catalog model's file is set up as
 * that catalog model; any other is planned from what was read (planOneClick's hubSubject) and the run carries it (run.hub):
 * the folders step makes the models folder unless its files are in the library, and the model step fetches its files as a
 * set (ModelLibrary.startSet) at the pinned commit. The other four steps are the same.
 */

const FILE_VERSION = 1, POLL_MS = 500, END_WAIT_MS = 10_000;
const WORDS = ONECLICK_STEP_WORDS;
const keyOf = (p: string) => path.resolve(p).toLowerCase();
const samePath = (a: string | undefined, b: string | undefined) => !!a && !!b && keyOf(a) === keyOf(b);
const tokens = (n: number) => n.toLocaleString('en-US');

/** What the plan and the real steps read, each asked at the moment it is needed (a test passes its own). */
export interface OneClickDeps {
  /** The user's home folder: the default folders go under <home>\Lattice Aspect. */
  home: string;
  hardware(): HardwareProfile | null;
  catalog(): CatalogReport;
  detection(): DetectionReport | null;
  engines(): LocalEngines | undefined;
  models(): ModelLibrary | undefined;
  profiles(): LaunchProfiles | undefined;
  /** The Local endpoints new conversations can use now (routes.ts usableEndpoints). */
  endpoints(): readonly LocalEndpointConfig[];
  paused(): string | undefined;
  drive?: (dir: string) => Promise<DriveSpace | null>;
  /** A choice of a Hugging Face result opened, ready to fetch (ModelLibrary.hubPick); absent where the service has no library. */
  hubPick?(ref: HubRef, opts?: { ownerPage?: boolean }): Promise<HubPick>;
  /** The devices a llama.cpp build listed the last time it was asked in this run of the app (capabilities.ts, kept in
   * memory): which card a running server of ours is on. Nothing is run to answer it. */
  devices?(executable: string): LlamaDevice[] | undefined;
  /** The kept --help read for a llama.cpp build when already cached (capabilities.ts cached; never starts a process; P3). */
  capabilities?(executable: string): LlamaCapabilities | undefined;
}

/** What a step is handed: the run so far (a copy), its facts, its folders and model, the cancel signal, and where to put
 * its progress. */
export interface StepContext {
  run: OneClickRunView;
  facts: OneClickFacts;
  signal: AbortSignal;
  /** True only when started or retried from the owner's own page route (M1); false for agent and voice calls. */
  ownerPage: boolean;
  progress(p: { doneBytes: number; totalBytes: number | null; what?: string }): void;
}
/** A step's answer: done (with a line), or skipped (with why), the facts it carries forward, and a full path its line
 * stands for (the line's tooltip). */
export interface StepOutcome { skipped?: string; detail?: string; title?: string; facts?: Partial<OneClickFacts> }
export interface OneClickSteps {
  run: Readonly<Record<OneClickStepId, (c: StepContext) => Promise<StepOutcome>>>;
  /** Stop what the step under way started, through that thing's own Cancel or Stop. */
  cancel(step: OneClickStepId, facts: OneClickFacts): Promise<void>;
}

export interface OneClickOptions {
  dataDir: string;
  deps: () => OneClickDeps;
  /** The steps (tests pass stand-ins); the real ones by default (oneClickSteps). */
  steps?: OneClickSteps;
  pause?: PauseGate;
  now?: () => number;
}

interface StoredFile { version: typeof FILE_VERSION; run: OneClickRunView; choice: OneClickChoice }
interface Job { controller: AbortController; stopping?: 'cancel' | 'shutdown'; done: Promise<void> }

/** A step ended by Cancel or a shutdown, not by its own failure. */
class Stopped extends Error {}

/** A folder's drive and free space: the folder itself when it exists, else the nearest folder above it that does. */
export async function readDrive(dir: string, drive: (d: string) => Promise<DriveSpace | null> = defaultDrive): Promise<DriveRead> {
  let at = path.resolve(dir);
  for (let i = 0; i < 64 && !fs.existsSync(at); i++) { const up = path.dirname(at); if (up === at) break; at = up; }
  const d = fs.existsSync(at) ? await drive(at).catch(() => null) : null;
  return { path: dir, read: at, drive: driveOf(at), freeBytes: d?.freeBytes ?? null };
}

/** Terminal one-click setup completion event (model-card interface B3, 2026-11-26): fired once per run attempt in end(). */
export interface RunFinishedEvent {
  id: string;
  state: OneClickRunView['state'];
  model: { id: string; name: string };
  window?: number;
  detail?: string;
}

export class OneClick {
  private stored?: StoredFile;
  private job?: Job;
  private closing = false;
  private readonly steps: OneClickSteps;
  private readonly runFinishedListeners = new Set<(e: RunFinishedEvent) => void>();
  constructor(private readonly opts: OneClickOptions) {
    this.steps = opts.steps ?? oneClickSteps(opts.deps);
    this.load();
  }

  /** Subscribe to terminal one-click setup completion (done, failed, cancelled, stopped). Returns an unsubscribe function. */
  onRunFinished(fn: (e: RunFinishedEvent) => void): () => void {
    this.runFinishedListeners.add(fn);
    return () => { this.runFinishedListeners.delete(fn); };
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private file() { return path.join(this.opts.dataDir, 'local-oneclick', 'run.json'); }

  private load(): void {
    try {
      if (!fs.existsSync(this.file())) return;
      const v = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<StoredFile>;
      if (v?.version !== FILE_VERSION || !v.run || !Array.isArray(v.run.steps) || !v.run.model?.id) return;
      this.stored = { version: FILE_VERSION, run: v.run, choice: v.choice ?? { model: v.run.model.id } };
      // a run under way when Lattice Aspect closed: stopped at its step, and Try again continues from it
      const r = this.stored.run;
      if (r.state === 'running') {
        const at = r.steps.find((s) => s.state === 'running') ?? r.steps.find((s) => s.state === 'waiting');
        if (at) { at.state = 'stopped'; delete at.progress; }
        Object.assign(r, { state: 'stopped', step: at?.id ?? r.step, detail: `Lattice Aspect closed while it was at "${WORDS[at?.id ?? r.step ?? 'folders']}". Try again continues from that step.`, endedAt: new Date(this.now()).toISOString() });
        this.save();
      }
    } catch { /* an unreadable record shows no run; the next press writes a new one */ }
  }
  private save(): void { if (this.stored) writeDurable(this.file(), JSON.stringify(this.stored, null, 2)); }

  /** The run under way, or the last one. */
  view(): OneClickRunView | null {
    const r = this.stored?.run;
    return r ? { ...r, model: { ...r.model }, folders: { ...r.folders }, facts: { ...r.facts }, steps: r.steps.map((s) => ({ ...s, ...(s.progress ? { progress: { ...s.progress } } : {}) })) } : null;
  }

  /** The plan for this PC and the owner's choice, with the run. Reads state only: starts, fetches and writes nothing. A
   * Hugging Face choice comes resolved (hubPick), from the press. */
  async report(raw: OneClickChoice = {}, hubPick?: HubPick, opts: { ownerPage?: boolean } = {}): Promise<OneClickReport> {
    const d = this.opts.deps();
    const folderProblem = raw.folder ? folderNameProblem(raw.folder) : undefined;
    const window = windowFrom(raw.window);
    const card = typeof raw.card === 'string' && cardWords(raw.card) ? raw.card.trim() : undefined;
    const choice: OneClickChoice = { ...(raw.model ? { model: raw.model } : {}), ...(raw.folder && !folderProblem ? { folder: raw.folder } : {}), ...(window ? { window } : {}), ...(raw.another === true ? { another: true } : {}), ...(card ? { card } : {}) };
    const engines = (await d.engines()?.report().catch(() => null)) ?? null;
    const library = (await d.models()?.report().catch(() => null)) ?? null;
    const profiles = d.profiles()?.report() ?? null;
    const folders = oneClickFolders({ home: d.home, library, engines, choice });
    const [models, enginesDrive] = await Promise.all([readDrive(folders.models, d.drive), readDrive(folders.engines, d.drive)]);
    const run = this.view();
    const hardware = d.hardware(), catalog = d.catalog();
    // the memory our own running servers hold, each on its card (2026-11-23): counted back for the model each runs
    const held = heldMemory({ profiles, library, catalog, hardware, ...(d.devices ? { devices: d.devices } : {}), names: (v) => profileDisplayName(v, catalog) });
    const detection = d.detection();
    const have = engineChoices(engines, detection)[0];
    const cachedCaps = have ? d.capabilities?.(have.program) : undefined;
    const plan = planOneClick({
      hardware, catalog, engines, detection, library, profiles, folders, space: { models, engines: enginesDrive }, choice,
      ...(run?.facts.profileId ? { ownProfile: run.facts.profileId } : {}), ...(d.paused() ? { paused: d.paused()! } : {}), ...(hubPick ? { hubPick } : {}), ...(held.length ? { held } : {}),
      ...(cachedCaps ? { capabilities: cachedCaps } : {}),
      ...(opts.ownerPage !== undefined ? { ownerPage: opts.ownerPage } : {}),
    });
    return { plan, run, ...(folderProblem ? { folderProblem } : {}) };
  }

  /** The press: the plan is made again here from what is true now and the owner's choice (nothing about it is taken from
   * the page but the model's id and the folder), and refused unless it is an offer that can start. */
  async begin(raw: unknown, opts: { ownerPage?: boolean } = {}): Promise<OneClickRunView> {
    const ownerPage = opts.ownerPage === true;
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (b.model !== undefined && typeof b.model !== 'string') throw coded('Send the model as its catalog id.', 'BAD_REQUEST');
    if (b.folder !== undefined && b.folder !== '') { const bad = folderNameProblem(b.folder); if (bad) throw coded(bad, 'BAD_REQUEST'); }
    if (b.window !== undefined && !windowFrom(b.window)) throw coded('Send the window as a whole number of tokens, 512 to 4,194,304.', 'BAD_REQUEST');
    if (b.another !== undefined && typeof b.another !== 'boolean') throw coded('Send another as true or false.', 'BAD_REQUEST');
    if (b.card !== undefined && (typeof b.card !== 'string' || !cardWords(b.card))) throw coded('Send the card as its id or its name, at most 80 characters.', 'BAD_REQUEST');
    if (b.hub !== undefined) { const bad = hubRefProblem(b.hub); if (bad) throw coded(bad, 'BAD_REQUEST'); if (b.model !== undefined) throw coded('Send a catalog model or a Hugging Face choice, not both.', 'BAD_REQUEST'); }
    if (oneClickActive(this.stored?.run)) throw coded('A setup is already running. One at a time: cancel it, or wait for it to finish.', 'CONFLICT');
    const window = windowFrom(b.window);
    const choice: OneClickChoice = { ...(typeof b.model === 'string' && b.model ? { model: b.model } : {}), ...(typeof b.folder === 'string' && b.folder.trim() ? { folder: b.folder.trim() } : {}), ...(window ? { window } : {}), ...(b.another === true ? { another: true } : {}), ...(typeof b.card === 'string' ? { card: b.card.trim() } : {}) };
    // Download and set up (2026-11-22): the choice resolved from the result the service opened; a catalog model's file is
    // set up as that catalog model, with its measured profiles
    let hubPick: HubPick | undefined, asCatalog: { id: string; pick: HubPick } | undefined;
    if (b.hub !== undefined) {
      const d = this.opts.deps();
      if (!d.hubPick) throw coded('Hugging Face is not available in this service.', 'UNAVAILABLE');
      const r = b.hub as HubRef;
      hubPick = await d.hubPick({ repo: r.repo, revision: r.revision, choice: r.choice }, { ownerPage });
      const first = hubPick.files[0]!;
      const cat = d.catalog().catalog.models.find((m) => m.source.kind === 'huggingface' && m.source.repo.toLowerCase() === hubPick!.repo.toLowerCase() && m.files.some((f) => f.role === 'model' && f.path === first.path && f.bytes === first.bytes) && !catalogSet(m).problem);
      if (cat) { asCatalog = { id: cat.id, pick: hubPick }; choice.model = cat.id; hubPick = undefined; }
    }
    let { plan } = await this.report(choice, hubPick, { ownerPage });
    // a catalog model the plan does not offer as that model (not among its suggestions for this PC) is set up from what was
    // read instead: the owner's choice is never swapped for another model
    if (asCatalog && plan.state !== 'server' && (plan.state !== 'offer' || plan.model?.id !== asCatalog.id)) {
      delete choice.model;
      hubPick = asCatalog.pick;
      ({ plan } = await this.report(choice, hubPick, { ownerPage }));
    }
    if (plan.state === 'server') throw coded(`${plan.server!.name} is already set up${plan.server!.state === 'running' ? ' and running' : ''}. Choose Set up another model to set up a second one.`, 'CONFLICT');
    if (plan.state !== 'offer' || !plan.model) throw coded(plan.why ?? 'This PC has not been read yet, so nothing can be set up.', 'CONFLICT');
    // a catalog model named by the press but not among this PC's suggestions (the list holds the five largest that fit) was
    // set up as the plan's own pick instead (list 3 real use, 2026-11-23: Qwen3.5 4B asked, Qwen3.6 35B A3B planned): never
    // swapped, said plainly
    if (choice.model && !hubPick && plan.model.id !== choice.model) {
      const asked = this.opts.deps().catalog().catalog.models.find((m) => m.id === choice.model);
      throw coded(`${asked ? asked.name : choice.model} is not one of the models offered in one click on this PC, so nothing was set up. Choose one from the list, or set it up under Advanced.`, 'CONFLICT');
    }
    if (plan.blocked) throw coded(plan.blocked, 'CONFLICT');
    // a card asked for that is not one of this PC's is refused, never set up on another card in its place (2026-11-23)
    if (plan.cardProblem) throw coded(plan.cardProblem.replace(/, so the card was chosen as usual\.$/, '. Nothing was set up.'), 'CONFLICT');
    const chosenCard = plan.cardChosen ? plan.cards.find((c) => c.id === plan.cardChosen) : undefined;
    const { another: _another, ...kept } = choice;
    // M3: set windowChosen only when the window that runs equals the window asked for; windowOwner only on the owner's page
    const windowChosen = choice.window !== undefined && plan.model.window === choice.window ? true as const : undefined;
    const windowOwner = windowChosen && ownerPage ? true as const : undefined;
    const plannedRow = plan.model.windows.find((w) => w.tokens === plan.model!.window);
    const windowUnjudged = plannedRow && !plannedRow.known ? true as const : undefined;
    return this.start({
      model: { id: plan.model.id, name: plan.model.name }, folders: { models: plan.folders.models, engines: plan.folders.engines }, window: plan.model.window, ...(windowChosen ? { windowChosen } : {}), ...(windowOwner ? { windowOwner } : {}), ...(windowUnjudged ? { windowUnjudged } : {}), ...(hubPick ? { hub: hubPick } : {}),
      ...(chosenCard ? { card: { id: chosenCard.id, name: chosenCard.name } } : {}), ...(plan.model.present && plan.model.id.startsWith(LIBRARY_PICK) ? { file: plan.model.present } : {}),
      ...(plan.model.flashAttention ? { flashAttention: plan.model.flashAttention } : {}),
      choice: { ...kept, ...(hubPick ? { hub: { repo: hubPick.repo, revision: hubPick.revision, choice: hubPick.choice } } : { model: plan.model.id }), window: plan.model.window },
    }, { ownerPage });
  }

  /** Start a run (begin makes the plan first; tests call this directly). */
  start(s: { model: { id: string; name: string }; folders: { models: string; engines: string }; window?: number; windowChosen?: true; windowOwner?: true; windowUnjudged?: true; hub?: HubPick; choice?: OneClickChoice; card?: { id: string; name: string }; file?: string; flashAttention?: FlashAttentionPlan }, opts: { ownerPage?: boolean } = {}): OneClickRunView {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    if (oneClickActive(this.stored?.run)) throw coded('A setup is already running. One at a time: cancel it, or wait for it to finish.', 'CONFLICT');
    const windowOwner = s.windowOwner ?? (s.windowChosen && opts.ownerPage === true ? true as const : undefined);
    const run: OneClickRunView = {
      id: randomBytes(4).toString('hex'), state: 'running', step: 'folders', model: { ...s.model }, folders: { ...s.folders }, ...(s.window ? { window: s.window } : {}), ...(s.windowChosen ? { windowChosen: true } : {}), ...(windowOwner ? { windowOwner: true } : {}), ...(s.windowUnjudged ? { windowUnjudged: true } : {}), ...(s.hub ? { hub: s.hub } : {}),
      ...(s.card ? { card: { ...s.card } } : {}), ...(s.file ? { file: s.file } : {}), ...(s.flashAttention ? { flashAttention: { ...s.flashAttention } } : {}),
      steps: ONECLICK_STEPS.map((id) => ({ id, state: 'waiting' as const })), facts: {}, startedAt: new Date(this.now()).toISOString(),
    };
    this.stored = { version: FILE_VERSION, run, choice: s.choice ?? { model: s.model.id } };
    this.save();
    this.go(opts.ownerPage === true);
    return this.view()!;
  }

  /** Try again: resume at the step that did not finish (failed, cancelled or stopped). The steps before it are not run again. */
  retry(opts: { ownerPage?: boolean } = {}): OneClickRunView {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const r = this.stored?.run;
    if (!r) throw coded('There is no setup to try again. Click Set it up.', 'CONFLICT');
    if (r.state === 'running') throw coded('The setup is running.', 'CONFLICT');
    if (r.state === 'done') throw coded('The setup finished; there is nothing to try again.', 'CONFLICT');
    for (const s of r.steps) if (s.state === 'failed' || s.state === 'stopped' || s.state === 'running') { s.state = 'waiting'; delete s.detail; delete s.progress; }
    Object.assign(r, { state: 'running' });
    delete r.detail; delete r.endedAt;
    this.save();
    this.go(opts.ownerPage === true);
    return this.view()!;
  }

  /** Cancel: stop the step under way through its own Cancel or Stop, then end the run there. Try again continues from it. */
  async cancel(): Promise<OneClickRunView> {
    const r = this.stored?.run, j = this.job;
    if (!r || !j || r.state !== 'running') throw coded('No setup is running.', 'CONFLICT');
    if (!j.stopping) {
      j.stopping = 'cancel';
      j.controller.abort();
      if (r.step) await this.steps.cancel(r.step, { ...r.facts }).catch(() => undefined);
    }
    await within(j.done, END_WAIT_MS);
    return this.view()!;
  }

  /** Resolves once the run under way has ended (tests). */
  settled(): Promise<void> { return this.job?.done ?? Promise.resolve(); }

  /** At quit: the run stops at its step (the install, download or server it was on is stopped by its own service's
   * shutdown), recorded as stopped so the next start shows where. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const j = this.job;
    if (!j || !oneClickActive(this.stored?.run)) return;
    j.stopping ??= 'shutdown';
    j.controller.abort();
    await within(j.done, END_WAIT_MS);
  }

  private go(ownerPage = false): void {
    let finish!: () => void;
    const job: Job = { controller: new AbortController(), done: new Promise<void>((r) => { finish = r; }) };
    this.job = job;
    void this.loop(job, ownerPage).catch((error) => this.end(job, 'failed', `The setup stopped: ${(error as Error).message}`)).finally(finish);
  }

  private end(job: Job, state: OneClickRunView['state'], detail?: string): void {
    const r = this.stored?.run;
    if (!r || this.job !== job || r.state !== 'running' || state === 'running') return;
    Object.assign(r, { state, endedAt: new Date(this.now()).toISOString() });
    if (detail) r.detail = detail; else delete r.detail;
    if (state === 'done') r.step = null;
    this.save();
    if (!this.runFinishedListeners.size) return;
    const event: RunFinishedEvent = { id: r.id, state, model: { ...r.model }, ...(r.window !== undefined ? { window: r.window } : {}), ...(r.detail ? { detail: r.detail } : {}) };
    for (const fn of [...this.runFinishedListeners]) {
      try { fn(event); } catch { /* listener errors never break setup completion */ }
    }
  }

  private async loop(job: Job, ownerPage: boolean): Promise<void> {
    const r = this.stored!.run;
    for (const id of ONECLICK_STEPS) {
      const s = r.steps.find((x) => x.id === id)!;
      if (s.state === 'done' || s.state === 'skipped') continue;
      r.step = id;
      if (job.controller.signal.aborted) { s.state = 'stopped'; return this.end(job, job.stopping === 'shutdown' ? 'stopped' : 'cancelled', this.stopWords(job, id)); }
      // paused between steps: the run stops before the next one (each step's own call would refuse it anyway)
      const held = this.opts.pause?.holding();
      if (held) { s.state = 'stopped'; return this.end(job, 'stopped', `${held.replace(/\s+$/, '')} Setting up stopped before "${WORDS[id]}"; Try again continues from it once Lattice Aspect is resumed.`); }
      s.state = 'running';
      delete s.detail; delete s.progress; delete s.title;
      this.save();
      const ctx: StepContext = {
        run: this.view()!, facts: { ...r.facts }, signal: job.controller.signal, ownerPage,
        progress: (p) => { if (s.state === 'running') s.progress = { doneBytes: Math.max(0, p.doneBytes), totalBytes: p.totalBytes, ...(p.what ? { what: p.what } : {}) }; },
      };
      try {
        const out = await this.steps.run[id](ctx);
        s.state = out.skipped ? 'skipped' : 'done';
        const line = out.skipped ?? out.detail;
        if (line) s.detail = line;
        if (out.title) s.title = out.title;
        delete s.progress;
        Object.assign(r.facts, out.facts ?? {});
        this.save();
      } catch (error) {
        delete s.progress;
        if (job.controller.signal.aborted || error instanceof Stopped) { s.state = 'stopped'; return this.end(job, job.stopping === 'shutdown' ? 'stopped' : 'cancelled', this.stopWords(job, id)); }
        s.state = 'failed';
        const why = (error as Error).message.trim() || 'it did not finish.';
        s.detail = why;
        return this.end(job, 'failed', `"${WORDS[id]}" did not finish: ${why} Try again continues from this step.`);
      }
    }
    this.end(job, 'done');
  }

  private stopWords(job: Job, id: OneClickStepId): string {
    return job.stopping === 'shutdown' ? `Lattice Aspect closed while it was at "${WORDS[id]}". Try again continues from that step.` : `Cancelled at "${WORDS[id]}". Nothing was left half done; Try again continues from this step.`;
  }
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let t: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise((r) => { t = setTimeout(r, ms); })]);
  if (t) clearTimeout(t);
}

/** Wait for a job another service runs to end, reading its progress every half second; a cancel ends the wait. */
async function follow(done: () => boolean, signal: AbortSignal, tick: () => void): Promise<void> {
  for (;;) {
    tick();
    if (done()) return;
    if (signal.aborted) throw new Stopped('');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { signal.removeEventListener('abort', on); resolve(); }, POLL_MS);
      const on = () => { clearTimeout(t); resolve(); };
      signal.addEventListener('abort', on, { once: true });
    });
  }
}

const need = <T>(v: T | undefined, what: string): T => { if (!v) throw coded(`${what} is not available in this service.`, 'UNAVAILABLE'); return v; };

/** A library model file by its path, as the library holds it now (a model chosen from the card's list, 2026-11-23). */
const libraryPath = (file: string, library: LibraryReport): string | undefined => library.models.find((m) => samePath(m.path, file))?.path;

/** A card named by the page, an agent or the voice: its id or a few words of its name, at most 80 characters. */
const cardWords = (v: string): boolean => { const t = v.trim(); return t.length > 0 && t.length <= 80 && !/[\0\r\n]/.test(t); };

/** An install's bytes so far: the files fetched whole, and the one coming down now. */
function installBytes(v: InstallView | null): number {
  if (!v) return 0;
  const done = v.files.filter((f) => f.state === 'done' || f.state === 'reused').reduce((n, f) => n + f.bytes, 0);
  return v.step === 'download' ? done + (v.download?.receivedBytes ?? 0) : v.files.reduce((n, f) => n + f.bytes, 0);
}

/** The catalog profile's settings the walk's short form does not set (its window, layers, speculative setting and flash
 * attention are the walk's own choice; flash attention is the decision serverDraft judged the windows with, from the same
 * profile, P3): the KV cache type, the batch sizes and how many requests at once. */
function throughputOf(s: Partial<LaunchProfileInput>): Partial<LaunchProfileInput> {
  return { ...(s.kvCacheType ? { kvCacheType: s.kvCacheType } : {}), ...(s.batch !== undefined ? { batch: s.batch } : {}), ...(s.ubatch !== undefined ? { ubatch: s.ubatch } : {}), ...(s.concurrentRequests !== undefined ? { concurrentRequests: s.concurrentRequests } : {}) };
}

/** The real steps, each through the call a tab of Local models makes. */
export function oneClickSteps(deps: () => OneClickDeps): OneClickSteps {
  const catalogModel = (id: string) => { const m = deps().catalog().catalog.models.find((x) => x.id === id); if (!m) throw coded('That model is no longer in the catalog.', 'NOT_FOUND'); return m; };
  const firstEngine = async () => engineChoices(await need(deps().engines(), 'Installing the program').report(), deps().detection())[0];
  return {
    run: {
      async folders(c) {
        const d = deps(), models = need(d.models(), 'The model library'), engines = need(d.engines(), 'Installing the program');
        const made: string[] = [];
        const library = await models.report(true);
        const present = c.run.file ? libraryPath(c.run.file, library) : c.run.hub ? hubFilesPresent(c.run.hub, library).present : filesPresent(catalogModel(c.run.model.id), library).present;
        if (!present) {
          const dir = c.run.folders.models;
          if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); made.push(dir); }
          if (!models.list().some((f) => samePath(f, dir))) models.addFolder(dir);
        }
        if (!(await firstEngine()) && !(await engines.report()).folder) {
          const dir = c.run.folders.engines;
          if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); made.push(dir); }
          engines.setFolder(dir);
        }
        return made.length ? { detail: `Made ${made.join(' and ')}.` } : { skipped: 'The folders were already there.' };
      },
      async engine(c) {
        const engines = need(deps().engines(), 'Installing the program');
        const have = await firstEngine();
        if (have) { const w = programWords(have); return { skipped: `Already on this PC: ${w.text}.`, ...(w.title ? { title: w.title } : {}), facts: { program: have.program } }; }
        const check = await engines.check(SUGGESTED_ENGINE);
        if (check.problem || !check.tag) throw coded(check.problem ?? 'GitHub named no build to install.', 'UNAVAILABLE');
        if (c.signal.aborted) throw new Stopped('');
        const total = (check.assets ?? []).reduce((n, a) => n + a.bytes, 0) || null;
        engines.install(SUGGESTED_ENGINE, check.tag);
        await follow(() => !installActive(engines.installView()), c.signal, () => { const v = engines.installView(); c.progress({ doneBytes: installBytes(v), totalBytes: total, what: `llama.cpp ${check.tag}` }); });
        const v = engines.installView();
        if (v?.state !== 'done') throw new Error(v?.detail ?? 'The install did not finish.');
        const now = await firstEngine();
        if (!now) throw new Error('The build was installed, but no llama.cpp server program was found in it.');
        return { detail: `Installed llama.cpp ${check.tag}${v.dir ? ` in ${v.dir}` : ''}.`, facts: { program: now.program } };
      },
      async model(c) {
        const models = need(deps().models(), 'The model library');
        // a model from Hugging Face's library (2026-11-22): its files as a set, at the pinned commit, each verified
        // a model file of the library chosen from the card's list (2026-11-23): already here, nothing to fetch
        if (c.run.file) {
          const at = libraryPath(c.run.file, await models.report(true));
          if (!at) throw new Error(`The model file ${c.run.file} is not in the model library now.`);
          return { skipped: `It is already in the model library: ${at}.`, facts: { modelPath: at } };
        }
        const h = c.run.hub;
        if (h) {
          const here = hubFilesPresent(h, await models.report(true));
          if (here.present) return { skipped: `Its files are already in the model library: ${here.present}.`, facts: { modelPath: here.present } };
          const total = h.files.reduce((n, f) => n + f.bytes, 0);
          await models.startSet({ repo: h.repo, revision: h.revision, files: h.files, folder: c.run.folders.models }, { ownerPage: c.ownerPage });
          await follow(() => !setActive(models.setView()), c.signal, () => { const s = models.setView(); c.progress({ doneBytes: s?.doneBytes ?? 0, totalBytes: s?.totalBytes ?? total, ...(s && s.current !== null && s.files[s.current] ? { what: s.files[s.current]!.path } : {}) }); });
          const s = models.setView();
          if (s?.state !== 'done') throw new Error(s?.detail ?? 'The download did not finish.');
          return { detail: s.detail ?? 'Downloaded and verified.', facts: { modelPath: path.join(s.dir, ...h.files[0]!.path.split('/')) } };
        }
        const m = catalogModel(c.run.model.id);
        const files = filesPresent(m, await models.report(true));
        if (files.present) return { skipped: `Its files are already in the model library: ${files.present}.`, facts: { modelPath: files.present } };
        const total = files.files.reduce((n, f) => n + f.bytes, 0);
        await models.startSetFromCatalog(m, c.run.folders.models, undefined, { ownerPage: c.ownerPage });
        await follow(() => !setActive(models.setView()), c.signal, () => { const s = models.setView(); c.progress({ doneBytes: s?.doneBytes ?? 0, totalBytes: s?.totalBytes ?? total, ...(s && s.current !== null && s.files[s.current] ? { what: s.files[s.current]!.path } : {}) }); });
        const s = models.setView();
        if (s?.state !== 'done') throw new Error(s?.detail ?? 'The download did not finish.');
        const main = m.files.find((f) => f.role === 'model');
        if (!main) throw new Error(`${m.name} has no model file in the catalog.`);
        return { detail: s.detail ?? 'Downloaded and verified.', facts: { modelPath: path.join(s.dir, ...main.path.split('/')) } };
      },
      async profile(c) {
        const d = deps(), models = need(d.models(), 'The model library'), profiles = need(d.profiles(), 'Launch profiles');
        const library = await models.report(true);
        const model = library.models.find((x) => samePath(x.path, c.facts.modelPath));
        if (!model) throw new Error(`The model file ${c.facts.modelPath ?? ''} is not in the model library now.`);
        const choices = engineChoices(await need(d.engines(), 'Installing the program').report(), d.detection());
        const engine = choices.find((e) => samePath(e.program, c.facts.program)) ?? choices[0];
        if (!engine) throw new Error('No llama.cpp server program is on this PC now.');
        const report = profiles.report();
        const existing = report.profiles.find((v) => v.profile.backend === 'llama-cpp' && samePath(v.profile.model, model.path) && samePath(v.profile.executable, engine.program));
        if (existing) return { skipped: `Already saved as ${existing.profile.name}.`, facts: { program: engine.program, profileId: existing.profile.id, alias: aliasFor(existing.profile), ...(existing.profile.contextTokens ? { window: existing.profile.contextTokens } : {}) } };
        // the walk's own reads of the build: what it can do (for MTP) and its devices (for the card), each once; a read that
        // fails leaves that choice to the build, as the walk does
        const reader = profiles.capabilities;
        const caps = reader ? await reader.readCapabilities(engine.program).catch(() => undefined) : undefined;
        if (c.signal.aborted) throw new Stopped('');
        const devices = reader ? await reader.listDevices(engine.program).catch(() => undefined) : undefined;
        if (c.signal.aborted) throw new Stopped('');
        const hardware = d.hardware(), catalog = d.catalog();
        const draft = serverDraft(model, engine, { hardware, catalog, library, profiles: report, detection: d.detection(), ...(caps?.capabilities ? { capabilities: caps.capabilities } : {}), ...(devices?.devices?.length ? { devices: devices.devices } : {}), ...(c.run.card ? { card: c.run.card.id } : {}), ...(c.run.flashAttention ? { plannedFlashAttention: c.run.flashAttention } : {}) });
        // the card the owner chose (2026-11-23): set up on it, or not at all; never on another card in its place
        if (c.run.card && draft.card !== c.run.card.name) throw new Error(`${c.run.model.name} could not be set up on ${c.run.card.name}, the card you chose: ${draft.cardNote}`);
        // the plan's window, re-judged against the file's real header on disk (M3 & L3, 2026-11-25): off-ladder and
        // non-fitting windows are refused (or stepped down when automatic), and a tight window runs only when the owner
        // explicitly chose it on the model's page
        const win = resolveProfileWindow({ runWindow: c.run.window, windowChosen: c.run.windowChosen, windowOwner: !!(c.run.windowOwner && c.ownerPage), windowUnjudged: c.run.windowUnjudged, max: model.header?.facts?.contextLength, draft });
        if ('refused' in win) throw new Error(win.refused);
        const cp = catalogProfileFor(model, catalog, hardware, win.window);
        // named as the card and the run name it (2026-11-23, one spelling everywhere): the catalog's display name, not the
        // file header's ("Qwen3.5 9B", never "Qwen3.5-9B" on the status card after "Setting up Qwen3.5 9B")
        const name = c.run.model.name.trim().slice(0, 60) || draft.input.name;
        // the name of the card it chose, saved for display only (2026-11-25): On this PC names the card, not only its device.
        // Never the card tag (`card`), whose rules (one server per tagged card, the known card labels) do not apply here
        const view = await profiles.create({ ...draft.input, name, ...(cp ? throughputOf(settingsFromCatalog(cp.settings)) : {}), contextTokens: win.window, ...(draft.devices && draft.card ? { cardName: displayCardName(draft.card) } : {}) });
        const saved = view.profile.contextTokens ?? win.window;
        return {
          detail: `${win.note ? `${win.note} ` : ''}Saved as ${view.profile.name}: ${tokens(saved)} tokens, port ${view.profile.port}${draft.devices ? `, on ${draft.devices}${draft.card ? ` (${draft.card})` : ''}` : draft.card ? `, the card left to the program (${draft.card} has the most room)` : ''}${draft.mtp.on ? ', MTP on' : ''}${draft.projector ? ', image input on' : ''}.`,
          facts: { program: engine.program, profileId: view.profile.id, alias: aliasFor(view.profile), window: saved },
        };
      },
      async start(c) {
        const profiles = need(deps().profiles(), 'Launch profiles');
        const id = c.facts.profileId;
        if (!id) throw new Error('No launch profile was saved.');
        const before = profiles.get(id);
        if (before.state === 'running' || before.state === 'linked') return { skipped: `${before.profile.name} is already running.` };
        if (c.signal.aborted) throw new Stopped('');
        await profiles.start(id);
        await Promise.race([profiles.settled(id), new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve(), { once: true }))]);
        if (c.signal.aborted) throw new Stopped('');
        const v = profiles.get(id);
        if (v.state !== 'running') throw new Error(`${v.detail ?? `${v.profile.name} did not start.`}${v.lines?.length ? ` Its log's last line: ${v.lines[v.lines.length - 1]}` : ''}`);
        return { detail: `${v.profile.name} answers on 127.0.0.1:${v.profile.port}${v.servedWindow ? `, serving a ${tokens(v.servedWindow)} tokens window` : ''}.` };
      },
      async connect(c) {
        const id = c.facts.profileId ? profileEndpointId(c.facts.profileId) : '';
        const e = deps().endpoints().find((x) => x.id === id);
        if (!e) throw new Error('The server answers, but it is not listed for new conversations. Its state is on the Servers tab under Advanced.');
        return { detail: `New conversations can use it as ${e.label}.`, facts: { endpoint: id } };
      },
    },
    async cancel(step, facts) {
      const d = deps();
      if (step === 'engine' && installActive(d.engines()?.installView())) await d.engines()!.cancel().catch(() => undefined);
      if (step === 'model' && setActive(d.models()?.setView())) await d.models()!.cancelSet().catch(() => undefined);
      if (step === 'start' && facts.profileId) {
        const p = d.profiles();
        if (p && p.get(facts.profileId).state === 'starting') await p.stop(facts.profileId).catch(() => undefined);
      }
    },
  };
}

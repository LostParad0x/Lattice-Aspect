import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { writeConfigChange } from '../config/file.js';
import { coded } from '../lib/http.js';
import { ownerLabel } from '../lib/owner.js';
import { accountRoutes } from '../agents/managed/account-routes.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import { talkPatchSchema } from './settings.js';
import { brains as serviceBrains, type BrainRegistry } from './talk/brain/registry.js';
import { talkEndpoints } from './talk/talk-api.js';
import { ASR_FILES, VAD_FILES } from './talk/ears.js';
import { AUDIOCPP_SERVER, readAudioCppVoice } from './talk/speech/audiocpp.js';
import { KOKORO_FILES, synthesizeKokoroSample } from './talk/speech/kokoro.js';
import { scanVoiceSetup, type SetupScanOptions } from './setup-scan.js';
import { SetupDownloader, type SetupDownloadOptions, type SetupFacts } from './setup-download.js';
import { SpeechCppEngine } from './talk/speech/speechcpp.js';
import { parseLoopback } from './talk/speech/loopback.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { VoiceTalkSettings } from '../../shared/voice.js';
import {
  SETUP_DOWNLOAD_IDS, planVoiceSetup, setupRunActive, type SetupDownloadId,
  type AudioCppOffer, type ConfiguredHere, type SetupLocalServer, type VoiceCardInfo, type VoiceSetupChoice, type VoiceSetupInputs, type VoiceSetupPatch, type VoiceSetupReport, type VoiceSetupScan,
} from '../../shared/voice-setup.js';

/**
 * The one-press voice setup's service (2026-11-23; shared/voice-setup.ts makes the plan; docs/voice/README.md, "Set up voice
 * in one press"). It reads the state the plan is made from, each time the card asks, and carries out the press.
 *
 * What it reads, and nothing more: the voice settings; whether Voice talk is on; the graphics cards (Local models' hardware
 * reading, kept a minute); a read-only scan of this PC for the speech programs, models, voices and hearing models
 * (setup-scan.ts, kept two minutes, six seconds at most); whether each configured path is there; what each CLI brain lacks
 * (the brain registry's own lookup, which starts nothing); Local models' servers that answer now (each read on loopback, as
 * the local brain's picker reads them); and the free space where downloads would go. It starts, fetches and writes nothing.
 *
 * The press (`press`): the plan is made again from what is true now and the owner's choice, and refused unless it offers
 * something and nothing blocks it, or the downloads it would do are not the ones the card showed. Then the downloads start
 * (setup-download.ts, when the plan offers any: audio.cpp's program and package, through Local models' downloader) and the
 * voice settings its `set` steps name are written, through the same stores and checks as Settings (talkPatchSchema,
 * VoiceSettingsStore). When the downloads are in place their paths are written too. Nothing is started: no speech server,
 * no brain, no call. Cancel stops the downloads, keeping what was downloaded.
 *
 * With speech.cpp chosen and no program named, its address is asked once (GET /health on loopback, two seconds): a server
 * The owner runs himself that answers is kept as it is.
 */

const SCAN_KEEP_MS = 2 * 60_000;
const DEFAULT_FOLDER = ['Lattice Aspect', 'Voice'];

export interface VoiceSetupOptions {
  /** The per-user home: downloads go under <home>\Lattice Aspect\Voice unless the owner names a folder. */
  home?: string;
  brains?: BrainRegistry;
  /** The hardware reading (Local models' profiler); tests give their own. */
  hardware?: () => Promise<HardwareProfile | null>;
  /** Tests and the QA stand-in: the folders the scan looks through in place of the drives and the user's folders. */
  scanRoots?: SetupScanOptions['roots'];
  scan?: (o: SetupScanOptions) => Promise<VoiceSetupScan>;
  /** The free space at a folder (the nearest that exists); tests give their own. */
  drive?: (dir: string) => Promise<{ drive: string; freeBytes: number | null }>;
  /** Tests: the downloads' stand-in GitHub and Hugging Face, the files expected, tar and the rest (setup-download.ts). */
  download?: Partial<Omit<SetupDownloadOptions, 'done'>>;
  /** Tests: whether a speech.cpp server the owner runs answers at its address. */
  ownSpeechServer?: (url: string) => Promise<boolean>;
  /** Tests: override detected sign-in and account-route state for CLI brains (codex, claude). */
  brainState?: VoiceSetupInputs['brainState'];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const isFile = (p: string) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; } };

/** Which configured paths are there now. */
export function configuredHere(t: VoiceTalkSettings): ConfiguredHere {
  const s = t.speech, ref = s.audiocpp.voiceRef.trim(), spVoice = s.speechcpp.voiceFile.trim();
  let voiceOk = false;
  if (ref) { try { readAudioCppVoice(ref); voiceOk = true; } catch { voiceOk = false; } }
  let spVoiceOk = false;
  if (spVoice) {
    if (/\.wav$/i.test(spVoice)) { try { readAudioCppVoice(spVoice); spVoiceOk = true; } catch { spVoiceOk = false; } }
    else spVoiceOk = isFile(spVoice);
  }
  return {
    vad: isDir(t.ears.vadFolder) && VAD_FILES.every((f) => isFile(path.join(t.ears.vadFolder, f))),
    asr: isDir(t.ears.asrFolder) && ASR_FILES.every((f) => isFile(path.join(t.ears.asrFolder, f))),
    speechcppProgram: isFile(s.speechcpp.program), speechcppModel: isFile(s.speechcpp.model), speechcppVoice: spVoiceOk,
    audiocppFolder: isFile(path.join(s.audiocpp.folder, AUDIOCPP_SERVER)) && path.isAbsolute(s.audiocpp.folder), audiocppModel: isFile(s.audiocpp.model), audiocppVoice: voiceOk,
    kokoroFolder: isDir(s.kokoro.folder) && path.isAbsolute(s.kokoro.folder) && KOKORO_FILES.every((f) => isFile(path.join(s.kokoro.folder, f))),
  };
}

/** A folder the owner names for downloads: a full path on a lettered drive, not a whole drive. */
export function setupFolderProblem(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return 'Give the full path of a folder, such as D:\\Lattice Aspect\\Voice.';
  const s = v.trim();
  if (s.length > 300 || /[\0\r\n]/.test(s)) return 'That folder\'s path is too long.';
  if (!/^[A-Za-z]:[\\/]/.test(s) || /[<>"|?*]/.test(s.slice(2)) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return `${s} is not a full path on one of this PC's drives, such as D:\\Lattice Aspect\\Voice.`;
  if (/^[A-Za-z]:[\\/]*$/.test(s)) return `${s} is a whole drive. Name a folder on it, such as ${s.slice(0, 2)}\\Lattice Aspect\\Voice.`;
  return undefined;
}

export class VoiceSetup {
  private scanned?: { at: number; scan: VoiceSetupScan; key: string };
  private scanning?: Promise<VoiceSetupScan>;
  /** A1 / B2: when switching away from an already-working engine while downloads run, defer the speech switch until downloads finish — and only apply it if Settings still hold what the press saw. */
  private deferred?: {
    runId: string;
    speech: NonNullable<VoiceSetupPatch['talk']['speech']>;
    expected: { engine: string; spProgram: string; spModel: string; auFolder: string; auModel: string; koFolder: string; oaUrl: string };
  };
  /** The press whose downloads, once in place, move calls to Voice talk. */
  private pathRun?: string;
  /** B1: custom voices folders explicitly chosen by an approved press() (never from a plain GET report()). */
  private pressedSampleDirs = new Set<string>();
  /** Caps local CPU Kokoro sample synthesis to one preview at a time. */
  private kokoroSampleBusy = false;
  /** audio.cpp's downloads, through Local models' downloader (absent while that module is off). */
  readonly downloader: SetupDownloader;

  constructor(private readonly ctx: AppContext, private readonly opts: VoiceSetupOptions = {}) {
    this.downloader = new SetupDownloader({
      library: () => ctx.localModels, pause: ctx.pause, env: opts.env, ...opts.download,
      done: (facts, runId) => this.downloaded(facts, runId),
      onAbort: (runId) => { if (this.deferred?.runId === runId) this.deferred = undefined; if (this.pathRun === runId) this.pathRun = undefined; },
    });
  }

  /** The downloads are in place: their paths go into the voice settings, and calls move to Voice talk if the press said so. */
  private downloaded(facts: SetupFacts, runId?: string): string | void {
    const note = this.placed(facts, runId);
    if (runId && this.pathRun === runId) { this.pathRun = undefined; this.voice().settings.updateTalk(talkPatchSchema.parse({ path: 'talk' })); }
    return note;
  }

  /** The paths (and any deferred engine switch from A1) go into the voice settings atomically.
   * B2: if Voice settings changed while a deferred switch downloaded, keep the downloaded files and do not overwrite the person's choice. */
  private placed(facts: SetupFacts, runId?: string): string | void {
    const def = runId && this.deferred?.runId === runId ? this.deferred : undefined;
    if (def) this.deferred = undefined;
    const cur = this.voice().settings.get().talk.speech;
    const settingsChanged = !!def && (
      cur.engine !== def.expected.engine
      || cur.speechcpp.program !== def.expected.spProgram
      || cur.speechcpp.model !== def.expected.spModel
      || cur.audiocpp.folder !== def.expected.auFolder
      || cur.audiocpp.model !== def.expected.auModel
      || cur.kokoro.folder !== def.expected.koFolder
      || cur.openaiCompatible.url !== def.expected.oaUrl
    );
    const deferred = def && !settingsChanged ? def.speech : undefined;
    const targetEngine = deferred?.engine ?? cur.engine;
    const setSpVoice = facts.voiceRef && (targetEngine === 'speechcpp' || !cur.speechcpp.voiceFile.trim() || !!facts.speechcppProgram || !!facts.speechcppModel);
    const setAuVoice = facts.voiceRef && (targetEngine === 'audiocpp' || !cur.audiocpp.voiceRef.trim() || !!facts.folder || !!facts.model);
    const audiocpp = { ...(deferred?.audiocpp ?? {}), ...(facts.folder ? { folder: facts.folder } : {}), ...(facts.model ? { model: facts.model } : {}), ...(setAuVoice ? { voiceRef: facts.voiceRef } : {}) };
    const speechcpp = { ...(deferred?.speechcpp ?? {}), ...(facts.speechcppProgram ? { program: facts.speechcppProgram } : {}), ...(facts.speechcppModel ? { model: facts.speechcppModel } : {}), ...(setSpVoice ? { voiceFile: facts.voiceRef } : {}) };
    const kokoro = { ...(deferred?.kokoro ?? {}), ...(facts.kokoroFolder ? { folder: facts.kokoroFolder } : {}) };
    const ears = { ...(facts.vadFolder ? { vadFolder: facts.vadFolder } : {}), ...(facts.asrFolder ? { asrFolder: facts.asrFolder } : {}) };
    const speech = { ...(deferred?.engine ? { engine: deferred.engine } : {}), ...(Object.keys(audiocpp).length ? { audiocpp } : {}), ...(Object.keys(speechcpp).length ? { speechcpp } : {}), ...(Object.keys(kokoro).length ? { kokoro } : {}) };
    if (settingsChanged) {
      // Keep the downloaded files on disk and do not switch or overwrite the person's Voice settings choice.
      if (Object.keys(ears).length) this.voice().settings.updateTalk(talkPatchSchema.parse({ ears }));
      return 'The speech engine was not switched because Voice settings changed while the files were downloading; the downloaded files were kept.';
    }
    const patch = talkPatchSchema.parse({ ...(Object.keys(speech).length ? { speech } : {}), ...(Object.keys(ears).length ? { ears } : {}) });
    if (Object.keys(patch).length) this.voice().settings.updateTalk(patch);
  }

  /** Safe read-only WAV sample lookup for in-browser preview without starting any speech server (V7 / A6). Only allows a
   * real RIFF/WAVE file (no traversal, no symlinks) with a .txt beside it that is configured, scanned, or in an offered voices folder. */
  voiceSample(rawPath: string): Buffer {
    const file = String(rawPath ?? '').trim();
    if (!file || /[\0\r\n]/.test(file) || !path.isAbsolute(file) || !/\.wav$/i.test(file) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)) {
      throw coded('Voice preview needs a valid .wav reference on this PC.', 'BAD_REQUEST');
    }
    const resolved = path.resolve(file);
    const parent = path.dirname(resolved);
    const norm = (p: string) => path.resolve(p).toLowerCase();
    const tryReal = (p: string) => { try { return fs.realpathSync(p).toLowerCase(); } catch { return norm(p); } };
    const s = this.voice().settings.get().talk.speech;
    const rawFiles = [
      ...(s.audiocpp.voiceRef.trim() ? [s.audiocpp.voiceRef] : []),
      ...(s.speechcpp.voiceFile.trim() ? [s.speechcpp.voiceFile] : []),
      ...(this.scanned?.scan.audiocppVoices ?? []).filter((v) => !v.backup).map((v) => v.path),
    ];
    const rawDirs = [path.join(this.defaultFolder().folder, 'voices'), ...this.pressedSampleDirs];
    // Allow-list check before touching disk (prevents existence probing outside allowed paths)
    const allowedNormFiles = new Set(rawFiles.map(norm));
    const allowedNormDirs = new Set(rawDirs.map(norm));
    if (!allowedNormFiles.has(norm(resolved)) && !allowedNormDirs.has(norm(parent))) {
      throw coded('That recording is not in the voice list.', 'FORBIDDEN');
    }
    let st: fs.Stats;
    try { st = fs.lstatSync(resolved); } catch { throw coded('That voice recording was not found.', 'NOT_FOUND'); }
    if (!st.isFile() || st.isSymbolicLink() || st.size > 10 * 1024 * 1024) throw coded('That voice recording cannot be previewed.', 'BAD_REQUEST');
    let parentSt: fs.Stats;
    try { parentSt = fs.lstatSync(parent); } catch { throw coded('That voice recording was not found.', 'NOT_FOUND'); }
    if (!parentSt.isDirectory() || parentSt.isSymbolicLink()) throw coded('That voice recording cannot be previewed.', 'BAD_REQUEST');
    // Re-check resolved real paths so a symlinked/junctioned ancestor cannot escape the allow-list
    const realFile = tryReal(resolved);
    const realParent = tryReal(parent);
    const allowedRealFiles = new Set(rawFiles.map(tryReal));
    const allowedRealDirs = new Set(rawDirs.map(tryReal));
    if (!allowedRealFiles.has(realFile) && !allowedRealDirs.has(realParent)) {
      throw coded('That recording is not in the voice list.', 'FORBIDDEN');
    }
    readAudioCppVoice(resolved);
    const buf = fs.readFileSync(resolved);
    if (buf.length < 44 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {
      throw coded('That file is not a valid WAV audio recording.', 'BAD_REQUEST');
    }
    return buf;
  }

  /** Local CPU WAV sample for a Kokoro speaker once Kokoro-82M is on disk (no GPU, no speech server; bounded to 1 at a time). */
  async kokoroSample(rawSpeaker: string): Promise<Buffer> {
    const speaker = String(rawSpeaker ?? '').trim().toLowerCase() || 'af_heart';
    if (!/^[a-z0-9_]{1,40}$/.test(speaker)) throw coded('Choose a valid Kokoro speaker id.', 'BAD_REQUEST');
    if (this.kokoroSampleBusy) throw coded('Another voice sample is already playing. Wait a moment and try again.', 'CONFLICT');
    const s = this.voice().settings.get().talk.speech.kokoro;
    const configured = s.folder.trim();
    const valid = (dir: string) => isDir(dir) && path.isAbsolute(dir) && KOKORO_FILES.every((f) => isFile(path.join(dir, f)));
    const folder = valid(configured)
      ? configured
      : (this.scanned?.scan.kokoroFolders ?? []).find((f) => !f.backup && valid(f.path))?.path;
    if (!folder) throw coded('Kokoro-82M is not downloaded yet. Click Set up voice to download it first.', 'NOT_FOUND');
    this.kokoroSampleBusy = true;
    try {
      return await synthesizeKokoroSample(folder, speaker, s.speed);
    } finally {
      this.kokoroSampleBusy = false;
    }
  }

  /** Whether a speech.cpp server the owner runs himself answers at its address (asked only with no program named). */
  private async ownServer(t: VoiceTalkSettings): Promise<boolean> {
    const s = t.speech.speechcpp;
    if (t.speech.engine !== 'speechcpp' || s.program.trim() || parseLoopback(s.url, 'speech.cpp').problem) return false;
    if (this.opts.ownSpeechServer) return this.opts.ownSpeechServer(s.url).catch(() => false);
    return (await new SpeechCppEngine({ url: s.url }).health().catch(() => 'no')) === null;
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private voice() { if (!this.ctx.voice) throw coded('Voice is not running in this service.', 'UNAVAILABLE'); return this.ctx.voice; }

  /** Default download folder: isolated for clean trials (AGENTIC_OS_VOICE_SETUP_DIR or AGENTIC_OS_VOICE_SETUP_ROOTS=none), else <home>\Lattice Aspect\Voice. */
  private defaultFolder(): { folder: string; isolated: boolean } {
    const env = this.opts.env ?? process.env;
    const override = env.AGENTIC_OS_VOICE_SETUP_DIR?.trim();
    if (override && !setupFolderProblem(override)) return { folder: override.replace(/[\\/]+$/, ''), isolated: true };
    const roots = standInRoots(env);
    if (roots && roots.length === 0) return { folder: path.join(this.ctx.config.dataDir, 'voice-downloads'), isolated: true };
    return { folder: path.join(this.opts.home ?? this.ctx.config.paths?.home ?? os.homedir(), ...DEFAULT_FOLDER), isolated: false };
  }

  folder(choice?: VoiceSetupChoice): string {
    return choice?.folder && !setupFolderProblem(choice.folder) ? choice.folder.trim().replace(/[\\/]+$/, '') : this.defaultFolder().folder;
  }

  /** Bounded hardware read: returns a plain error string on failure so setup never hangs in 'reading' (N6). */
  private async hardware(): Promise<{ profile: HardwareProfile | null; error?: string }> {
    const read = async () => {
      if (this.opts.hardware) return this.opts.hardware();
      const { localHardware } = await import('../local/routes.js');
      return localHardware(this.ctx).read();
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const profile = await Promise.race([
        read(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('reading graphics cards timed out')), 12_000); timer.unref?.(); }),
      ]);
      return { profile };
    } catch (error) {
      return { profile: null, error: (error as Error)?.message || 'the hardware profiler did not answer' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The scan, kept two minutes (and made again at once when the settings it starts from change, or when asked). */
  private async scan(t: VoiceTalkSettings, fresh: boolean): Promise<VoiceSetupScan> {
    const key = JSON.stringify([t.speech.speechcpp.program, t.speech.speechcpp.model, t.speech.speechcpp.voiceFile, t.speech.audiocpp, t.speech.kokoro.folder, t.ears.vadFolder, t.ears.asrFolder]);
    if (!fresh && this.scanned && this.scanned.key === key && this.now() - this.scanned.at < SCAN_KEEP_MS) return this.scanned.scan;
    if (this.scanning) return this.scanning;
    const roots = this.opts.scanRoots ?? standInRoots(this.opts.env ?? process.env);
    const run = (this.opts.scan ?? scanVoiceSetup)({ dataDir: this.ctx.config.dataDir, env: this.opts.env ?? process.env, home: this.opts.home ?? this.ctx.config.paths?.home ?? os.homedir(), talk: t, ...(roots ? { roots } : {}) })
      .then((scan) => { this.scanned = { at: this.now(), scan, key }; return scan; })
      .finally(() => { this.scanning = undefined; });
    this.scanning = run;
    return run;
  }

  private async space(folder: string): Promise<{ drive: string; freeBytes: number | null }> {
    if (this.opts.drive) return this.opts.drive(folder);
    const { readDrive } = await import('../local/oneclick.js');
    const d = await readDrive(folder).catch(() => null);
    return { drive: d?.drive ?? (/^[A-Za-z]:/.exec(folder)?.[0]?.toUpperCase() ?? 'the drive'), freeBytes: d?.freeBytes ?? null };
  }

  /** The servers of Local models' list that answer now, with their windows (read on loopback, starting nothing). */
  private async localServers(): Promise<SetupLocalServer[]> {
    const voice = this.voice();
    await voice.localRoutesReady;
    const view = await talkEndpoints(voice.localEndpoints(), this.ctx.modules?.on('local-models') !== false).catch(() => ({ endpoints: [] }));
    return view.endpoints.filter((e) => e.running && e.window).map((e) => ({ id: e.id, label: e.label, ...(e.models[0] ? { model: e.models[0] } : {}), ...(e.window ? { window: e.window.tokens } : {}) }));
  }

  /** What the downloads would be, with the sizes this version shipped with; the press asks GitHub for the current ones. Nothing
   * is asked of any site to show them. */
  private offer(): AudioCppOffer {
    const r = this.downloader.release, p = this.downloader.pkg;
    const sr = this.downloader.speechRelease, sp = this.downloader.speechPkg;
    const k = this.downloader.kokoro;
    const h = this.downloader.hearing;
    return {
      program: { tag: r.tag, files: r.files.map((f) => ({ name: f.name, bytes: f.bytes })) },
      package: { repo: p.repo, revision: p.revision, file: p.file, bytes: p.bytes },
      speechcppProgram: { tag: sr.tag, files: sr.files.map((f) => ({ name: f.name, bytes: f.bytes })) },
      speechcppPackage: { repo: sp.repo, revision: sp.revision, file: sp.file, bytes: sp.bytes },
      kokoro: { file: k.file, bytes: k.bytes },
      hearing: { vad: { file: h.vad.file, bytes: h.vad.bytes }, asr: { file: h.asr.file, bytes: h.asr.bytes } },
    };
  }

  /** Read-only sign-in and account-route state already known to Lattice Aspect (never starts a CLI probe). */
  private brainState(env: NodeJS.ProcessEnv): VoiceSetupInputs['brainState'] {
    if (this.opts.brainState) return this.opts.brainState;
    const det = runtimeDetector(this.ctx);
    const claude = det.lastKnownRuntime('claude');
    const codex = det.lastKnownRuntime('codex');
    const routes = accountRoutes(this.ctx.config, env, claude);
    return {
      codex: { ...(codex?.signedIn ? { signedIn: codex.signedIn } : {}), configured: !!routes.codex.current },
      claude: { ...(claude?.signedIn ? { signedIn: claude.signedIn } : {}), configured: !!routes.claude.current },
    };
  }

  /** The plan for this PC and the owner's choice. Reads state only. */
  async report(raw: { engine?: unknown; card?: unknown; voice?: unknown; brain?: unknown; folder?: unknown; fresh?: boolean } = {}): Promise<VoiceSetupReport> {
    const folderProblem = raw.folder !== undefined && raw.folder !== '' ? setupFolderProblem(raw.folder) : undefined;
    const cardName = typeof raw.card === 'string' && raw.card.trim() && raw.card.trim().length <= 120 && !/[\0\r\n]/.test(raw.card) ? raw.card.trim() : undefined;
    const voicePick = typeof raw.voice === 'string' && raw.voice.trim() && raw.voice.trim().length <= 300 && !/[\0\r\n]/.test(raw.voice) ? raw.voice.trim() : undefined;
    const choice: VoiceSetupChoice = {
      ...(raw.engine === 'speechcpp' || raw.engine === 'audiocpp' || raw.engine === 'kokoro' ? { engine: raw.engine } : {}),
      ...(cardName ? { card: cardName } : {}),
      ...(voicePick ? { voice: voicePick } : {}),
      ...(raw.brain === 'codex' || raw.brain === 'claude' || raw.brain === 'local' ? { brain: raw.brain } : {}),
      ...(typeof raw.folder === 'string' && raw.folder.trim() && !folderProblem ? { folder: raw.folder.trim() } : {}),
    };
    const voice = this.voice(), s = voice.settings.get(), t = s.talk;
    const env = this.opts.env ?? process.env, registry = this.opts.brains ?? serviceBrains;
    const def = this.defaultFolder();
    const folder = choice.folder ? choice.folder.replace(/[\\/]+$/, '') : def.folder;
    const isolatedFolder = !choice.folder && def.isolated;
    const [hwRes, scan, locals, space, codex, claude, own] = await Promise.all([
      this.hardware(), this.scan(t, raw.fresh === true), this.localServers().catch(() => []), this.space(folder),
      registry.locateAsync('codex', env).then((r) => r.missing).catch((e: Error) => [e.message]),
      registry.locateAsync('claude', env).then((r) => r.missing).catch((e: Error) => [e.message]),
      this.ownServer(t),
    ]);
    const hw = hwRes.profile;
    const cards: VoiceCardInfo[] | null = hw ? hw.gpus.filter((g) => g.integrated.value !== true).map((g) => ({
      id: g.id, name: g.name, vendor: g.vendor, totalBytes: g.dedicatedTotalBytes.value,
      freeBytes: g.dedicatedFreeBytes.value, drivesDisplay: g.drivesDisplay?.value ?? null,
    })) : null;
    const localModels = this.ctx.modules?.on('local-models') !== false;
    const talkState = this.ctx.modules?.states().find((m) => m.id === 'voice-talk');
    const talkModuleForcedOff = talkState?.why === 'env' || isTalkModuleForcedOff(env);
    const plan = planVoiceSetup({
      voiceOn: s.enabled, talkModule: this.ctx.modules?.on('voice-talk') === true, ...(talkModuleForcedOff ? { talkModuleForcedOff: true } : {}), path: s.path, talk: t, cards,
      ...(hwRes.error ? { hardwareError: hwRes.error } : {}),
      scan, here: configuredHere(t), ownSpeechServer: own,
      brains: { codex, claude }, brainState: this.brainState(env), localServers: locals, localModels,
      downloads: localModels && this.downloader.available(), offer: this.offer(), folder, space, choice, ...(this.ctx.pause?.holding() ? { paused: this.ctx.pause.holding()! } : {}),
      ...(setupRunActive(this.downloader.view()) ? { downloading: true } : {}),
    });
    return { plan, folder, ...(isolatedFolder ? { isolatedFolder: true } : {}), notes: scan.notes, run: this.downloader.view(), ...(folderProblem ? { folderProblem } : {}) };
  }

  /** Cancel the downloads under way; what was downloaded is kept for the next press. */
  async cancel(): Promise<VoiceSetupReport> {
    await this.downloader.cancel();
    return this.report();
  }

  async shutdown(): Promise<void> { await this.downloader.shutdown(); }

  /**
   * The press. The plan is made again here from what is true now and the owner's choice, and refused unless it offers
   * something with nothing blocking it and the downloads it would do are the ones the card showed (`downloads`); then the
   * downloads start and the voice settings its steps name are written.
   */
  async press(raw: unknown): Promise<VoiceSetupReport> {
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (b.engine !== undefined && b.engine !== 'speechcpp' && b.engine !== 'audiocpp' && b.engine !== 'kokoro') throw coded('Send the speech program as speechcpp, audiocpp or kokoro.', 'BAD_REQUEST');
    if (b.card !== undefined && (typeof b.card !== 'string' || b.card.trim().length > 120 || /[\0\r\n]/.test(b.card))) throw coded('Send the graphics card as its detected name.', 'BAD_REQUEST');
    if (b.voice !== undefined && (typeof b.voice !== 'string' || b.voice.trim().length > 300 || /[\0\r\n]/.test(b.voice))) throw coded('Send the voice as one of the offered choices.', 'BAD_REQUEST');
    if (b.brain !== undefined && b.brain !== 'codex' && b.brain !== 'claude' && b.brain !== 'local') throw coded('Send the brain as codex, claude or local.', 'BAD_REQUEST');
    if (b.folder !== undefined && b.folder !== '') { const bad = setupFolderProblem(b.folder); if (bad) throw coded(bad, 'BAD_REQUEST'); }
    if (b.downloads !== undefined && (!Array.isArray(b.downloads) || b.downloads.some((d) => !(SETUP_DOWNLOAD_IDS as readonly unknown[]).includes(d)))) throw coded('Send the downloads the card showed, as vad, asr, program, package and voice.', 'BAD_REQUEST');
    const report = await this.report({ engine: b.engine, card: b.card, voice: b.voice, brain: b.brain, folder: b.folder, fresh: true });
    const plan = report.plan;
    if (plan.blocked) throw coded(plan.blocked, 'NOT_APPROVED');
    if (plan.state !== 'offer') throw coded(plan.state === 'ready' ? 'Voice is already set up: start a call with the voice button.' : 'There is nothing Set up voice can do on this PC now: each step says what to do.', 'CONFLICT');
    const asked = new Set((b.downloads as string[] | undefined) ?? []);
    const offered = new Set(plan.downloads.map((d) => d.id));
    if ([...asked].some((d) => !offered.has(d as SetupDownloadId)) || [...offered].some((d) => !asked.has(d))) throw coded('What would be downloaded changed since the card was shown. Look at it again.', 'CONFLICT');
    // A1: when a working engine is already set up and the press switches to another engine whose files must download,
    // keep the working engine untouched until every download finishes and passes SHA-256.
    const curTalk = this.voice().settings.get().talk;
    const curHere = configuredHere(curTalk);
    const curOwn = await this.ownServer(curTalk);
    const workingEngine = curTalk.speech.engine === 'speechcpp' && ((curHere.speechcppProgram && curHere.speechcppModel) || (!curTalk.speech.speechcpp.program.trim() && curOwn))
      ? 'speechcpp'
      : curTalk.speech.engine === 'audiocpp' && curHere.audiocppFolder && curHere.audiocppModel
        ? 'audiocpp'
        : curTalk.speech.engine === 'kokoro' && curHere.kokoroFolder
          ? 'kokoro'
          : curTalk.speech.engine === 'openai-compatible' && curTalk.speech.openaiCompatible.url.trim()
            ? 'openai-compatible'
            : null;
    const deferSpeech = !!workingEngine && plan.downloads.length > 0 && !!plan.patch.talk.speech?.engine && plan.patch.talk.speech.engine !== workingEngine;
    // B1: only a custom folder explicitly chosen by an approved press() is added to the sample preview allow-list.
    if (b.folder !== undefined && b.folder !== '') {
      if (this.pressedSampleDirs.size >= 32) this.pressedSampleDirs.clear();
      this.pressedSampleDirs.add(path.join(report.folder, 'voices'));
    }
    const immediatePatch: VoiceSetupPatch = deferSpeech
      ? (() => {
          const { speech: _deferred, ...restTalk } = plan.patch.talk;
          return { ...(plan.patch.enabled ? { enabled: true } : {}), ...(plan.patch.enableTalkModule ? { enableTalkModule: true } : {}), talk: restTalk };
        })()
      : { ...plan.patch, talk: { ...plan.patch.talk } };
    // Calls move to Voice talk only once every file is in place (2026-12-25): a download that failed had left calls on a path
    // that could not run, when GPT-Live worked before the press.
    const holdPath = plan.downloads.length > 0 && immediatePatch.talk.path !== undefined;
    if (holdPath) delete immediatePatch.talk.path;
    // Validate the talk patch before starting any download
    talkPatchSchema.parse(immediatePatch.talk);
    // the downloads first: refused (busy, paused, no downloader) before any setting is written
    let startedDownloads = false;
    if (plan.downloads.length) {
      if (deferSpeech) {
        const keptName = workingEngine === 'speechcpp' ? 'speech.cpp' : workingEngine === 'audiocpp' ? 'audio.cpp' : workingEngine === 'kokoro' ? 'Kokoro-82M' : 'your speech server';
        const nextName = plan.patch.talk.speech!.engine === 'speechcpp' ? 'speech.cpp' : plan.patch.talk.speech!.engine === 'audiocpp' ? 'audio.cpp' : 'Kokoro-82M';
        const deferNotice = `Calls keep using ${keptName} while these files download. Switching to ${nextName} happens only once every file finishes and passes its SHA-256 check; cancelling leaves ${keptName} untouched.`;
        const run = this.downloader.start(plan.downloads, report.folder, { deferNotice, keptEngineName: keptName });
        startedDownloads = true;
        this.deferred = {
          runId: run.id,
          speech: plan.patch.talk.speech!,
          expected: {
            engine: curTalk.speech.engine,
            spProgram: curTalk.speech.speechcpp.program,
            spModel: curTalk.speech.speechcpp.model,
            auFolder: curTalk.speech.audiocpp.folder,
            auModel: curTalk.speech.audiocpp.model,
            koFolder: curTalk.speech.kokoro.folder,
            oaUrl: curTalk.speech.openaiCompatible.url,
          },
        };
      } else {
        this.downloader.start(plan.downloads, report.folder);
        startedDownloads = true;
      }
      if (holdPath) this.pathRun = this.downloader.view()!.id;
    }
    try {
      this.apply(immediatePatch);
    } catch (error) {
      // Never leave downloads running with Voice / Voice talk / brain unset if config.json or settings write failed
      if (startedDownloads) {
        this.deferred = undefined;
        this.pathRun = undefined;
        await this.downloader.cancel().catch(() => undefined);
      }
      throw error;
    }
    return this.report({ engine: b.engine, card: b.card, voice: b.voice, brain: b.brain, folder: b.folder });
  }

  /** Writes the settings the plan's set steps name, through the stores Settings use, with their checks.
   * V8: when `enableTalkModule` is set, persists `"modules": { "voice-talk": true }` in data/config.json and turns
   * the route-only Voice talk module on live with no restart needed. */
  private apply(patch: VoiceSetupPatch): void {
    const voice = this.voice();
    if (patch.enableTalkModule) {
      try {
        writeConfigChange(this.ctx.config.dataDir, 'modules', (raw) => {
          const kept = raw.modules && typeof raw.modules === 'object' && !Array.isArray(raw.modules) ? (raw.modules as Record<string, unknown>) : {};
          raw.modules = { ...kept, 'voice-talk': true };
        });
      } catch (error) {
        throw coded((error as Error).message, (error as { code?: string }).code ?? 'CONFLICT');
      }
      const live = this.ctx.modules?.enableLive('voice-talk') ?? false;
      this.ctx.store?.appendEvent({
        type: 'module.on',
        entityType: 'preference',
        entityId: 'module:voice-talk',
        actor: { kind: 'user', name: ownerLabel() },
        summary: live ? 'Voice talk switched on by Set up voice (active immediately, no restart needed).' : 'Voice talk switched on by Set up voice for the next start.',
        payload: { module: 'voice-talk', on: true, source: 'voice-setup', live },
      });
    }
    const talk = talkPatchSchema.parse(patch.talk);
    if (Object.keys(talk).length) voice.settings.updateTalk(talk);
    if (patch.enabled) voice.settings.update({ enabled: true });
  }
}

/** Whether AGENTIC_OS_MODULES_OFF explicitly holds Voice talk off for every run. */
function isTalkModuleForcedOff(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.AGENTIC_OS_MODULES_OFF ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return raw.includes('all') || raw.includes('voice-talk');
}

/** The QA stand-in's scan folders (AGENTIC_OS_VOICE_SETUP_ROOTS, folders separated by ;, or "none" to skip scanning drives). */
function standInRoots(env: NodeJS.ProcessEnv): SetupScanOptions['roots'] | undefined {
  const raw = env.AGENTIC_OS_VOICE_SETUP_ROOTS;
  if (!raw) return undefined;
  if (raw.trim().toLowerCase() === 'none') return [];
  return raw.split(';').map((p) => p.trim()).filter((p) => path.isAbsolute(p)).map((p) => ({ path: p, depth: 3 }));
}

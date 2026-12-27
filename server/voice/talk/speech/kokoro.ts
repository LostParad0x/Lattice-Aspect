import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { KOKORO_CURATED_VOICES, KOKORO_SPEAKER_IDS, type KokoroSettings } from '../../../../shared/voice.js';
import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, SpeechVoice } from '../types.js';
import { KOKORO_TECH_LEXICON_FILE, KOKORO_TECH_LEXICON_TEXT } from './kokoro-tech-lexicon.js';
import {
  KOKORO_SYNTH_CHUNK_CHARS, normalizeForKokoro, prepareKokoroLexicons, prepareKokoroLexiconsAsync, splitKokoroSynthSegments,
  type KokoroLexiconCacheOptions, type KokoroLexiconFileResult,
} from './kokoro-text.js';

/**
 * Kokoro-82M local CPU speech engine (2026-11-27, the owner: "We'll use Kokoro, it sounds much better").
 *
 * Runs entirely on the PC's processor inside `sherpa-onnx-node` (already shipped for Voice talk's hearing), using zero
 * graphics memory and starting no external speech server process. `espeak-ng-data` (GPL-3.0) is never loaded (`dataDir: ''`)
 * and is removed when Lattice Aspect unpacks the archive. Instead, Kokoro reads its Apache-2.0 English lexicons
 * (`lexicon-us-en.txt`, `lexicon-gb-en.txt`) together with Lattice Aspect's own permissive `lexicon-tech-en.txt`, and
 * `normalizeForKokoro` guarantees every spoken word resolves in the loaded lexicon (zero skipped words).
 */

/** Files that must exist in a Kokoro-82M v1.0 model folder (`espeak-ng-data` is deliberately NOT required or used). */
export const KOKORO_FILES = ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt'] as const;

/** Default sample sentence played when the user clicks "Play sample" on a Kokoro voice (local CPU only). */
export const KOKORO_SAMPLE_TEXT = 'Hi, I am your Lattice Aspect voice. Everything is running locally on your processor.';

type KokoroRequest = { text: string; sid: number; speed: number };
type KokoroPcm = { samples: Float32Array; sampleRate: number };
type KokoroProgress = (p: { samples: Float32Array; progress: number }) => number | void;
type SherpaTts = {
  sampleRate: number;
  numSpeakers: number;
  generate(o: KokoroRequest & { enableExternalBuffer: false }): KokoroPcm;
  generateAsync?(o: KokoroRequest & { enableExternalBuffer: false; onProgress?: KokoroProgress }): Promise<KokoroPcm>;
};

// Electron cannot settle sherpa's external ArrayBuffer, even after delivering progress samples.
// Request a copy at the native boundary for both voice previews and ongoing calls.
export async function generateKokoroAudio(tts: Pick<SherpaTts, 'generate' | 'generateAsync'>, request: KokoroRequest, onProgress?: KokoroProgress): Promise<KokoroPcm> {
  const input = { ...request, enableExternalBuffer: false as const };
  if (!tts.generateAsync) return tts.generate(input);
  return tts.generateAsync(onProgress ? { ...input, onProgress } : input);
}

type SherpaModule = {
  OfflineTts: {
    new(config: Record<string, unknown>): SherpaTts;
    createAsync?(config: Record<string, unknown>): Promise<SherpaTts>;
  };
};

let cachedAddon: SherpaModule | undefined;

function loadSherpa(): SherpaModule {
  if (!cachedAddon) {
    const req = createRequire(import.meta.url);
    const mod = req('sherpa-onnx-node') as { default?: SherpaModule } & SherpaModule;
    cachedAddon = mod.default ?? mod;
  }
  return cachedAddon;
}

const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Resolves a Kokoro speaker id (name like `af_heart` or numeric string) to its speaker index in `voices.bin`. */
export function resolveKokoroSpeakerId(speaker: string): number {
  const key = String(speaker ?? '').trim().toLowerCase();
  if (!key) return KOKORO_SPEAKER_IDS.af_heart;
  if (key in KOKORO_SPEAKER_IDS) return KOKORO_SPEAKER_IDS[key as keyof typeof KOKORO_SPEAKER_IDS];
  if (/^\d+$/.test(key)) {
    const n = Number(key);
    if (n >= 0 && n <= 53) return n;
  }
  return KOKORO_SPEAKER_IDS.af_heart;
}

/** Human-readable name for a Kokoro speaker id. */
export function kokoroSpeakerLabel(speaker: string): string {
  const key = String(speaker ?? '').trim().toLowerCase() || 'af_heart';
  return KOKORO_CURATED_VOICES.find((v) => v.id === key)?.name ?? key;
}

/** Why Kokoro cannot run with these settings, in plain words, or null when ready. */
export function kokoroProblem(settings: KokoroSettings): string | null {
  const folder = settings.folder.trim();
  if (!folder) return 'Choose the folder holding Kokoro-82M, or click Set up voice to download it.';
  if (!path.isAbsolute(folder)) return 'The Kokoro-82M folder must be a full path on this PC.';
  if (!isDir(folder)) return 'The Kokoro-82M folder chosen in Voice settings is not there any more. Choose it again or run Set up voice.';
  const missing = KOKORO_FILES.filter((f) => !isFile(path.join(folder, f)));
  if (missing.length) return `The Kokoro-82M folder is missing ${missing.join(', ')}. Choose the unpacked kokoro-multi-lang-v1_0 folder or run Set up voice.`;
  return null;
}

/**
 * Non-throwing lookup for `lexicon-tech-en.txt` WITHOUT ever writing into `folder` on read (R3).
 * Uses `<folder>/lexicon-tech-en.txt` when present and matching, else writes atomically in Lattice Aspect's temp cache;
 * if the temp cache is unwritable or blocked, degrades gracefully instead of throwing.
 */
export function ensureKokoroTechLexiconFileSafe(folder: string, opts: KokoroLexiconCacheOptions = {}): KokoroLexiconFileResult {
  const inFolder = path.join(folder, KOKORO_TECH_LEXICON_FILE);
  try {
    const st = fs.lstatSync(inFolder);
    if (st.isFile() && !st.isSymbolicLink() && fs.readFileSync(inFolder, 'utf8') === KOKORO_TECH_LEXICON_TEXT) return { path: inFolder };
  } catch { /* fall through to temp cache */ }
  const cacheDir = opts.cacheDir ? path.resolve(opts.cacheDir) : path.join(os.tmpdir(), 'lattice-aspect-kokoro');
  try {
    try {
      const pre = fs.lstatSync(cacheDir);
      if (pre.isSymbolicLink() || !pre.isDirectory()) return { path: null, degradedReason: `tech lexicon cache unavailable (${cacheDir} is not a plain directory)` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { path: null, degradedReason: `tech lexicon cache unavailable (${(error as Error).message})` };
      fs.mkdirSync(cacheDir, { recursive: true });
      const st = fs.lstatSync(cacheDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return { path: null, degradedReason: `tech lexicon cache unavailable (${cacheDir} is not a plain directory)` };
    }
    const target = path.join(cacheDir, KOKORO_TECH_LEXICON_FILE);
    try {
      const st = fs.lstatSync(target);
      if (st.isFile() && !st.isSymbolicLink() && fs.readFileSync(target, 'utf8') === KOKORO_TECH_LEXICON_TEXT) return { path: target };
      if (st.isSymbolicLink()) return { path: null, degradedReason: 'tech lexicon cache file is a symbolic link' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { path: null, degradedReason: (error as Error).message };
    }
    const tmp = path.join(cacheDir, `.${KOKORO_TECH_LEXICON_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, KOKORO_TECH_LEXICON_TEXT, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tmp, target);
      return { path: target };
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      try {
        const st = fs.lstatSync(target);
        if (st.isFile() && !st.isSymbolicLink()) return { path: target };
      } catch { /* missing */ }
      return { path: null, degradedReason: `could not write tech lexicon cache (${(error as Error).message})` };
    }
  } catch (error) {
    return { path: null, degradedReason: `tech lexicon cache unavailable (${(error as Error).message})` };
  }
}

/** Returns a readable path to `lexicon-tech-en.txt` WITHOUT ever writing into `folder` on read. */
export function ensureKokoroTechLexiconFile(folder: string, opts: KokoroLexiconCacheOptions = {}): string {
  const res = ensureKokoroTechLexiconFileSafe(folder, opts);
  if (!res.path) throw new Error(res.degradedReason ?? 'Kokoro temp lexicon directory is unavailable.');
  return res.path;
}

/** Builds the comma-separated lexicon path list for `sherpa-onnx` Kokoro (`tech` + `us` + `gb` + `cmudict` + guarded derived). */
export function kokoroLexiconPaths(folder: string, opts: KokoroLexiconCacheOptions = {}): string {
  const tech = ensureKokoroTechLexiconFileSafe(folder, opts);
  return prepareKokoroLexicons(folder, { ...opts, techFile: tech.path, ...(tech.degradedReason ? { techDegradedReason: tech.degradedReason } : {}) }).files.join(',');
}

/** Converts Float32 mono samples in [-1, 1] to 16-bit signed little-endian PCM. */
export function float32ToPcm16(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    out.writeInt16LE(clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), i * 2);
  }
  return out;
}

/** Wraps 16-bit signed LE mono PCM into a standard RIFF/WAVE Buffer (for in-browser sample preview). */
export function pcm16ToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Cached `OfflineTts` instance by resolved model folder so an active call doesn't reload 337 MB on every sentence.
 * Released when a call ends (immediately when keepWarmMinutes === 0, or after keepWarmMinutes elapses) or after Play sample
 * when no call is active. Note: sherpa-onnx-node exposes no explicit free(), so clearing the map drops the JS reference
 * and V8's N-API external finalizer releases native ONNX memory (~430 MB RSS) on GC. */
const ttsCache = new Map<string, Promise<SherpaTts>>();
let activeCallEngines = 0;
let warmTimer: ReturnType<typeof setTimeout> | null = null;
/** Serializes all `OfflineTts.generate`/`generateAsync` calls so a live call and a Play sample never race on one instance. */
let synthQueue: Promise<unknown> = Promise.resolve();

function withKokoroLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = synthQueue.then(fn, fn);
  synthQueue = next.then(() => undefined, () => undefined);
  return next;
}

function cancelWarmTimer(): void {
  if (warmTimer) {
    clearTimeout(warmTimer);
    warmTimer = null;
  }
}

function scheduleWarmUnload(keepWarmMinutes: number): void {
  cancelWarmTimer();
  if (activeCallEngines > 0) return;
  if (keepWarmMinutes <= 0) {
    void withKokoroLock(async () => { if (activeCallEngines === 0) clearKokoroCache(); });
    return;
  }
  warmTimer = setTimeout(() => {
    warmTimer = null;
    if (activeCallEngines === 0) void withKokoroLock(async () => { if (activeCallEngines === 0) clearKokoroCache(); });
  }, keepWarmMinutes * 60_000);
  warmTimer.unref?.();
}

/** Test inspection helper: current active Kokoro call count and cache size (never used in production logic). */
export function kokoroLifecycleStateForTest(): { activeCalls: number; cached: number; warmTimerActive: boolean } {
  return { activeCalls: activeCallEngines, cached: ttsCache.size, warmTimerActive: warmTimer !== null };
}

function defaultThreads(): number {
  const cpus = os.cpus().length || 4;
  return Math.max(2, Math.min(4, Math.floor(cpus / 2) || 2));
}

async function getKokoroTts(folder: string, numThreads = defaultThreads(), lexiconOverride?: string): Promise<SherpaTts> {
  const lexicon = lexiconOverride ?? kokoroLexiconPaths(folder);
  const key = `${path.resolve(folder).toLowerCase()}#${numThreads}#${lexicon}`;
  let pending = ttsCache.get(key);
  if (!pending) {
    pending = (async () => {
      const sherpa = loadSherpa();
      const config = {
        model: {
          kokoro: {
            model: path.join(folder, 'model.onnx'),
            voices: path.join(folder, 'voices.bin'),
            tokens: path.join(folder, 'tokens.txt'),
            // Zero GPL: never pass espeak-ng-data; rely solely on permissive lexicons + normalizeForKokoro
            dataDir: '',
            lexicon,
          },
          numThreads,
          provider: 'cpu',
          debug: 0,
        },
        maxNumSentences: 1,
      };
      return sherpa.OfflineTts.createAsync ? await sherpa.OfflineTts.createAsync(config) : new sherpa.OfflineTts(config);
    })();
    ttsCache.set(key, pending);
    pending.catch(() => { ttsCache.delete(key); });
  }
  return pending;
}

/** Releases cached Kokoro ONNX references (called on shutdown, warm-timer expiry, or tests). */
export function clearKokoroCache(): void {
  cancelWarmTimer();
  ttsCache.clear();
}

/** Curated voices offered in Settings and Voice setup (Heart first). */
export function listKokoroVoices(): SpeechVoice[] {
  return KOKORO_CURATED_VOICES.map((v) => ({
    id: v.id,
    name: v.name,
    engine: 'kokoro',
    source: 'engine',
    description: v.description,
  }));
}

/** Synthesizes a short local WAV preview for one Kokoro speaker on the CPU (no GPU, no speech server).
 * Serialized against active calls and releases the cached model afterward when no call is active so ~500 MB isn't pinned. */
export async function synthesizeKokoroSample(folder: string, speaker: string, speed = 1): Promise<Buffer> {
  const problem = kokoroProblem({ folder, speaker, speed });
  if (problem) throw new Error(problem);
  return withKokoroLock(async () => {
    try {
      const tech = ensureKokoroTechLexiconFileSafe(folder);
      const prepared = await prepareKokoroLexiconsAsync(folder, { techFile: tech.path, ...(tech.degradedReason ? { techDegradedReason: tech.degradedReason } : {}) });
      const tts = await getKokoroTts(folder, defaultThreads(), prepared.files.join(','));
      const { text } = normalizeForKokoro(KOKORO_SAMPLE_TEXT, prepared.vocab);
      const sid = resolveKokoroSpeakerId(speaker);
      const clampedSpeed = Number.isFinite(speed) ? Math.max(0.5, Math.min(2, speed)) : 1;
      const audio = await generateKokoroAudio(tts, { text, sid, speed: clampedSpeed });
      return pcm16ToWav(float32ToPcm16(audio.samples), audio.sampleRate || tts.sampleRate || 24_000);
    } finally {
      if (activeCallEngines <= 0) clearKokoroCache();
    }
  });
}

export interface KokoroEngineOptions {
  folder: string;
  speaker?: string;
  speed?: number;
  numThreads?: number;
  /** Tests: override temp lexicon cache directory (e.g. unwritable or file-blocked path for R3). */
  cacheDir?: string;
  /** Tests: stand-in synthesizer so unit tests run without loading the 337 MB ONNX model. */
  synthesize?: (text: string, sid: number, speed: number, signal: AbortSignal) => Promise<{ samples: Float32Array; sampleRate: number }>;
  /** Tests: stand-in vocabulary set. */
  vocab?: ReadonlySet<string>;
}

/**
 * Local CPU Kokoro-82M engine implementing `SpeechEngine`.
 * Normalizes every piece through `normalizeForKokoro` with the loaded lexicon so zero words are skipped.
 */
export class KokoroEngine implements SpeechEngine {
  readonly id = 'kokoro' as const;
  readonly cues = 'none' as const;
  readonly deterministic = true as const;
  readonly speechSpeed: number;
  private readonly folder: string;
  private readonly defaultSpeaker: string;
  private readonly speed: number;
  private readonly numThreads?: number;
  private readonly cacheDir?: string;
  private readonly synthesize?: KokoroEngineOptions['synthesize'];
  private readonly vocabOverride?: ReadonlySet<string>;
  private loadedVocab?: Set<string>;
  private loadedLexiconPaths?: string;
  private startupNotices: string[] = [];

  private closed = false;
  private counted = false;
  /** In-memory log of pieces that used letter-by-letter spelling fallback during this call (cleared on close(), never written to disk, V10). */
  private readonly spelledLog: Array<{ text: string; words: string[] }> = [];

  constructor(opts: KokoroEngineOptions) {
    this.folder = opts.folder.trim();
    this.defaultSpeaker = opts.speaker?.trim() || 'af_heart';
    this.speed = Number.isFinite(opts.speed) ? Math.max(0.5, Math.min(2, opts.speed!)) : 1;
    this.speechSpeed = this.speed;
    this.numThreads = opts.numThreads;
    this.cacheDir = opts.cacheDir;
    this.synthesize = opts.synthesize;
    this.vocabOverride = opts.vocab;
  }

  /** Plain startup notices reported once into the call's activity (e.g. unwritable lexicon cache fallback, R3). */
  get notices(): readonly string[] | undefined {
    return this.startupNotices.length ? this.startupNotices : undefined;
  }

  /** In-memory pieces whose output used the spelling fallback during this call (cleared when the call ends). */
  get spelledPieces(): ReadonlyArray<{ text: string; words: string[] }> {
    return this.spelledLog;
  }

  private resolveVocabSync(): ReadonlySet<string> | undefined {
    if (this.vocabOverride) return this.vocabOverride;
    if (this.loadedVocab) return this.loadedVocab;
    if (!this.folder) return undefined;
    const tech = ensureKokoroTechLexiconFileSafe(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}) });
    const prepared = prepareKokoroLexicons(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}), techFile: tech.path, ...(tech.degradedReason ? { techDegradedReason: tech.degradedReason } : {}) });
    this.loadedVocab = prepared.vocab;
    this.loadedLexiconPaths = prepared.files.join(',');
    this.recordDegraded(prepared.degradedReasons);
    return prepared.vocab;
  }

  private recordDegraded(reasons: readonly string[]): void {
    if (!reasons.length || this.startupNotices.length > 0) return;
    this.startupNotices = [`Kokoro-82M is running with its base lexicons only because the temporary lexicon cache could not be written (${reasons[0]}).`];
  }

  /** Expanded text actually spoken by Kokoro (used by SpeechGuard to size its audio duration limit, N1). */
  spokenText(text: string): string {
    return normalizeForKokoro(text, this.resolveVocabSync()).text;
  }

  /** Releases active-call accounting, clears in-memory spelled diagnostics, and unloads cached ONNX references. */
  close(keepWarmMinutes = 0): void {
    this.spelledLog.length = 0;
    this.startupNotices = [];
    if (this.closed) return;
    this.closed = true;
    if (this.counted) {
      this.counted = false;
      activeCallEngines = Math.max(0, activeCallEngines - 1);
    }
    if (activeCallEngines === 0) scheduleWarmUnload(keepWarmMinutes);
  }

  async health(): Promise<string | null> {
    if (this.synthesize) {
      if (!this.vocabOverride && this.folder && isFile(path.join(this.folder, 'lexicon-us-en.txt'))) {
        const tech = ensureKokoroTechLexiconFileSafe(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}) });
        const prepared = await prepareKokoroLexiconsAsync(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}), techFile: tech.path, ...(tech.degradedReason ? { techDegradedReason: tech.degradedReason } : {}) });
        this.loadedVocab = prepared.vocab;
        this.loadedLexiconPaths = prepared.files.join(',');
        this.recordDegraded(prepared.degradedReasons);
      }
      if (!this.closed && !this.counted) { cancelWarmTimer(); this.counted = true; activeCallEngines += 1; }
      return null;
    }
    const problem = kokoroProblem({ folder: this.folder, speaker: this.defaultSpeaker, speed: this.speed });
    if (problem) return problem;
    try {
      cancelWarmTimer();
      const tech = ensureKokoroTechLexiconFileSafe(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}) });
      const prepared = await prepareKokoroLexiconsAsync(this.folder, { ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}), techFile: tech.path, ...(tech.degradedReason ? { techDegradedReason: tech.degradedReason } : {}) });
      this.loadedVocab = prepared.vocab;
      this.loadedLexiconPaths = prepared.files.join(',');
      this.recordDegraded(prepared.degradedReasons);
      await withKokoroLock(() => getKokoroTts(this.folder, this.numThreads, this.loadedLexiconPaths));
      if (this.closed) {
        if (activeCallEngines === 0) scheduleWarmUnload(0);
        return null;
      }
      if (!this.counted) { this.counted = true; activeCallEngines += 1; }
      return null;
    } catch (error) {
      return `Kokoro-82M could not load on the processor: ${(error as Error).message}`;
    }
  }

  async voices(): Promise<SpeechVoice[]> {
    return listKokoroVoices();
  }

  async speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    if (signal.aborted) return { samples: 0, rate: 24_000, aborted: true };
    const vocab = this.resolveVocabSync();
    const norm = normalizeForKokoro(p.text, vocab);
    const text = norm.text;
    const segments = splitKokoroSynthSegments(text, KOKORO_SYNTH_CHUNK_CHARS);
    if (!segments.length) return { samples: 0, rate: 24_000, aborted: false };
    if (norm.spelledWords.length) {
      this.spelledLog.push({ text: p.text.slice(0, 300), words: [...norm.spelledWords] });
      if (this.spelledLog.length > 100) this.spelledLog.splice(0, this.spelledLog.length - 100);
    }
    const spelled = norm.spelledWords.length ? [...norm.spelledWords] : undefined;

    const sid = resolveKokoroSpeakerId(p.voice || this.defaultSpeaker);
    let totalSamples = 0;
    let rate = 24_000;

    // Synthesize short segments one at a time through `withKokoroLock` (for both real OfflineTts and test synthesize hooks).
    // In sherpa-onnx-node, onProgress returning 0 does not cancel C++ synthesis mid-sentence; segmenting in JS lets barge-in
    // abort cleanly between short segments (~0.3–0.5 s max) without holding the lock across long or 5,000+ char pieces.
    for (const seg of segments) {
      if (signal.aborted) return { samples: totalSamples, rate, aborted: true, ...(spelled ? { spelled } : {}) };
      const segResult = await withKokoroLock(async () => {
        if (signal.aborted) return { samples: 0, rate, aborted: true };

        if (this.synthesize) {
          const out = await this.synthesize(seg, sid, this.speed, signal);
          const segRate = out.sampleRate || rate;
          if (signal.aborted) return { samples: 0, rate: segRate, aborted: true };
          if (out.samples.length) chunk(float32ToPcm16(out.samples), segRate);
          return { samples: out.samples.length, rate: segRate, aborted: false };
        }

        const tts = await getKokoroTts(this.folder, this.numThreads, this.loadedLexiconPaths);
        const ttsRate = tts.sampleRate || 24_000;
        if (signal.aborted) return { samples: 0, rate: ttsRate, aborted: true };

        let sentSamples = 0;
        const audio = await generateKokoroAudio(tts, { text: seg, sid, speed: this.speed }, (ev) => {
          if (signal.aborted) return 0;
          if (ev.samples && ev.samples.length) {
            sentSamples += ev.samples.length;
            chunk(float32ToPcm16(ev.samples), ttsRate);
          }
          return 1;
        });
        const finalRate = sentSamples ? ttsRate : audio.sampleRate || ttsRate;
        if (signal.aborted) return { samples: sentSamples, rate: finalRate, aborted: true };
        if (sentSamples === 0 && audio.samples.length) {
          sentSamples = audio.samples.length;
          chunk(float32ToPcm16(audio.samples), finalRate);
        }
        return { samples: sentSamples, rate: finalRate, aborted: false };
      });
      rate = segResult.rate || rate;
      totalSamples += segResult.samples;
      if (segResult.aborted || signal.aborted) return { samples: totalSamples, rate, aborted: true, ...(spelled ? { spelled } : {}) };
    }
    return { samples: totalSamples, rate, aborted: false, ...(spelled ? { spelled } : {}) };
  }
}

import { DEFAULT_SLOTS, DISPLAY_CARD_CAUTION, SOURCE_LABEL, TIGHT_WORDS, WINDOWS_DISPLAY_RESERVE_CAVEAT, cardRoomFor, displayReserveFor, estimateFit, fitCards, gib, type FitArch, type HardwareProfile, type SlidingWindowSpec } from './local-hardware.js';
import type { EngineRoute, FlashAttention } from './local-catalog.js';
import { calibrationVerdictFor, isRecurrentArch, type CalibrationLoadMode } from './local-calibration-runs.js';
import type { ProfileState } from './local-profiles.js';

/**
 * The model manager (upgrade plan 4.3, 2026-11-10; server/local/models.ts, docs/LOCAL-MODELS.md §10): the model files in
 * the folders the user named, what each file's own header says about it, whether it is likely to fit this PC, and one
 * download at a time with a size, free-space and checksum check. Nothing about any one PC is built in: no folder is in
 * the library until the user adds it, and no address is suggested.
 *
 * Pure: the client and the service share the types, the address and file-name checks and the fit estimate.
 */

const GIB = 1024 ** 3;
const tokens = (n: number) => n.toLocaleString('en-US');

// ---------------------------------------------------------------------------------------------------- the header

/** llama.cpp's file types (enum llama_ftype in its llama.h): what general.file_type in a GGUF header names. The number
 * says the most common type of the weights; a few tensors (embeddings, the output) are often kept at another. */
export const GGUF_FILE_TYPES: Readonly<Record<number, string>> = Object.freeze({
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S',
  15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S', 22: 'IQ3_XS', 23: 'IQ3_XXS', 24: 'IQ1_S',
  25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M', 28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16', 36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4',
});

/** What a GGUF file's header says, read without loading the model. Null is "not in the header", never a guess. */
export interface GgufFacts {
  version: number;
  architecture: string | null;
  /** general.name, the model's own name for itself. */
  name: string | null;
  /** general.size_label, such as "8B" or "30B-A3B". */
  sizeLabel: string | null;
  /** Counted from the tensor list (every part's, for a model in several files); null when a part is missing. */
  parameters: number | null;
  quantization: string | null;
  /** Where the quantisation came from: general.file_type in the header, or the file's name when the header has none. */
  quantSource: 'header' | 'file name' | null;
  contextLength: number | null;
  layers: number | null;
  /** KV heads per layer. A header that gives one figure per layer is summed and spread evenly (the KV cache is the same). */
  kvHeads: number | null;
  keyLength: number | null;
  valueLength: number | null;
  tensorCount: number;
  headerBytes: number;
  /** split.count: how many files the model is in. */
  splitCount: number | null;
  /** general.type ("model", "mmproj", "adapter"), when given. */
  kind: string | null;
  /** <arch>.nextn_predict_layers (cockpit plan C7): how many multi-token prediction layers the file holds, llama.cpp's name
   * for an MTP head in a GGUF header. Absent or null: the header does not say. */
  mtpLayers?: number | null;
  /** True when the model is a hybrid/recurrent/SSM architecture with per-slot recurrent state (M5). */
  hybrid?: boolean;
  /** Sliding-window KV breakdown when <arch>.attention.sliding_window is present in the header (2026-11-24). */
  sliding?: SlidingWindowSpec;
  notes: string[];
}

/** read: the facts are there. not-gguf: no GGUF mark. truncated: the file ends inside its header. oversized: the header is
 * larger than the most this reads. unsupported: a GGUF version or layout this reader does not take. unreadable: the
 * file could not be opened or read. */
export type HeaderState = 'read' | 'not-gguf' | 'truncated' | 'oversized' | 'unsupported' | 'unreadable';
export interface HeaderRead { state: HeaderState; facts?: GgufFacts; reason?: string; /** How much of the file was read. */ readBytes: number }

/** The architecture facts the fit needs, from a header, or null when any is missing. */
export function archOf(f?: GgufFacts | null): FitArch | null {
  if (!f || !f.layers || !f.kvHeads || !f.keyLength || !f.valueLength) return null;
  return { layers: f.layers, kvHeads: f.kvHeads, keyLength: f.keyLength, valueLength: f.valueLength, ...(f.sliding ? { sliding: f.sliding } : {}) };
}

// ---------------------------------------------------------------------------------------------------- the library

export interface ModelUse { profileId: string; name: string; state: ProfileState }

export interface LibraryModel {
  /** Stable for a path within one service: a short hash of it. */
  id: string;
  /** The library folder it was found under. */
  folder: string;
  /** The file; for a model in several files, its first part. */
  path: string;
  /** Under its folder. */
  relative: string;
  fileName: string;
  format: 'gguf' | 'safetensors';
  /** projector: a vision projector (mmproj), used beside a model and never on its own. */
  role: 'model' | 'projector' | 'adapter';
  /** Every part together. */
  bytes: number;
  parts: { found: number; expected: number | null };
  modifiedAt: string;
  /** GGUF only; null for a format whose header is not read. */
  header: HeaderRead | null;
  /** The launch profiles that name this file. */
  usedBy: ModelUse[];
  /** What the set's record beside it (.agentic-os-set.json) says of it, when a set fetched or listed it (2026-11-23). */
  record?: FileRecord;
}

/**
 * What a set's record says of one library file, and whether that still holds for the file as it is on disk now (2026-11-23,
 * after a file on the owner's PC sat under a record that said "verified" while 1,361,931 bytes longer than the file that
 * was checked). verified: the set checked the file against sha256 when it fetched it (or hashed it when asked). revision:
 * the commit of `repo` whose file list gave that sha256 (the one really checked, not the last set run's). holds: the file's
 * size is the record's, and its modified time too when the record kept one (records from before 2026-11-23 kept none, so
 * only the size is compared for them); why says what differs when it does not hold. For a model in several files, verified
 * and holds cover every part.
 */
export interface FileRecord { repo: string; revision: string; sha256: string; bytes: number; verified: boolean; holds: boolean; why?: string; /** The record kept the file's time and it is the same now (false for records from before 2026-11-23: only the size is known to be the same). */ dated?: boolean }

/** Whether a library file may be taken, by its name and size, as the file whose SHA-256 is `sha256`: not when its set's
 * record verified it as another file and still holds for it (a file of another revision of the same name and size is not
 * the pinned one). A record that is not verified, or does not hold, says nothing about the bytes. */
export function recordAllows(m: { record?: FileRecord }, sha256: string | undefined): boolean {
  const r = m.record;
  return !(sha256 && r?.verified && r.holds && r.sha256 !== sha256.toLowerCase());
}

/** The record's sentence for a library file's row, or undefined when it has no record. */
export function recordWords(m: Pick<LibraryModel, 'bytes' | 'record'>): string | undefined {
  const r = m.record;
  if (!r) return undefined;
  const at = `${r.repo} at ${r.revision.slice(0, 7)}`;
  if (r.verified && r.holds && r.dated) return `Verified against the SHA-256 in Hugging Face's file list for ${at} when Lattice Aspect saved it.`;
  if (r.verified && r.holds) return `Its set's record says it was verified against the SHA-256 in Hugging Face's file list for ${at} when it was saved. The record is from before 2026-11-23 and keeps no time, so only its size is known to be the same since; a set run with Check the SHA-256 of files already there checks it again.`;
  if (r.verified) return `Its set's record says it was saved and verified as ${tokens(r.bytes)} bytes of ${at}, but ${r.why ?? 'it has changed since'}, so that check does not hold for it. Lattice Aspect treats it as a file it has not checked.`;
  return `Listed in a set from ${at}, not checked.`;
}

/** A download that stopped before the end, kept beside its target as <name>.part with Agentic OS's note. set: the
 * repository, when the part is a file of a set (cockpit plan C3): it resumes with Download set, not by its address. */
export interface PartialDownload { fileName: string; path: string; bytes: number; totalBytes: number | null; url: string; startedAt: string | null; set?: string }

export interface LibraryFolder {
  path: string;
  state: 'ok' | 'missing' | 'unreadable';
  problem?: string;
  modelCount: number;
  modelBytes: number;
  /** Every file seen under it, models or not, as far as the look went. */
  folderBytes: number;
  fileCount: number;
  drive: { freeBytes: number | null; totalBytes: number | null; note?: string };
  /** Why the look stopped early (too deep, too many entries, out of time): the figures then cover only what was seen. */
  partial?: string;
  partials: PartialDownload[];
}

export interface LibraryReport { at: string; tookMs: number; folders: LibraryFolder[]; models: LibraryModel[]; download: DownloadView | null; notes: string[]; /** The current or last set (cockpit plan C3). */ set?: SetView | null;
  /** The cached --help read of the build the walk would use (GET /api/local/models adds it; never a new process): the list's
   * fits plan flash attention from it, as the walk does (P2, 2026-11-24). Absent when no build has been read. */
  engineCapabilities?: { flashAttention: boolean } }

// ---------------------------------------------------------------------------------------------------- the download

/** connecting: asking the server, or reading the part already kept for its checksum. downloading: the bytes arrive.
 * verifying: all arrived; the checksum is compared. done: the file is in place. failed, cancelled and stopped (by the
 * pause) keep the part already downloaded, except a failed checksum, which keeps nothing. */
export type DownloadState = 'connecting' | 'downloading' | 'verifying' | 'done' | 'failed' | 'cancelled' | 'stopped';

export interface DownloadView {
  id: string;
  state: DownloadState;
  /** The address without its query, for reading. */
  source: string;
  folder: string;
  fileName: string;
  target: string;
  receivedBytes: number;
  totalBytes: number | null;
  /** Where this run began: the size of the part kept from an earlier run. */
  resumedFrom: number;
  /** While it downloads: the bytes of the file written to its part so far (receivedBytes counts them as they arrive, before
   * the file stream has written them). A download's speed is taken from these (2026-11-23). */
  writtenBytes?: number;
  bytesPerSecond: number | null;
  startedAt: string;
  endedAt?: string;
  /** expected: the SHA-256 it must have, given by you, offered by the server, or from a list (a set's file: Hugging Face's
   * file list or the catalog, named in sourceDetail). actual: what arrived. verified: true when they match, false when
   * they did not (and nothing was kept), null when there was nothing to compare with. */
  checksum: { expected: string | null; source: 'you' | 'server' | 'list' | null; sourceDetail?: string; actual?: string; verified: boolean | null };
  detail?: string;
  /** The repository, when this file is one of a set (cockpit plan C3). */
  set?: string;
}

export interface DownloadInput { url: string; folder: string; fileName?: string; sha256?: string }

export const downloadActive = (d?: DownloadView | null): boolean => !!d && (d.state === 'connecting' || d.state === 'downloading' || d.state === 'verifying');

// ---------------------------------------------------------------------------------------------------- a set (cockpit plan C3)

/** One file of a set: its path inside the repository (forward slashes), its size and the SHA-256 it must have. */
export interface SetFileInput { path: string; bytes: number; sha256: string }
/** A set to fetch from Hugging Face: the repository at its pinned 40-hex commit, the files, the library folder. */
export interface SetInput { repo: string; revision: string; files: SetFileInput[]; folder: string; /** Hash files already there before counting them (off by default). */ checkExisting?: boolean }

/** waiting: its turn has not come. checking: a file already there is being hashed (only when asked). downloading: through
 * the one-at-a-time download. done: saved and verified, or already there and its SHA-256 checked. present: already there
 * with the right size, not checked. failed / stopped: the set ended on it. */
export type SetFileState = 'waiting' | 'checking' | 'downloading' | 'done' | 'present' | 'failed' | 'stopped';
export interface SetFileView extends SetFileInput { state: SetFileState; detail?: string }

/** running: one of its files is being fetched or checked. done: every file is there. failed, cancelled and stopped (by the
 * pause or at quit) keep every finished file and the part of the one it was on, except a failed checksum's. */
export type SetState = 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
export interface SetView {
  id: string;
  state: SetState;
  repo: string;
  revision: string;
  /** Where its hashes came from, in words: "Hugging Face's file list" or "the catalog". */
  from: string;
  /** The library folder, and the set's own sub-folder inside it (<owner>--<name>). */
  folder: string;
  dir: string;
  files: SetFileView[];
  /** The file it is on (an index into files), or null before the first and after the end. */
  current: number | null;
  totalBytes: number;
  /** Bytes of the files done or already there, and of the current file so far. */
  doneBytes: number;
  startedAt: string;
  endedAt?: string;
  detail?: string;
}

export const setActive = (s?: SetView | null): boolean => !!s && s.state === 'running';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._()+ -]*$/;

/** Why a path inside a repository cannot be a set's file, or undefined: relative, forward slashes, every folder a plain name
 * (no "..", no drive, no trailing dot or space, no name Windows reserves), at most 400 characters, and a .gguf file name
 * that fileNameProblem takes. */
export function setPathProblem(p: unknown): string | undefined {
  if (typeof p !== 'string' || !p || p.length > 400) return 'A file of a set needs a path of at most 400 characters.';
  if (p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return `${p.slice(0, 120)} is not a relative path with forward slashes.`;
  const parts = p.split('/');
  const name = parts.pop()!;
  for (const s of parts) if (!SEGMENT.test(s) || s.length > 200 || s.includes('..') || / $|\.$/.test(s) || RESERVED.test(s)) return `${p.slice(0, 120)} has a folder name Lattice Aspect does not make (letters, digits, spaces and . _ - + ( ), with no "..").`;
  const bad = fileNameProblem(name);
  return bad ? `${p.slice(0, 120)}: ${bad}` : undefined;
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** Why an address is refused, or undefined. HTTPS only; plain HTTP to this PC's own loopback only where allowed (tests). */
export function urlProblem(raw: unknown, allowLoopbackHttp = false): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2000 || /[\0\r\n\s]/.test(raw.trim())) return 'Give the address of the file, at most 2,000 characters, with no spaces.';
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return 'That is not a web address.'; }
  if (u.username || u.password) return 'The address holds a user name or password. Lattice Aspect never sends a sign-in with a download.';
  if (u.protocol === 'https:') return undefined;
  if (u.protocol === 'http:' && allowLoopbackHttp && LOOPBACK.has(u.hostname)) return undefined;
  return 'Only https:// addresses are downloaded, so what arrives cannot be changed on the way.';
}

/** The last part of an address's path, decoded: the file name a download takes when none is given. */
export function fileNameFromUrl(raw: string): string | undefined {
  try {
    const last = new URL(raw.trim()).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : undefined;
  } catch { return undefined; }
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/** Why a file name is refused, or undefined: a plain .gguf name with no folder in it. */
export function fileNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name.length) return 'The file needs a name.';
  if (!/\.gguf$/i.test(name)) return 'Only .gguf files are downloaded here (the format the library reads).';
  if (name.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._()+ -]*$/.test(name) || name.includes('..') || / $|\.$/.test(name) || RESERVED.test(name)) return 'The name may hold letters, digits, spaces and . _ - + ( ), at most 200 characters, with no folder in it.';
  return undefined;
}

/** A SHA-256 as 64 hex digits, lower-cased, or undefined when it is not one. */
export function normaliseSha256(v: unknown): string | undefined {
  return typeof v === 'string' && /^[a-fA-F0-9]{64}$/.test(v.trim()) ? v.trim().toLowerCase() : undefined;
}

/** The address without its query and fragment, for showing. */
export function sourceText(raw: string): string {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}`; } catch { return raw.slice(0, 200); }
}

// ---------------------------------------------------------------------------------------------------- does it fit

/** The window the estimate uses unless one is chosen: 8,192 tokens, or the model's own most when it is smaller. */
export const DEFAULT_FIT_WINDOW = 8192;
/** System RAM left for Windows and other programs when part of a model would sit there: a round figure, not a measurement. */
export const SYSTEM_RESERVE_BYTES = 2 * GIB;

/** one-card: fits in one card's memory. across-cards: only split across cards. part-on-processor: only with some layers
 * kept in system RAM and run by the processor. processor-only: no card counts, so it would run on the processor alone.
 * no: does not fit even so. unknown: not enough is known to say. */
export type ModelFitVerdict = 'one-card' | 'across-cards' | 'part-on-processor' | 'processor-only' | 'no' | 'unknown';

export interface ModelFit {
  /** Always: this is an estimate, never a measurement or a promise. */
  estimate: true;
  verdict: ModelFitVerdict;
  headline: string;
  /** The arithmetic, in words. */
  lines: string[];
  /** What the estimate rests on: the file, its header, the window, the hardware reading and the margins. */
  basedOn: string[];
  /** What no estimate can know before the model is loaded (speed first). */
  cannotKnow: string[];
  contextTokens: number;
  /** The weights fit, but the context's memory could not be counted (no layer facts in a header). */
  contextUnknown: boolean;
  needBytes: number | null;
  /** "Tight, may spill" (TIGHT_LABEL, local-hardware.ts): fits by the estimate on the reserve case with under 0.5 GiB to spare. */
  tight?: true;
}

export interface FitModel {
  /** Every part of the model on disk. */
  bytes: number | null;
  /** 64-hex SHA-256 of a single-file model, when verified/known, for strict same-card calibration matching (M4). */
  sha256?: string | null;
  parameters?: number | null;
  quantization?: string | null;
  architecture?: string | null;
  hybrid?: boolean | null;
  arch?: FitArch | null;
  /** The model's own most (its header's context_length). */
  contextLength?: number | null;
}

/**
 * Does a model fit this PC? Built on the hardware profile's estimate (shared/local-hardware.ts, estimateFit): weights ≈
 * the size on disk, the KV cache from the header's layer facts and the window, llama.cpp's own margin per card. Adds
 * what that leaves out: whether it would still run with part of it, or all of it, in system RAM on the processor, keeping
 * SYSTEM_RESERVE_BYTES for everything else. Always an estimate, with what it rests on; it never promises a speed.
 */
export function modelFit(
  model: FitModel,
  profile: (Pick<HardwareProfile, 'at' | 'gpus' | 'memory'> & { platform?: string }) | null | undefined,
  opts: { contextTokens?: number; kvCacheType?: string; flashAttention?: FlashAttention; slots?: number; ubatch?: number; backend?: EngineRoute; loadMode?: CalibrationLoadMode; build?: string } = {},
): ModelFit {
  const most = model.contextLength && model.contextLength > 0 ? model.contextLength : null;
  let contextTokens = Math.max(0, Math.floor(opts.contextTokens ?? Math.min(DEFAULT_FIT_WINDOW, most ?? DEFAULT_FIT_WINDOW)));
  const clamped = !!most && contextTokens > most;
  if (clamped) contextTokens = most!;
  const kvType = (opts.kvCacheType ?? 'f16').toLowerCase();
  const slots = Math.max(1, Math.floor(opts.slots ?? DEFAULT_SLOTS));
  const basedOn: string[] = [];
  if (model.bytes && model.bytes > 0) basedOn.push(`The model's size on disk, ${gib(model.bytes)}, standing in for its weights.`);
  else if (model.parameters && model.quantization) basedOn.push(`Its parameter count and quantisation (${model.quantization}): no file size.`);
  basedOn.push(model.arch ? `Its GGUF header: ${model.arch.layers} layers, ${model.arch.kvHeads} KV heads, head size ${model.arch.keyLength} + ${model.arch.valueLength}.` : 'No layer facts from a GGUF header, so the context\'s memory is not counted.');
  basedOn.push(`A window of ${tokens(contextTokens)} tokens with a ${kvType} KV cache${kvType === 'f16' ? " (llama.cpp's default)" : ''}${clamped ? `, the model's own most` : ''}.`);
  const result = (verdict: ModelFitVerdict, headline: string, rest: Partial<ModelFit>): ModelFit =>
    ({ estimate: true, verdict, headline, lines: [], basedOn, cannotKnow: [], contextTokens, contextUnknown: false, needBytes: null, ...rest });

  if (!profile) return result('unknown', 'The hardware has not been read yet, so there is nothing to fit it against.', {});

  const cards = fitCards(profile);
  const a = estimateFit({ fileBytes: model.bytes, parameters: model.parameters ?? null, quantization: model.quantization ?? null, contextTokens, arch: model.arch ?? null, kvCacheType: kvType, slots, systemFreeBytes: null }, cards);
  const lines = [...a.lines];
  if (clamped) lines.unshift(`The window chosen is more than the ${tokens(most!)} tokens the model was made for, so its own most is used.`);
  const counted = cards.filter(c => c.integrated !== true && (c.freeBytes ?? c.totalBytes ?? 0) > 0);
  const at = new Date(profile.at);
  const when = Number.isNaN(at.getTime()) ? 'its last reading' : at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  basedOn.push(counted.length
    ? `The hardware reading of ${when}: ${counted.map(c => { const g = profile.gpus.find(x => x.id === c.id); const f = c.freeBytes !== null ? g?.dedicatedFreeBytes : g?.dedicatedTotalBytes; return `${c.name}, ${c.freeBytes !== null ? 'free' : 'total (free not known)'} video memory from ${f ? SOURCE_LABEL[f.source] : 'its reading'}`; }).join('; ')}.`
    : `The hardware reading of ${when}: no graphics card with a known amount of memory counts.`);
  if (counted.length) basedOn.push(`llama.cpp's default margin of ${gib(a.marginBytes)} per card for its own buffers (not a measurement).`);
  if (counted.some(c => c.drivesDisplay === true)) basedOn.push(DISPLAY_CARD_CAUTION);
  if (counted.some(c => displayReserveFor(c) > 0)) basedOn.push(WINDOWS_DISPLAY_RESERVE_CAVEAT);
  if (!model.sha256) basedOn.push('Estimate only: no verified file hash was supplied, so same-card measured calibration runs were not matched.');
  const rest = { lines, cannotKnow: a.cannotKnow, needBytes: a.needBytes };
  const sysFree = profile.memory.freeBytes.value;
  const sysBasis = () => basedOn.push(`System RAM free at that reading: ${sysFree === null ? 'unknown' : gib(sysFree)}${sysFree === null ? '' : ` (${SOURCE_LABEL[profile.memory.freeBytes.source]})`}, keeping ${gib(SYSTEM_RESERVE_BYTES)} for Windows and other programs (a round figure, not a measurement).`);

  // M4: Same-card calibration holds and conditioned spills agree with windowLadder / windowChoices / openView.
  let calSpillHeadline: string | undefined;
  let spilledAllFitCards = false;
  if (model.sha256 && model.bytes && model.bytes > 0 && counted.length) {
    const hasRecurrent = isRecurrentArch(model.architecture, model.hybrid);
    const verdicts = counted.map((c) => {
      const g = profile.gpus.find((x) => x.id === c.id);
      return {
        card: c,
        verdict: calibrationVerdictFor({
          query: {
            bytes: model.bytes,
            sha256: model.sha256,
            vendor: c.vendor,
            deviceId: g?.deviceId ?? null,
            backend: opts.backend ?? 'vulkan',
            kvCacheType: kvType,
            ...(opts.flashAttention !== undefined ? { flashAttention: opts.flashAttention } : {}),
            ubatch: opts.ubatch ?? 512,
            slots,
            hasSliding: !!model.arch?.sliding,
            hasRecurrent,
            ...(opts.loadMode !== undefined ? { loadMode: opts.loadMode } : {}),
            ...(opts.build !== undefined ? { build: opts.build } : {}),
          },
          window: contextTokens,
          currentFreeBytes: c.freeBytes,
          cardName: c.name,
        }),
      };
    });
    const holdHit = verdicts.find((v) => v.verdict.kind === 'hold');
    if (holdHit && holdHit.verdict.kind === 'hold') {
      // R3 (2026-11-24): a measured hold answers the window; drop any "Tight, may spill" line from the estimate.
      for (let idx = lines.length - 1; idx >= 0; idx--) if (lines[idx] === TIGHT_WORDS) lines.splice(idx, 1);
      lines.push(holdHit.verdict.line);
      return result('one-card', holdHit.verdict.headline, { ...rest, needBytes: holdHit.verdict.vramBytes });
    }
    const spillHits = verdicts.filter((v) => v.verdict.kind === 'spill');
    if (spillHits.length) {
      for (const sh of spillHits) if (sh.verdict.kind === 'spill') lines.push(sh.verdict.line);
      const nonSpilled = counted.filter((c) => !spillHits.some((sh) => sh.card.id === c.id));
      const altFits = nonSpilled.length > 0 && estimateFit({ fileBytes: model.bytes, parameters: model.parameters ?? null, quantization: model.quantization ?? null, contextTokens, arch: model.arch ?? null, kvCacheType: kvType, slots, systemFreeBytes: null }, nonSpilled).verdict === 'fits';
      if (!altFits && spillHits[0]!.verdict.kind === 'spill') {
        spilledAllFitCards = true;
        calSpillHeadline = spillHits[0]!.verdict.headline;
      }
    }
  }

  if (!spilledAllFitCards && a.verdict === 'fits') return result('one-card', a.headline, { ...rest, ...(a.tight ? { tight: true as const } : {}) });
  if (!spilledAllFitCards && a.verdict === 'split') return result('across-cards', a.headline, rest);
  if (!spilledAllFitCards && a.verdict === 'weights-fit') return result(a.placement?.kind === 'split' ? 'across-cards' : 'one-card', a.headline, { ...rest, contextUnknown: true });
  const need = rest.needBytes;
  if (need === null) return result('unknown', calSpillHeadline ?? a.headline, rest);
  const ctxNote = a.kvBytes === null ? ' before the context' : '';
  if (a.verdict === 'unknown') {
    // no card counts: the processor alone, from system RAM
    sysBasis();
    if (sysFree === null) return result('unknown', `${a.headline} System RAM's free amount is not known either.`, rest);
    const room = sysFree - SYSTEM_RESERVE_BYTES;
    lines.push(`No graphics card counts, so all of it would sit in system RAM: about ${gib(need)}${ctxNote} needed, ${gib(Math.max(0, room))} usable of the ${gib(sysFree)} free.`);
    if (need <= room) return result('processor-only', `No graphics card counts here: it would run on the processor alone, from system RAM (about ${gib(need)}${ctxNote} of ${gib(Math.max(0, room))} usable), much more slowly than on a card.`, rest);
    return result('no', `Unlikely to fit: no graphics card counts here, and system RAM has about ${gib(Math.max(0, room))} usable for the ${gib(need)}${ctxNote} it needs.`, rest);
  }
  // 'no' (or spilled on every counted card): does not fit in video memory; would it with some layers in system RAM?
  sysBasis();
  const cardRoom = counted.reduce((s, c) => s + cardRoomFor(c, a.marginBytes), 0);
  if (sysFree !== null) {
    const room = sysFree - SYSTEM_RESERVE_BYTES, over = Math.max(0, need - cardRoom);
    lines.push(`Beyond the cards' ${gib(cardRoom)} room, about ${gib(over)} would have to sit in system RAM, which has ${gib(Math.max(0, room))} usable.`);
    if (over <= room) return result('part-on-processor', calSpillHeadline ?? `Fits only with part of it on the processor: about ${gib(over)} of its ${gib(need)}${ctxNote} would be kept in system RAM, which llama.cpp can do, much more slowly.`, rest);
  }
  return result('no', `${calSpillHeadline ?? a.headline}${sysFree === null ? ' System RAM\'s free amount is not known, so running part of it on the processor cannot be judged.' : ' Even with part of it in system RAM it would not fit.'}`, rest);
}

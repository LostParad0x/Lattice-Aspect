import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { CatalogView } from '../../shared/local-catalog.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import { writeDurable } from '../orchestration/store.js';
import { cloudLedgerResult, nebulaLedgerResult, shippedIntelligenceResult } from './intelligence-shipped.js';
import {
  compareModelsForHardware,
  evaluateCompatibility,
  mergeIntelligence,
  queryCompatibilityTable,
  rankModelsForAgent,
  recordsFromCatalog,
  validateIntelligenceFile,
  type AgentModelQuery,
  type BenchmarkRecord,
  type CompatibilityEvaluation,
  type CompatibilityFilter,
  type CompatibilityRequest,
  type CompatibilityRow,
  type IntelBackend,
  type IntelGpuVendor,
  type IntelModel,
  type IntelOsFamily,
} from '../../shared/local-intelligence.js';
import type { LocalStartRecord, StartMatch } from '../../shared/local-assessment-view.js';

/**
 * Read-only Model Intelligence & Benchmark store (Phase 3 foundation, 2026-11-23;
 * docs/research/model-intelligence-architecture.md).
 *
 * Mirrors LocalCatalog's safety model:
 *  - Reads *.intel.json files directly inside <dataDir>/local-intelligence/ (plus optional seed files), never recursive,
 *    never following symbolic links or junctions, capped at INTEL_MAX_FILES files of at most INTEL_MAX_BYTES each.
 *  - Projects Lattice Aspect's existing LocalCatalog entries via recordsFromCatalog() with zero duplication.
 *  - Cached 15 seconds; never throws on malformed or unreadable files (reports plain problems instead).
 *  - Makes zero network requests and starts zero processes.
 */

export const INTELLIGENCE_DIR = 'local-intelligence';
export const INTEL_MAX_FILES = 50;
export const INTEL_MAX_BYTES = 2 * 1024 * 1024;
/** App-owned folder for recorded llama.cpp server starts (review H1 & M1, 2026-11-25): completely separate from the user
 * drop folder `local-intelligence/`, stamped with this installation's own random id (`install.id`) so a copied file from
 * another PC is read as "Started on another PC". Never merged into benchmarks, never raises a verdict or fit judgement. */
export const LOCAL_STARTS_DIR = 'local-starts';
export const LOCAL_STARTS_FILE = 'starts.json';
const INSTALL_ID_FILE = 'install.id';
const LOCAL_STARTS_MAX = 200;
const INSTALL_ID_RE = /^[a-f0-9]{32}$/;
const CACHE_MS = 15_000;
const LEADING_BOM = new RegExp(`^${String.fromCharCode(0xfeff)}`);

export interface LocalStartInput {
  modelId: string;
  repo?: string;
  revision?: string;
  fileName?: string;
  fileBytes?: number;
  sha256?: string;
  quantization?: string;
  gpuName: string;
  gpuVendor: IntelGpuVendor;
  gpuDeviceId?: string;
  vramGiB: number;
  osFamily: IntelOsFamily;
  backend: IntelBackend;
  build: string;
  requestedContextTokens: number;
  servedContextTokens: number;
  kvCacheType?: string;
  flashAttention?: 'on' | 'off' | 'auto';
  slots?: number;
  vision?: boolean;
  loadSeconds?: number;
  profileId?: string;
  recordedAt?: string;
}

export interface LocalIntelligenceOptions {
  dataDir: string;
  /** Optional catalog provider: projected into IntelModel and BenchmarkRecord entries automatically. */
  catalog?: () => CatalogView;
  /** Include the shipped multi-hardware evidence ledger bundled in server/local/intelligence-shipped.ts (M7). */
  includeShipped?: boolean;
  /** Optional static seed *.intel.json file paths (read safely under the same size and symlink checks). */
  seedFiles?: string[];
  now?: () => number;
}

export interface IntelligenceFileInfo {
  name: string;
  models: number;
  benchmarks: number;
}

export interface IntelligenceSnapshot {
  models: IntelModel[];
  benchmarks: BenchmarkRecord[];
  problems: string[];
  files: IntelligenceFileInfo[];
  folder: string;
}

function readCapped(file: string): { text: string } | { tooBig: true } {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(INTEL_MAX_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return n > INTEL_MAX_BYTES ? { tooBig: true } : { text: buf.subarray(0, n).toString('utf8').replace(LEADING_BOM, '') };
  } finally {
    fs.closeSync(fd);
  }
}

function loadJsonFile(file: string, displayName: string): { models: IntelModel[]; benchmarks: BenchmarkRecord[]; problems: string[]; info: IntelligenceFileInfo } {
  const info: IntelligenceFileInfo = { name: displayName, models: 0, benchmarks: 0 };
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return { models: [], benchmarks: [], problems: [`${displayName}: it is a link; Lattice Aspect does not follow links, so it is not read.`], info };
    if (st.isDirectory()) return { models: [], benchmarks: [], problems: [`${displayName}: it is a folder, not a plain file.`], info };
    if (!st.isFile()) return { models: [], benchmarks: [], problems: [`${displayName}: it is not a plain file.`], info };
    if (st.size > INTEL_MAX_BYTES) return { models: [], benchmarks: [], problems: [`${displayName}: it is larger than 2 MiB, so it is not read.`], info };
    const read = readCapped(file);
    if ('tooBig' in read) return { models: [], benchmarks: [], problems: [`${displayName}: it is larger than 2 MiB, so it is not read.`], info };
    let raw: unknown;
    try { raw = JSON.parse(read.text); } catch { return { models: [], benchmarks: [], problems: [`${displayName}: it is not valid JSON.`], info }; }
    const validated = validateIntelligenceFile(raw);
    info.models = validated.file.models.length;
    info.benchmarks = validated.file.benchmarks.length;
    return { models: validated.file.models, benchmarks: validated.file.benchmarks, problems: validated.problems.map((p) => `${displayName}: ${p}`), info };
  } catch (error) {
    return { models: [], benchmarks: [], problems: [`${displayName}: could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`], info };
  }
}

export class LocalIntelligenceStore {
  private cached?: {
    at: number;
    statSignature: string;
    snapshot: IntelligenceSnapshot;
    byModelId: Map<string, IntelModel>;
    benchmarksByRepo: Map<string, BenchmarkRecord[]>;
    starts: StartMatch[];
  };
  private cachedInstallId?: string;

  constructor(private readonly opts: LocalIntelligenceOptions) {}

  private now() { return this.opts.now?.() ?? Date.now(); }
  folder(): string { return path.join(this.opts.dataDir, INTELLIGENCE_DIR); }
  startsFolder(): string { return path.join(this.opts.dataDir, LOCAL_STARTS_DIR); }
  startsFile(): string { return path.join(this.startsFolder(), LOCAL_STARTS_FILE); }
  installIdFile(): string { return path.join(this.startsFolder(), INSTALL_ID_FILE); }
  invalidate(): void { this.cached = undefined; }

  /** Stable random 32-hex installation id kept under `<dataDir>/local-starts/install.id`. Created lazily on first write
   * (reads without writing if missing, returning null so copied files can never match an uninitialized installation). */
  private readInstallId(): string | null {
    if (this.cachedInstallId) return this.cachedInstallId;
    const f = this.installIdFile();
    try {
      const st = fs.lstatSync(f);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 128) return null;
      const v = fs.readFileSync(f, 'utf8').trim();
      if (INSTALL_ID_RE.test(v)) { this.cachedInstallId = v; return v; }
    } catch { /* not created yet */ }
    return null;
  }

  private ensureInstallId(): string {
    const existing = this.readInstallId();
    if (existing) return existing;
    const id = randomBytes(16).toString('hex');
    writeDurable(this.installIdFile(), `${id}\n`);
    this.cachedInstallId = id;
    return id;
  }

  /** Cheap stat-only signature over seed files, app-owned local-starts/starts.json and user *.intel.json files. */
  private computeStatSignature(): string {
    const tokens: string[] = [];
    for (const seed of this.opts.seedFiles ?? []) {
      try {
        const st = fs.lstatSync(seed);
        tokens.push(`s:${seed}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        tokens.push(`s:${seed}:missing`);
      }
    }
    for (const [tag, file] of [['st', this.startsFile()], ['id', this.installIdFile()]] as const) {
      try {
        const st = fs.lstatSync(file);
        tokens.push(`${tag}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        tokens.push(`${tag}:missing`);
      }
    }
    const dir = this.folder();
    try {
      const top = fs.lstatSync(dir);
      if (top.isDirectory() && !top.isSymbolicLink()) {
        const names = fs.readdirSync(dir).filter((n) => /\.intel\.json$/i.test(n)).sort((a, b) => a.localeCompare(b, 'en')).slice(0, INTEL_MAX_FILES);
        for (const n of names) {
          try {
            const st = fs.lstatSync(path.join(dir, n));
            tokens.push(`u:${n}:${st.size}:${Math.trunc(st.mtimeMs)}`);
          } catch {
            tokens.push(`u:${n}:missing`);
          }
        }
      } else {
        tokens.push('dir:notdir');
      }
    } catch {
      tokens.push('dir:missing');
    }
    return tokens.join('|');
  }

  /** Read Lattice Aspect's own `<dataDir>/local-starts/starts.json` (never follows symlinks, capped at 2 MiB and 200 entries).
   * An entry matches this PC ONLY when its `installId` equals this installation's `install.id`; copied entries from another PC
   * carry `onThisPc: false` and render as "Started on another PC". */
  private readLocalStarts(): { entries: StartMatch[]; problems: string[] } {
    const dir = this.startsFolder();
    try {
      const dst = fs.lstatSync(dir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return { entries: [], problems: [] };
    } catch { return { entries: [], problems: [] }; }
    const file = this.startsFile();
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch { return { entries: [], problems: [] }; }
    if (st.isSymbolicLink() || !st.isFile() || st.size > INTEL_MAX_BYTES) {
      return { entries: [], problems: [`${LOCAL_STARTS_FILE}: skipped (not a plain file under 2 MiB).`] };
    }
    try {
      const read = readCapped(file);
      if ('tooBig' in read) return { entries: [], problems: [`${LOCAL_STARTS_FILE}: larger than 2 MiB.`] };
      const parsed = JSON.parse(read.text) as { version?: unknown; starts?: unknown };
      if (parsed?.version !== 1 || !Array.isArray(parsed.starts)) return { entries: [], problems: [`${LOCAL_STARTS_FILE}: unexpected format.`] };
      const mine = this.readInstallId();
      const entries: StartMatch[] = [];
      for (const raw of (parsed.starts as unknown[]).slice(0, LOCAL_STARTS_MAX)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const r = raw as Record<string, unknown>;
        if (typeof r.id !== 'string' || !r.id || r.id.length > 80) continue;
        if (typeof r.installId !== 'string' || !INSTALL_ID_RE.test(r.installId)) continue;
        if (typeof r.gpuName !== 'string' || !r.gpuName || r.gpuName.length > 160) continue;
        if (typeof r.servedContextTokens !== 'number' || !Number.isSafeInteger(r.servedContextTokens) || r.servedContextTokens < 1) continue;
        if (typeof r.recordedAt !== 'string' || !r.recordedAt || r.recordedAt.length > 64) continue;
        const rec: LocalStartRecord = {
          id: r.id,
          installId: r.installId,
          modelId: typeof r.modelId === 'string' && r.modelId.length <= 120 ? r.modelId : 'local-model',
          ...(typeof r.repo === 'string' && r.repo.length <= 200 ? { repo: r.repo } : {}),
          ...(typeof r.revision === 'string' && /^[a-f0-9]{40}$/i.test(r.revision) ? { revision: r.revision.toLowerCase() } : {}),
          ...(typeof r.fileName === 'string' && r.fileName.length <= 240 ? { fileName: path.basename(r.fileName) } : {}),
          ...(typeof r.fileBytes === 'number' && Number.isFinite(r.fileBytes) && r.fileBytes > 0 ? { fileBytes: Math.floor(r.fileBytes) } : {}),
          ...(typeof r.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(r.sha256) ? { sha256: r.sha256.toLowerCase() } : {}),
          ...(typeof r.quantization === 'string' && r.quantization.length <= 40 ? { quantization: r.quantization } : {}),
          gpuName: r.gpuName,
          gpuVendor: typeof r.gpuVendor === 'string' ? (r.gpuVendor as IntelGpuVendor) : 'other',
          ...(typeof r.gpuDeviceId === 'string' && /^[a-f0-9]{4}$/i.test(r.gpuDeviceId) ? { gpuDeviceId: r.gpuDeviceId.toLowerCase() } : {}),
          backend: typeof r.backend === 'string' ? (r.backend as IntelBackend) : 'vulkan',
          build: typeof r.build === 'string' && r.build.length <= 160 ? r.build : 'llama.cpp',
          requestedContextTokens: typeof r.requestedContextTokens === 'number' && Number.isSafeInteger(r.requestedContextTokens) && r.requestedContextTokens > 0 ? r.requestedContextTokens : r.servedContextTokens,
          servedContextTokens: r.servedContextTokens,
          kvCacheType: typeof r.kvCacheType === 'string' && r.kvCacheType.length <= 32 ? r.kvCacheType : 'f16',
          flashAttention: r.flashAttention === 'on' || r.flashAttention === 'off' || r.flashAttention === 'auto' ? r.flashAttention : 'auto',
          slots: typeof r.slots === 'number' && Number.isSafeInteger(r.slots) && r.slots >= 1 ? r.slots : 1,
          ...(typeof r.vision === 'boolean' ? { vision: r.vision } : {}),
          ...(typeof r.loadSeconds === 'number' && Number.isFinite(r.loadSeconds) && r.loadSeconds >= 0 ? { loadSeconds: r.loadSeconds } : {}),
          ...(typeof r.profileId === 'string' && r.profileId.length <= 40 ? { profileId: r.profileId } : {}),
          recordedAt: r.recordedAt,
        };
        entries.push({ record: rec, onThisPc: mine !== null && rec.installId === mine });
      }
      return { entries, problems: [] };
    } catch {
      return { entries: [], problems: [`${LOCAL_STARTS_FILE}: could not be read.`] };
    }
  }

  /** Record a llama.cpp server start that answered /health and /props (review H1 & M1, 2026-11-25). Stored in
   * `<dataDir>/local-starts/starts.json`, stamped with this installation's `install.id`. Never merged into benchmarks, never
   * claims every layer was on the card or no spill occurred, and never alters verdicts, the window ladder, or Compare. */
  recordLocalStart(input: LocalStartInput): LocalStartRecord {
    const installId = this.ensureInstallId();
    const recordedAt = input.recordedAt ?? new Date(this.now()).toISOString();
    const kv = (input.kvCacheType ?? 'f16').toLowerCase();
    const fa = input.flashAttention ?? 'auto';
    const slots = Math.max(1, Math.floor(input.slots ?? 1));
    const sig = [
      installId,
      (input.repo ?? '').toLowerCase(),
      (input.fileName ?? '').toLowerCase(),
      (input.sha256 ?? '').toLowerCase(),
      (input.gpuDeviceId ?? input.gpuName).toLowerCase(),
      input.backend,
      String(input.servedContextTokens),
      kv,
      fa,
      String(slots),
      input.vision === true ? 'v1' : 'v0',
    ].join('|');
    const id = `start-${createHash('sha256').update(sig).digest('hex').slice(0, 12)}`;
    const safeModelId = input.modelId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 100) || 'local-model';
    const record: LocalStartRecord = {
      id,
      installId,
      modelId: safeModelId,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.revision && /^[a-f0-9]{40}$/i.test(input.revision) ? { revision: input.revision.toLowerCase() } : {}),
      ...(input.fileName ? { fileName: path.basename(input.fileName) } : {}),
      ...(input.fileBytes ? { fileBytes: Math.floor(input.fileBytes) } : {}),
      ...(input.sha256 && /^[a-f0-9]{64}$/i.test(input.sha256) ? { sha256: input.sha256.toLowerCase() } : {}),
      ...(input.quantization ? { quantization: input.quantization } : {}),
      gpuName: input.gpuName,
      gpuVendor: input.gpuVendor,
      ...(input.gpuDeviceId && /^[a-f0-9]{4}$/i.test(input.gpuDeviceId) ? { gpuDeviceId: input.gpuDeviceId.toLowerCase() } : {}),
      backend: input.backend,
      build: input.build || 'llama.cpp',
      requestedContextTokens: Math.max(1, Math.floor(input.requestedContextTokens)),
      servedContextTokens: Math.max(1, Math.floor(input.servedContextTokens)),
      kvCacheType: kv,
      flashAttention: fa,
      slots,
      ...(input.vision !== undefined ? { vision: input.vision } : {}),
      ...(input.loadSeconds !== undefined && Number.isFinite(input.loadSeconds) && input.loadSeconds >= 0 ? { loadSeconds: Number(input.loadSeconds.toFixed(1)) } : {}),
      ...(input.profileId ? { profileId: input.profileId } : {}),
      recordedAt,
    };
    const existing = this.readLocalStarts().entries.map((e) => e.record).filter((r) => r.id !== id);
    const all = [record, ...existing].slice(0, LOCAL_STARTS_MAX);
    writeDurable(this.startsFile(), JSON.stringify({ version: 1, starts: all }, null, 2));
    this.invalidate();
    return record;
  }

  private readDirFiles(): { parts: Array<{ models: IntelModel[]; benchmarks: BenchmarkRecord[] }>; problems: string[]; files: IntelligenceFileInfo[] } {
    const dir = this.folder(), parts: Array<{ models: IntelModel[]; benchmarks: BenchmarkRecord[] }> = [], problems: string[] = [], files: IntelligenceFileInfo[] = [];
    let top: fs.Stats;
    try { top = fs.lstatSync(dir); } catch { return { parts, problems, files }; }
    if (top.isSymbolicLink()) return { parts, problems: [`${dir} is a link; Lattice Aspect does not follow links, so no intelligence file in it is read.`], files };
    if (!top.isDirectory()) return { parts, problems: [`${dir} is not a folder, so no intelligence file is read.`], files };
    let names: string[];
    try { names = fs.readdirSync(dir); } catch (error) { return { parts, problems: [`${dir} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`], files }; }
    const intel = names.filter((n) => /\.intel\.json$/i.test(n)).sort((a, b) => a.localeCompare(b, 'en'));
    if (intel.length > INTEL_MAX_FILES) problems.push(`${intel.length} intelligence files are in the folder; only the first ${INTEL_MAX_FILES} by name are read.`);
    for (const name of intel.slice(0, INTEL_MAX_FILES)) {
      const loaded = loadJsonFile(path.join(dir, name), name);
      files.push(loaded.info);
      problems.push(...loaded.problems);
      parts.push({ models: loaded.models, benchmarks: loaded.benchmarks });
    }
    return { parts, problems, files };
  }

  private ensureCached() {
    const now = this.now();
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached;
    // If catalog callback is absent and on-disk file stats haven't changed, refresh timestamp without re-parsing JSON
    const sig = this.computeStatSignature();
    if (this.cached && !this.opts.catalog && this.cached.statSignature === sig) {
      this.cached.at = now;
      return this.cached;
    }

    const parts: Array<{ models: IntelModel[]; benchmarks: BenchmarkRecord[] }> = [];
    const problems: string[] = [];
    const files: IntelligenceFileInfo[] = [];

    if (this.opts.includeShipped) {
      const shipped = shippedIntelligenceResult();
      files.push({ name: 'shipped-intelligence', models: shipped.file.models.length, benchmarks: shipped.file.benchmarks.length });
      problems.push(...shipped.problems.map((p) => `shipped-intelligence: ${p}`));
      parts.push({ models: shipped.file.models, benchmarks: shipped.file.benchmarks });
      const own = nebulaLedgerResult();
      files.push({ name: 'r9700-benchmark', models: own.file.models.length, benchmarks: own.file.benchmarks.length });
      problems.push(...own.problems.map((p) => `r9700-benchmark: ${p}`));
      parts.push({ models: own.file.models, benchmarks: own.file.benchmarks });
      const cloud = cloudLedgerResult();
      files.push({ name: 'cloud-benchmark', models: cloud.file.models.length, benchmarks: cloud.file.benchmarks.length });
      problems.push(...cloud.problems.map((p) => `cloud-benchmark: ${p}`));
      parts.push({ models: cloud.file.models, benchmarks: cloud.file.benchmarks });
    }
    if (this.opts.catalog) {
      parts.push(recordsFromCatalog(this.opts.catalog()));
    }
    for (const seed of this.opts.seedFiles ?? []) {
      const loaded = loadJsonFile(seed, path.basename(seed));
      files.push(loaded.info);
      problems.push(...loaded.problems);
      parts.push({ models: loaded.models, benchmarks: loaded.benchmarks });
    }
    const user = this.readDirFiles();
    parts.push(...user.parts);
    problems.push(...user.problems);
    files.push(...user.files);

    // mergeIntelligence keeps the first record per id (shipped -> catalog -> seed -> user, L2).
    // App-owned start records live separately in local-starts/starts.json and are NEVER merged into benchmarks (H1),
    // so an unmeasured start can never promote a verdict, alter the window ladder, or influence Compare.
    const starts = this.readLocalStarts();
    problems.push(...starts.problems);

    const merged = mergeIntelligence(parts);
    const snapshot: IntelligenceSnapshot = { models: merged.models, benchmarks: merged.benchmarks, problems, files, folder: this.folder() };
    const byModelId = new Map<string, IntelModel>();
    for (const m of merged.models) byModelId.set(m.id, m);
    // M1: Index benchmarks by explicit repo OR fallback to their parent model's Hugging Face source.repo so no shipped record is invisible to assess()/compare().
    const benchmarksByRepo = new Map<string, BenchmarkRecord[]>();
    for (const b of merged.benchmarks) {
      const modelRepo = byModelId.get(b.modelId)?.source.kind === 'huggingface'
        ? (byModelId.get(b.modelId)!.source as { kind: 'huggingface'; repo: string }).repo
        : undefined;
      const repo = b.repo ?? modelRepo;
      if (!repo) continue;
      const k = repo.trim().toLowerCase();
      const arr = benchmarksByRepo.get(k);
      if (arr) arr.push(b);
      else benchmarksByRepo.set(k, [b]);
    }
    this.cached = { at: now, statSignature: sig, snapshot, byModelId, benchmarksByRepo, starts: starts.entries };
    return this.cached;
  }

  read(): IntelligenceSnapshot {
    return this.ensureCached().snapshot;
  }

  /** Whether Lattice Aspect itself wrote a measured-fit benchmark record on this PC. None is written today (H1: a start
   * record lives in local-starts/ and never enters benchmarks), so user/pack claims stay downgraded by elsewhereOnly. */
  isAppWritten(_r: BenchmarkRecord): boolean {
    return false;
  }

  /** App-recorded llama.cpp start entries, each tagged with whether its installId matches this installation. */
  localStarts(): readonly StartMatch[] {
    return this.ensureCached().starts;
  }

  /** Fast O(1) lookup of benchmark records matching a Hugging Face repository ID. */
  benchmarksForRepo(repo: string): readonly BenchmarkRecord[] {
    const key = repo.trim().toLowerCase();
    return this.ensureCached().benchmarksByRepo.get(key) ?? [];
  }

  /** Benchmark records matching query (zero network; L1: never match by bare file name across repositories). */
  recordsMatching(q: { repo?: string; file?: string; sha256?: string }): BenchmarkRecord[] {
    const entry = this.ensureCached();
    const repo = q.repo?.trim().toLowerCase();
    const file = q.file?.trim().toLowerCase();
    if (repo) {
      const byRepo = this.benchmarksForRepo(repo);
      if (!file) return [...byRepo];
      const exactFile = byRepo.filter((r) => {
        if (r.fileName) return r.fileName.toLowerCase() === file;
        const m = entry.byModelId.get(r.modelId);
        return !m?.fileSet.length || m.fileSet.some((f) => path.basename(f.path).toLowerCase() === file);
      });
      return exactFile.length ? exactFile : [...byRepo];
    }
    if (!file) return [];
    const out: BenchmarkRecord[] = [];
    const seen = new Set<string>();
    const add = (r: BenchmarkRecord) => { if (!seen.has(r.id)) { seen.add(r.id); out.push(r); } };
    for (const r of entry.snapshot.benchmarks) {
      if (r.fileName && r.fileName.toLowerCase() === file) { add(r); continue; }
      const m = entry.byModelId.get(r.modelId);
      if (m?.fileSet.some((f) => path.basename(f.path).toLowerCase() === file)) add(r);
    }
    return out;
  }

  /** App-recorded llama.cpp starts matching query (zero network; L1: matches by SHA-256, or repo (+ file), and by bare
   * file name ONLY when neither repo nor SHA-256 was given). */
  startsMatching(q: { repo?: string; file?: string; sha256?: string }): StartMatch[] {
    const all = this.ensureCached().starts;
    const sha = q.sha256?.trim().toLowerCase();
    const repo = q.repo?.trim().toLowerCase();
    const file = q.file?.trim().toLowerCase();
    const out: StartMatch[] = [];
    const seen = new Set<string>();
    const add = (m: StartMatch) => { if (!seen.has(m.record.id)) { seen.add(m.record.id); out.push(m); } };
    if (sha) {
      for (const m of all) {
        if (m.record.sha256 === sha && (!repo || !m.record.repo || m.record.repo.toLowerCase() === repo)) add(m);
      }
    }
    if (repo) {
      for (const m of all) {
        if (!m.record.repo || m.record.repo.toLowerCase() !== repo) continue;
        if (file && m.record.fileName && m.record.fileName.toLowerCase() !== file) continue;
        add(m);
      }
    } else if (!sha && file) {
      for (const m of all) {
        if (m.record.fileName && m.record.fileName.toLowerCase() === file) add(m);
      }
    }
    return out;
  }

  evaluate(req: Omit<CompatibilityRequest, 'model'> & { modelId: string }, hardware: HardwareProfile | null): CompatibilityEvaluation | null {
    const entry = this.ensureCached();
    const model = entry.byModelId.get(req.modelId);
    if (!model) return null;
    const { modelId: _omit, ...rest } = req;
    return evaluateCompatibility({ ...rest, model }, hardware, entry.snapshot.benchmarks);
  }

  query(hardware: HardwareProfile | null, filter: CompatibilityFilter): CompatibilityRow[] {
    const snap = this.read();
    return queryCompatibilityTable(snap, hardware, filter);
  }

  rankForAgent(hardware: HardwareProfile | null, query: AgentModelQuery = {}) {
    const snap = this.read();
    return rankModelsForAgent(snap, hardware, query);
  }

  compare(hardware: HardwareProfile | null, modelIds: readonly string[], opts: { contextTokens?: number; gpuId?: string; backend?: IntelBackend } = {}): CompatibilityEvaluation[] {
    const snap = this.read();
    return compareModelsForHardware(snap, hardware, modelIds, opts);
  }
}

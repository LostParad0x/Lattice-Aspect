import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeDurable } from '../orchestration/store.js';
import { revisionCacheKey, type HfRepoInspection } from '../../shared/local-hf-analyzer.js';

/**
 * Revision-aware local disk cache for Hugging Face metadata inspections (M3, 2026-11-23;
 * docs/research/model-intelligence-architecture.md §6).
 *
 * Security & safety invariants:
 *  - User-supplied repository IDs NEVER become filesystem path segments. Every entry is stored under
 *    `<sha256(repo@sha).slice(0, 32)>.json`, making path traversal, reserved Windows device names, and case
 *    collisions impossible.
 *  - Never follows symbolic links or junctions on either the cache directory or individual entries.
 *  - Strictly bounded by maxEntries, maxTotalBytes, and maxEntryBytes with deterministic LRU eviction.
 *  - Never throws on corrupted, missing, or unreadable cache entries (returns null as a cache miss).
 */

export const HF_CACHE_VERSION = 1;
export const HF_CACHE_SUBDIR = path.join('local-intelligence', 'hf-cache');
export const HF_CACHE_DEFAULTS = Object.freeze({
  maxEntries: 500,
  maxTotalBytes: 24 * 1024 * 1024,
  maxEntryBytes: 512 * 1024,
});

export interface HfCacheEntry {
  cacheVersion: 1;
  key: string;
  repo: string;
  sha: string;
  cachedAt: string;
  lastAccessedAt: string;
  /** True when the entry was cached with skipGgufHeader=true so a full request will not reuse a headerless snapshot (L3). */
  skippedGgufHeader?: boolean;
  metadataSources: string[];
  fetchNotes: string[];
  inspection: HfRepoInspection;
}

export interface HfCacheStats {
  folder: string;
  entries: number;
  totalBytes: number;
  hits: number;
  misses: number;
  evictions?: number;
  corruptRecoveries?: number;
}

export interface HfRevisionCacheOptions {
  dataDir: string;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  /** Use 2-hex prefix subdirectories (<hash[0..1]>/<hash>.json) for O(1) catalog-scale lookups (default true). */
  sharded?: boolean;
  now?: () => number;
}

const HEX40 = /^[0-9a-f]{40}$/i;
const SHARD_RE = /^[0-9a-f]{2}$/;
const ENTRY_RE = /^[0-9a-f]{32}\.json$/;
const REF_RE = /^[0-9a-f]{32}\.ref\.json$/;
const lstatOf = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Map an immutable repo@sha key to a fixed safe 32-hex filename (zero path characters from user input). */
export function cacheFileNameForKey(key: string): string {
  return `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`;
}

/** Map a normalized owner/repo to a fixed safe 32-hex latest-revision pointer filename (for O(1) offline lookup). */
export function refFileNameForRepo(repo: string): string {
  return `${crypto.createHash('sha256').update(repo.trim().toLowerCase()).digest('hex').slice(0, 32)}.ref.json`;
}

function isValidCachedInspection(v: unknown, expectedRepo: string): v is HfRepoInspection {
  if (!isObj(v)) return false;
  if (typeof v.repo !== 'string' || v.repo.trim().toLowerCase() !== expectedRepo.trim().toLowerCase()) return false;
  if (!Array.isArray(v.siblings)) return false;
  if (v.siblings.length > 2500) return false;
  for (const s of v.siblings) {
    if (!isObj(s) || typeof s.path !== 'string' || (s.bytes !== null && (typeof s.bytes !== 'number' || !Number.isFinite(s.bytes) || s.bytes < 0))) return false;
  }
  return true;
}

export class HfRevisionCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly sharded: boolean;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private corruptRecoveries = 0;
  private trackedInit = false;
  private trackedEntries = 0;
  private trackedBytes = 0;

  constructor(private readonly opts: HfRevisionCacheOptions) {
    this.maxEntries = opts.maxEntries ?? HF_CACHE_DEFAULTS.maxEntries;
    this.maxTotalBytes = opts.maxTotalBytes ?? HF_CACHE_DEFAULTS.maxTotalBytes;
    this.maxEntryBytes = opts.maxEntryBytes ?? HF_CACHE_DEFAULTS.maxEntryBytes;
    this.sharded = opts.sharded ?? true;
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  folder(): string { return path.join(this.opts.dataDir, HF_CACHE_SUBDIR); }

  private safeDir(create: boolean): string | null {
    const dir = this.folder();
    const st = lstatOf(dir);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      return dir;
    }
    if (!create) return null;
    // Check parent directories inside dataDir are not symlinks
    const parent = path.dirname(dir), pst = lstatOf(parent);
    if (pst && (pst.isSymbolicLink() || !pst.isDirectory())) return null;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return null; }
    const after = lstatOf(dir);
    return after && !after.isSymbolicLink() && after.isDirectory() ? dir : null;
  }

  private safeShardDir(rootDir: string, fileName: string, create: boolean): string | null {
    const shard = fileName.slice(0, 2);
    if (!SHARD_RE.test(shard)) return null;
    const sub = path.join(rootDir, shard);
    const st = lstatOf(sub);
    if (st) return !st.isSymbolicLink() && st.isDirectory() ? sub : null;
    if (!create) return null;
    try { fs.mkdirSync(sub); } catch { /* concurrent create ok */ }
    const after = lstatOf(sub);
    return after && !after.isSymbolicLink() && after.isDirectory() ? sub : null;
  }

  private resolveReadPath(dir: string, fileName: string): string | null {
    const sub = this.safeShardDir(dir, fileName, false);
    if (sub) {
      const shardedPath = path.join(sub, fileName);
      if (lstatOf(shardedPath)) return shardedPath;
    }
    const flatPath = path.join(dir, fileName);
    return lstatOf(flatPath) ? flatPath : null;
  }

  private scanAllEntries(dir: string): Array<{ name: string; full: string; size: number; mtimeMs: number }> {
    const items: Array<{ name: string; full: string; size: number; mtimeMs: number }> = [];
    let top: string[];
    try { top = fs.readdirSync(dir); } catch { return items; }
    for (const name of top) {
      const full = path.join(dir, name);
      if (ENTRY_RE.test(name)) {
        const st = lstatOf(full);
        if (st && !st.isSymbolicLink() && st.isFile()) items.push({ name, full, size: st.size, mtimeMs: st.mtimeMs });
      } else if (SHARD_RE.test(name)) {
        const st = lstatOf(full);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        let subNames: string[];
        try { subNames = fs.readdirSync(full); } catch { continue; }
        for (const subName of subNames) {
          if (!ENTRY_RE.test(subName)) continue;
          const subFull = path.join(full, subName);
          const sst = lstatOf(subFull);
          if (sst && !sst.isSymbolicLink() && sst.isFile()) items.push({ name: subName, full: subFull, size: sst.size, mtimeMs: sst.mtimeMs });
        }
      }
    }
    return items;
  }

  private ensureTracked(dir: string): void {
    if (this.trackedInit) return;
    const items = this.scanAllEntries(dir);
    this.trackedEntries = items.length;
    this.trackedBytes = items.reduce((sum, i) => sum + i.size, 0);
    this.trackedInit = true;
  }

  private readCapped(file: string, cap = this.maxEntryBytes): string | null {
    const st = lstatOf(file);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > cap) return null;
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'r');
      // N7: allocate proportional to actual file size (+1 byte guard) instead of always allocating 512 KiB per tiny .ref.json
      const allocBytes = Math.min(cap + 1, Math.max(64, st.size + 1));
      const buf = Buffer.alloc(allocBytes);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return n > cap ? null : buf.subarray(0, n).toString('utf8');
    } catch { return null; }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  private safeUnlinkCorrupt(file: string): void {
    const st = lstatOf(file);
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    try {
      fs.rmSync(file);
      this.corruptRecoveries += 1;
      if (this.trackedInit && ENTRY_RE.test(path.basename(file))) {
        this.trackedEntries = Math.max(0, this.trackedEntries - 1);
        this.trackedBytes = Math.max(0, this.trackedBytes - st.size);
      }
    } catch { /* non-fatal */ }
  }

  /** Retrieve a cached inspection only when the immutable 40-hex commit sha matches exactly. Auto-recovers corrupt/invalid files (L1, L3). */
  get(repo: string, sha: string | null | undefined, opts: { requireGgufHeader?: boolean } = {}): HfCacheEntry | null {
    if (!sha || !HEX40.test(sha)) { this.misses += 1; return null; }
    const dir = this.safeDir(false);
    if (!dir) { this.misses += 1; return null; }
    const key = revisionCacheKey(repo, sha);
    const file = this.resolveReadPath(dir, cacheFileNameForKey(key));
    if (!file) { this.misses += 1; return null; }
    const text = this.readCapped(file);
    if (!text) { this.safeUnlinkCorrupt(file); this.misses += 1; return null; }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { this.safeUnlinkCorrupt(file); this.misses += 1; return null; }
    if (!isObj(raw) || raw.cacheVersion !== HF_CACHE_VERSION || raw.key !== key || !isValidCachedInspection(raw.inspection, repo)) {
      this.safeUnlinkCorrupt(file);
      this.misses += 1;
      return null;
    }
    const entry = raw as unknown as HfCacheEntry;
    if (opts.requireGgufHeader && entry.skippedGgufHeader === true) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    // Touch mtime for LRU ordering without rewriting full payload on every read
    try { const t = new Date(this.now()); fs.utimesSync(file, t, t); } catch { /* non-fatal */ }
    return entry;
  }

  /**
   * Retrieve the most recently cached revision for a repository in O(1) without requiring network access to resolve sha.
   * Used for offline cached inspection and graceful degradation during Hugging Face outages.
   */
  getLatest(repo: string): HfCacheEntry | null {
    const normRepo = repo.trim().toLowerCase();
    if (!normRepo) { this.misses += 1; return null; }
    const dir = this.safeDir(false);
    if (!dir) { this.misses += 1; return null; }
    const refName = refFileNameForRepo(normRepo);
    const refFile = this.resolveReadPath(dir, refName);
    if (!refFile) { this.misses += 1; return null; }
    const text = this.readCapped(refFile, 4096);
    if (!text) { this.safeUnlinkCorrupt(refFile); this.misses += 1; return null; }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { this.safeUnlinkCorrupt(refFile); this.misses += 1; return null; }
    if (!isObj(raw) || typeof raw.repo !== 'string' || raw.repo.trim().toLowerCase() !== normRepo || typeof raw.sha !== 'string' || !HEX40.test(raw.sha)) {
      this.safeUnlinkCorrupt(refFile);
      this.misses += 1;
      return null;
    }
    const entry = this.get(repo, raw.sha);
    if (!entry) this.safeUnlinkCorrupt(refFile);
    return entry;
  }

  /** Persist an immutable revision snapshot in O(1) amortized time and enforce LRU entry/byte bounds. */
  put(input: { repo: string; sha: string; inspection: HfRepoInspection; metadataSources: string[]; fetchNotes: string[]; skippedGgufHeader?: boolean }): boolean {
    if (!HEX40.test(input.sha)) return false;
    const dir = this.safeDir(true);
    if (!dir) return false;
    this.ensureTracked(dir);
    const normSha = input.sha.toLowerCase();
    const key = revisionCacheKey(input.repo, normSha);
    const nowIso = new Date(this.now()).toISOString();
    const entry: HfCacheEntry = {
      cacheVersion: HF_CACHE_VERSION,
      key,
      repo: input.repo,
      sha: normSha,
      cachedAt: nowIso,
      lastAccessedAt: nowIso,
      ...(input.skippedGgufHeader ? { skippedGgufHeader: true } : {}),
      metadataSources: [...input.metadataSources],
      fetchNotes: [...input.fetchNotes],
      inspection: input.inspection,
    };
    const serialized = JSON.stringify(entry);
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    if (byteLen > this.maxEntryBytes) return false;
    const fileName = cacheFileNameForKey(key);
    const targetDir = this.sharded ? this.safeShardDir(dir, fileName, true) : dir;
    if (!targetDir) return false;
    const file = path.join(targetDir, fileName);
    const existing = lstatOf(file);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) return false;
    const prevBytes = existing ? existing.size : 0;
    const isNew = !existing;
    try {
      writeDurable(file, serialized);
      // Update tiny O(1) latest-revision pointer for offline lookup (non-fatal if skipped)
      const refName = refFileNameForRepo(input.repo);
      const refDir = this.sharded ? this.safeShardDir(dir, refName, true) : dir;
      if (refDir) {
        const refPath = path.join(refDir, refName);
        const refSt = lstatOf(refPath);
        if (!refSt || (!refSt.isSymbolicLink() && refSt.isFile())) {
          try { writeDurable(refPath, JSON.stringify({ repo: input.repo, sha: normSha, cachedAt: nowIso })); } catch { /* non-fatal */ }
        }
      }
      if (isNew) this.trackedEntries += 1;
      this.trackedBytes += byteLen - prevBytes;
      if (this.trackedEntries > this.maxEntries || this.trackedBytes > this.maxTotalBytes) {
        this.prune(dir, fileName);
      }
      return true;
    } catch {
      return false;
    }
  }

  private prune(dir: string, keepFile: string): void {
    const items = this.scanAllEntries(dir);
    let totalBytes = items.reduce((s, i) => s + i.size, 0);
    let count = items.length;
    if (count <= this.maxEntries && totalBytes <= this.maxTotalBytes) {
      this.trackedEntries = count;
      this.trackedBytes = totalBytes;
      return;
    }
    // Evict down to 90% of bounds when large (amortized O(1) at catalog scale) while keeping exact bounds for tiny caches
    const targetEntries = this.maxEntries >= 20 ? Math.max(1, Math.floor(this.maxEntries * 0.9)) : this.maxEntries;
    const targetBytes = this.maxEntries >= 20 ? Math.max(1, Math.floor(this.maxTotalBytes * 0.9)) : this.maxTotalBytes;
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of items) {
      if (count <= targetEntries && totalBytes <= targetBytes) break;
      if (item.name === keepFile) continue;
      try {
        fs.rmSync(item.full);
        count -= 1;
        totalBytes -= item.size;
        this.evictions += 1;
      } catch { /* ignore */ }
    }
    this.trackedEntries = count;
    this.trackedBytes = Math.max(0, totalBytes);
    // L2: prune orphaned .ref.json pointers whose target revision was evicted
    this.pruneOrphanRefs(dir);
  }

  private pruneOrphanRefs(dir: string): void {
    const checkRef = (refPath: string) => {
      const text = this.readCapped(refPath, 4096);
      if (!text) { this.safeUnlinkCorrupt(refPath); return; }
      try {
        const raw = JSON.parse(text) as unknown;
        if (!isObj(raw) || typeof raw.repo !== 'string' || typeof raw.sha !== 'string' || !HEX40.test(raw.sha)) {
          this.safeUnlinkCorrupt(refPath);
          return;
        }
        const target = this.resolveReadPath(dir, cacheFileNameForKey(revisionCacheKey(raw.repo, raw.sha)));
        if (!target) try { fs.rmSync(refPath); } catch { /* ignore */ }
      } catch {
        this.safeUnlinkCorrupt(refPath);
      }
    };
    let top: string[];
    try { top = fs.readdirSync(dir); } catch { return; }
    for (const name of top) {
      const full = path.join(dir, name);
      const st = lstatOf(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isFile() && REF_RE.test(name)) checkRef(full);
      else if (st.isDirectory() && SHARD_RE.test(name)) {
        let subs: string[];
        try { subs = fs.readdirSync(full); } catch { continue; }
        for (const sub of subs) if (REF_RE.test(sub)) checkRef(path.join(full, sub));
      }
    }
  }

  /** Remove all cached entries and ref pointers safely without following symlinks. */
  clear(): void {
    const dir = this.safeDir(false);
    if (!dir) return;
    let top: string[];
    try { top = fs.readdirSync(dir); } catch { return; }
    for (const name of top) {
      const full = path.join(dir, name);
      const st = lstatOf(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isFile() && (ENTRY_RE.test(name) || REF_RE.test(name))) {
        try { fs.rmSync(full); } catch { /* ignore */ }
      } else if (st.isDirectory() && SHARD_RE.test(name)) {
        let subs: string[];
        try { subs = fs.readdirSync(full); } catch { continue; }
        for (const sub of subs) {
          if (!ENTRY_RE.test(sub) && !REF_RE.test(sub)) continue;
          const sf = path.join(full, sub);
          const sst = lstatOf(sf);
          if (sst && !sst.isSymbolicLink() && sst.isFile()) {
            try { fs.rmSync(sf); } catch { /* ignore */ }
          }
        }
      }
    }
    this.trackedEntries = 0;
    this.trackedBytes = 0;
    this.trackedInit = true;
  }

  stats(): HfCacheStats {
    const dir = this.safeDir(false);
    if (!dir) return { folder: this.folder(), entries: 0, totalBytes: 0, hits: this.hits, misses: this.misses, evictions: this.evictions, corruptRecoveries: this.corruptRecoveries };
    this.ensureTracked(dir);
    return { folder: dir, entries: this.trackedEntries, totalBytes: this.trackedBytes, hits: this.hits, misses: this.misses, evictions: this.evictions, corruptRecoveries: this.corruptRecoveries };
  }
}

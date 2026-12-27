import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Shared ignored directories matching `server/orchestration/watchers.ts` plus build staging folders.
 * Never reported to watchers or traversed during bounded overflow rescans.
 */
export const FS_WATCH_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.turbo',
  '.cache',
  'coverage',
  'app-dist',
  'app-stage',
  'app-stage-v2',
  'app-stage-share',
  'release',
]);

/**
 * Credential and secret filenames suppressed from filesystem observation events (Rule 3).
 */
export const FS_WATCH_SECRET_BASENAME_RE = /^(auth\.json|\.credentials\.json|credentials(\..+)?|page\.key|.*-key\.json|.*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)(\.pub)?|\.npmrc|\.netrc|_netrc|\.git-credentials|\.env(\..+)?)$/i;

export interface FsWatchBatchEvent {
  readonly rootDir: string;
  readonly overflow: boolean;
  readonly paths: readonly string[];
  readonly droppedCount: number;
  readonly at: string;
}

export interface FsWatchOptions {
  readonly debounceMs?: number;
  readonly overflowThreshold?: number;
  readonly maxRescanEntries?: number;
  readonly maxRescanDepth?: number;
  readonly canaryTimeoutMs?: number;
  readonly extraIgnoredDirs?: readonly string[];
  /** Test seam: injectable watcher factory defaulting to Node native `fs.watch(..., { recursive: true })`. */
  readonly watchFactory?: (
    dir: string,
    listener: (eventType: string, filename: string | Buffer | null) => void,
    onError: (err: Error) => void,
  ) => { close(): void };
}

export interface FsWatchHandle {
  readonly rootDir: string;
  /** Runs a stall-canary probe and automatically re-opens the native watcher if stalled. */
  checkCanary(): Promise<{ healthy: boolean; restarted: boolean }>;
  /** Injects raw events in tests without creating 10,000 files on disk. */
  readonly stats: () => { receivedEvents: number; emittedBatches: number; overflowCount: number; restartCount: number };
  close(): void;
}

/** Strictly sanitized read-only FsWatch status safe for status endpoints (zero raw file contents or full secret paths). */
export interface FsWatchStatus {
  readonly activeWatchCount: number;
  readonly overflowCount: number;
  readonly suppressedSecretCount: number;
  readonly lastOverflowAt?: string;
}

export function normalizeRelativePath(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

/** Returns true when a relative path's basename matches Rule-3 credential/secret suppression patterns. */
export function isSecretPath(relPath: string): boolean {
  const norm = normalizeRelativePath(relPath);
  if (!norm) return false;
  const segments = norm.split('/');
  const base = segments[segments.length - 1];
  if (!base || base === '.' || base === '..') return false;
  return FS_WATCH_SECRET_BASENAME_RE.test(base);
}

export function isIgnoredOrSecretPath(relPath: string, extraIgnored?: ReadonlySet<string>): boolean {
  const norm = normalizeRelativePath(relPath);
  if (!norm) return true;
  const segments = norm.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return true;
    const lower = seg.toLowerCase();
    if (FS_WATCH_IGNORED_DIRS.has(lower) || extraIgnored?.has(lower)) return true;
  }
  const base = segments[segments.length - 1]!;
  if (base.startsWith('.lattice-watch-canary-')) return true;
  return FS_WATCH_SECRET_BASENAME_RE.test(base);
}

/**
 * Bounded directory rescan executed only when a burst collapses into `overflow: true`.
 * Respects shared ignore dirs, secret filtering, max depth, and max entry count so rescans stay fast and bounded.
 */
export function boundedRescan(
  rootDir: string,
  options: { maxEntries?: number; maxDepth?: number; extraIgnored?: ReadonlySet<string> } = {},
): string[] {
  const maxEntries = options.maxEntries ?? 500;
  const maxDepth = options.maxDepth ?? 6;
  const out: string[] = [];

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (out.length >= maxEntries || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxEntries) return;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (isIgnoredOrSecretPath(rel, options.extraIgnored)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(rootDir, '', 0);
  return out.sort();
}

function defaultWatchFactory(
  dir: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
  onError: (err: Error) => void,
): { close(): void } {
  const watcher = fs.watch(dir, { recursive: true, persistent: false }, (eventType, filename) => {
    listener(eventType, filename);
  });
  watcher.on('error', onError);
  return {
    close() {
      try { watcher.close(); } catch { /* ignore */ }
    },
  };
}

/**
 * Unified Filesystem Observation service built strictly on Node native `fs.watch(..., { recursive: true })`
 * (zero `@parcel/watcher` dependency). Provides shared ignores, Rule-3 secret-path suppression,
 * coalesced debouncing, bounded overflow collapse on 10,000+ event bursts, and stall-canary self-healing.
 */
export class FsWatchService {
  private readonly defaults: FsWatchOptions;
  private readonly handles = new Set<FsWatchHandle>();
  private totalOverflowCount = 0;
  private suppressedSecretCount = 0;
  private lastOverflowAt: string | undefined;

  constructor(defaults: FsWatchOptions = {}) {
    this.defaults = defaults;
  }

  /** Strictly sanitized read-only FsWatch status (zero raw file contents or full secret paths). */
  status(): FsWatchStatus {
    return {
      activeWatchCount: this.handles.size,
      overflowCount: this.totalOverflowCount,
      suppressedSecretCount: this.suppressedSecretCount,
      ...(this.lastOverflowAt ? { lastOverflowAt: this.lastOverflowAt } : {}),
    };
  }

  watch(
    rootDir: string,
    onBatch: (batch: FsWatchBatchEvent) => void,
    onError?: (err: Error) => void,
    overrideOpts: FsWatchOptions = {},
  ): FsWatchHandle {
    const resolvedRoot = path.resolve(rootDir);
    const debounceMs = overrideOpts.debounceMs ?? this.defaults.debounceMs ?? 75;
    const overflowThreshold = overrideOpts.overflowThreshold ?? this.defaults.overflowThreshold ?? 2000;
    const maxRescanEntries = overrideOpts.maxRescanEntries ?? this.defaults.maxRescanEntries ?? 500;
    const maxRescanDepth = overrideOpts.maxRescanDepth ?? this.defaults.maxRescanDepth ?? 6;
    const canaryTimeoutMs = overrideOpts.canaryTimeoutMs ?? this.defaults.canaryTimeoutMs ?? 1000;
    const watchFactory = overrideOpts.watchFactory ?? this.defaults.watchFactory ?? defaultWatchFactory;
    const extraIgnored = new Set<string>([
      ...(this.defaults.extraIgnoredDirs ?? []).map((s) => s.toLowerCase()),
      ...(overrideOpts.extraIgnoredDirs ?? []).map((s) => s.toLowerCase()),
    ]);

    let closed = false;
    let rawWatcher: { close(): void } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pendingPaths = new Set<string>();
    let windowEventCount = 0;
    let overflowTriggered = false;
    let receivedEvents = 0;
    let emittedBatches = 0;
    let overflowCount = 0;
    let restartCount = 0;
    let activeCanaryName: string | undefined;
    let canaryResolve: (() => void) | undefined;

    const flush = () => {
      timer = undefined;
      if (closed) return;
      if (overflowTriggered) {
        const dropped = Math.max(0, windowEventCount - pendingPaths.size);
        const at = new Date().toISOString();
        pendingPaths.clear();
        windowEventCount = 0;
        overflowTriggered = false;
        overflowCount += 1;
        this.totalOverflowCount += 1;
        this.lastOverflowAt = at;
        emittedBatches += 1;
        const rescanPaths = boundedRescan(resolvedRoot, {
          maxEntries: maxRescanEntries,
          maxDepth: maxRescanDepth,
          extraIgnored,
        });
        onBatch({
          rootDir: resolvedRoot,
          overflow: true,
          paths: rescanPaths,
          droppedCount: dropped,
          at,
        });
        return;
      }
      if (pendingPaths.size === 0) return;
      const paths = [...pendingPaths].sort();
      pendingPaths.clear();
      windowEventCount = 0;
      emittedBatches += 1;
      onBatch({
        rootDir: resolvedRoot,
        overflow: false,
        paths,
        droppedCount: 0,
        at: new Date().toISOString(),
      });
    };

    const scheduleFlush = () => {
      if (timer || closed) return;
      timer = setTimeout(flush, debounceMs);
      timer.unref?.();
    };

    const onRawEvent = (_eventType: string, filename: string | Buffer | null) => {
      if (closed || !filename) return;
      const rel = normalizeRelativePath(Buffer.isBuffer(filename) ? filename.toString('utf8') : filename);
      if (!rel) return;

      if (activeCanaryName && (rel === activeCanaryName || rel.endsWith(`/${activeCanaryName}`))) {
        canaryResolve?.();
        return;
      }

      if (isSecretPath(rel)) {
        this.suppressedSecretCount += 1;
        return;
      }

      if (isIgnoredOrSecretPath(rel, extraIgnored)) return;

      receivedEvents += 1;
      windowEventCount += 1;
      if (windowEventCount > overflowThreshold) {
        overflowTriggered = true;
        pendingPaths.clear();
      } else if (!overflowTriggered) {
        pendingPaths.add(rel);
      }
      scheduleFlush();
    };

    const openWatcher = () => {
      rawWatcher?.close();
      rawWatcher = watchFactory(resolvedRoot, onRawEvent, (err) => {
        if (!closed) onError?.(err);
      });
    };

    openWatcher();

    const handle: FsWatchHandle = {
      rootDir: resolvedRoot,
      async checkCanary(): Promise<{ healthy: boolean; restarted: boolean }> {
        if (closed) return { healthy: false, restarted: false };
        const canaryName = `.lattice-watch-canary-${crypto.randomBytes(6).toString('hex')}`;
        const canaryPath = path.join(resolvedRoot, canaryName);
        activeCanaryName = canaryName;
        let seen = false;
        const waitSeen = new Promise<void>((resolve) => {
          canaryResolve = () => {
            seen = true;
            resolve();
          };
        });
        try {
          fs.writeFileSync(canaryPath, 'canary\n');
          let t: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            waitSeen,
            new Promise<void>((r) => { t = setTimeout(r, canaryTimeoutMs); t.unref?.(); }),
          ]);
          if (t) clearTimeout(t);
        } finally {
          activeCanaryName = undefined;
          canaryResolve = undefined;
          try { fs.rmSync(canaryPath, { force: true }); } catch { /* ignore */ }
        }
        if (seen) return { healthy: true, restarted: false };
        restartCount += 1;
        openWatcher();
        return { healthy: false, restarted: true };
      },
      stats: () => ({ receivedEvents, emittedBatches, overflowCount, restartCount }),
      close: () => {
        if (closed) return;
        closed = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
        pendingPaths.clear();
        rawWatcher?.close();
        rawWatcher = undefined;
        this.handles.delete(handle);
      },
    };

    this.handles.add(handle);
    return handle;
  }

  /**
   * Drop-in adapter matching `WatcherDeps.watchFolder` in `server/orchestration/watchers.ts`.
   */
  createFolderWatchAdapter(): (folder: string, changed: (rel: string) => void, failed: (error: Error) => void) => { close(): void } {
    return (folder, changed, failed) => {
      const handle = this.watch(
        folder,
        (batch) => {
          if (batch.overflow) {
            changed(`multiple files changed (${batch.droppedCount} burst events collapsed)`);
            return;
          }
          for (const rel of batch.paths) changed(rel);
        },
        failed,
      );
      return { close: () => handle.close() };
    };
  }

  closeAll(): void {
    for (const h of [...this.handles]) h.close();
    this.handles.clear();
  }
}

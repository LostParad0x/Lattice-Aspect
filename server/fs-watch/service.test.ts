import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  boundedRescan,
  FsWatchService,
  isIgnoredOrSecretPath,
  type FsWatchBatchEvent,
} from './service.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('FsWatchService (WP-2 unified Node native fs.watch, ignores, secrets, 10k burst overflow & canary self-healing)', () => {
  const tempDirs: string[] = [];
  const services: FsWatchService[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (services.length > 0) services.pop()?.closeAll();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('filters shared ignored directories and Rule-3 secret/credential paths', () => {
    expect(isIgnoredOrSecretPath('.git/HEAD')).toBe(true);
    expect(isIgnoredOrSecretPath('node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredOrSecretPath('native/target/release/app.exe')).toBe(true);
    expect(isIgnoredOrSecretPath('.env')).toBe(true);
    expect(isIgnoredOrSecretPath('.env.local')).toBe(true);
    expect(isIgnoredOrSecretPath('secrets/page.key')).toBe(true);
    expect(isIgnoredOrSecretPath('.claude/.credentials.json')).toBe(true);
    expect(isIgnoredOrSecretPath('config/auth.json')).toBe(true);
    expect(isIgnoredOrSecretPath('data/voice/hermes-key.json')).toBe(true);
    expect(isIgnoredOrSecretPath('secrets/provider-key.json')).toBe(true);
    expect(isIgnoredOrSecretPath('src/app.ts')).toBe(false);
    expect(isIgnoredOrSecretPath('docs/readme.md')).toBe(false);
  });

  it('observes real recursive file edits with native fs.watch and suppresses secret files', async () => {
    const root = mkTemp('lattice-fsw-real-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const svc = new FsWatchService({ debounceMs: 40 });
    services.push(svc);

    const batches: FsWatchBatchEvent[] = [];
    const handle = svc.watch(root, (b) => batches.push(b));

    fs.writeFileSync(path.join(root, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(root, 'src', 'hello.ts'), 'export const x = 1;\n');

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && batches.length === 0) {
      await sleep(30);
    }

    const allPaths = batches.flatMap((b) => b.paths);
    expect(allPaths).toContain('src/hello.ts');
    expect(allPaths).not.toContain('.env');

    // Canary check succeeds on healthy real fs.watch without restarting.
    const canary = await handle.checkCanary();
    expect(canary).toEqual({ healthy: true, restarted: false });
    handle.close();
  });

  it('collapses a 10,000-event burst into a single overflow: true bounded rescan without memory spike', async () => {
    const root = mkTemp('lattice-fsw-burst-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(root, '.env'), 'DO_NOT_REPORT=1\n');

    let emitRaw!: (eventType: string, filename: string | Buffer | null) => void;
    const svc = new FsWatchService({
      debounceMs: 30,
      overflowThreshold: 500,
      maxRescanEntries: 100,
      watchFactory: (_dir, listener) => {
        emitRaw = listener;
        return { close() { /* noop */ } };
      },
    });
    services.push(svc);

    const batches: FsWatchBatchEvent[] = [];
    const handle = svc.watch(root, (b) => batches.push(b));

    // Fire 10,000 events synchronously in one burst.
    for (let i = 0; i < 10_000; i += 1) {
      emitRaw('change', `src/file-${i}.ts`);
    }

    await sleep(80);
    expect(batches.length).toBe(1);
    expect(batches[0]!.overflow).toBe(true);
    expect(batches[0]!.droppedCount).toBeGreaterThanOrEqual(9_500);
    expect(batches[0]!.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(handle.stats().overflowCount).toBe(1);
    expect(boundedRescan(root)).toEqual(['src/a.ts', 'src/b.ts']);
    handle.close();
  });

  it('detects a stalled watcher via canary probe and automatically restarts it, plus adapts to WatcherDeps.watchFolder', async () => {
    const root = mkTemp('lattice-fsw-canary-');
    let openCalls = 0;
    let lastListener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;

    const svc = new FsWatchService({
      debounceMs: 20,
      canaryTimeoutMs: 60,
      watchFactory: (_dir, listener) => {
        openCalls += 1;
        lastListener = listener;
        return { close() { /* noop */ } };
      },
    });
    services.push(svc);

    const seen: string[] = [];
    const handle = svc.watch(root, (b) => seen.push(...b.paths));
    expect(openCalls).toBe(1);

    // Watcher does not report canary file -> detected as stalled and automatically restarted!
    const canary = await handle.checkCanary();
    expect(canary).toEqual({ healthy: false, restarted: true });
    expect(openCalls).toBe(2);
    expect(handle.stats().restartCount).toBe(1);

    // WatcherDeps.watchFolder adapter forwards paths cleanly.
    const adapted: string[] = [];
    const watchFolder = svc.createFolderWatchAdapter();
    const adaptedHandle = watchFolder(root, (rel) => adapted.push(rel), () => { /* noop */ });
    lastListener?.('change', 'src/adapted.ts');
    await sleep(60);
    expect(adapted).toEqual(['src/adapted.ts']);
    adaptedHandle.close();
    handle.close();
  });
});

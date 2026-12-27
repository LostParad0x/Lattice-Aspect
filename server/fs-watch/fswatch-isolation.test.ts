import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FsWatchService, isIgnoredOrSecretPath, isSecretPath, type FsWatchBatchEvent } from './service.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('FsWatchService standalone isolation (Track A1 — zero terminalHost or processHost)', () => {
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
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  });

  it('delivers debounced, sorted, deduplicated relative paths across watch() and createFolderWatchAdapter()', async () => {
    const root = mkTemp('lattice-fsw-iso-dedup-');
    const listeners: Array<(eventType: string, filename: string | Buffer | null) => void> = [];

    const svc = new FsWatchService({
      debounceMs: 30,
      watchFactory: (_dir, listener) => {
        listeners.push(listener);
        return { close() { /* noop */ } };
      },
    });
    services.push(svc);

    expect(svc.status()).toEqual({
      activeWatchCount: 0,
      overflowCount: 0,
      suppressedSecretCount: 0,
    });

    const batches: FsWatchBatchEvent[] = [];
    const directHandle = svc.watch(root, (b) => batches.push(b));
    expect(svc.status().activeWatchCount).toBe(1);

    const adaptedEvents: string[] = [];
    const adapter = svc.createFolderWatchAdapter();
    const adaptedHandle = adapter(root, (rel) => adaptedEvents.push(rel), () => { /* noop */ });
    expect(svc.status().activeWatchCount).toBe(2);

    // Emit unsorted, duplicated, Windows-backslash paths within one debounce window on both handles.
    for (const emit of listeners) {
      emit('change', 'src\\zeta.ts');
      emit('change', 'src/alpha.ts');
      emit('rename', 'src\\alpha.ts');
      emit('change', '/src/middle.ts');
      emit('change', 'src/zeta.ts');
    }

    await sleep(80);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.overflow).toBe(false);
    expect(batches[0]!.droppedCount).toBe(0);
    expect(batches[0]!.paths).toEqual(['src/alpha.ts', 'src/middle.ts', 'src/zeta.ts']);
    expect(adaptedEvents).toEqual(['src/alpha.ts', 'src/middle.ts', 'src/zeta.ts']);

    directHandle.close();
    expect(svc.status().activeWatchCount).toBe(1);
    adaptedHandle.close();
    expect(svc.status().activeWatchCount).toBe(0);
    // Double-close is an idempotent no-op.
    adaptedHandle.close();
    expect(svc.status().activeWatchCount).toBe(0);
  });

  it('collapses overflow bursts to "multiple files changed (N burst events collapsed)" and records sanitized status() counters', async () => {
    const root = mkTemp('lattice-fsw-iso-overflow-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'keep.ts'), 'export const keep = 1;\n');

    let emitRaw!: (eventType: string, filename: string | Buffer | null) => void;
    const svc = new FsWatchService({
      debounceMs: 25,
      overflowThreshold: 10,
      watchFactory: (_dir, listener) => {
        emitRaw = listener;
        return { close() { /* noop */ } };
      },
    });
    services.push(svc);

    const received: string[] = [];
    const watchFolder = svc.createFolderWatchAdapter();
    const handle = watchFolder(root, (rel) => received.push(rel), () => { /* noop */ });

    const BURST = 25;
    for (let i = 0; i < BURST; i += 1) {
      emitRaw('change', `src/burst-${i}.ts`);
    }

    await sleep(80);
    expect(received).toEqual([`multiple files changed (${BURST} burst events collapsed)`]);

    const st = svc.status();
    expect(st.activeWatchCount).toBe(1);
    expect(st.overflowCount).toBe(1);
    expect(st.suppressedSecretCount).toBe(0);
    expect(typeof st.lastOverflowAt).toBe('string');
    expect(Number.isNaN(Date.parse(st.lastOverflowAt!))).toBe(false);
    expect(Object.keys(st).sort()).toEqual(['activeWatchCount', 'lastOverflowAt', 'overflowCount', 'suppressedSecretCount']);

    handle.close();
    expect(svc.status().activeWatchCount).toBe(0);
  });

  it('suppresses secret files and build directories (page.key, hermes-key.json, foo-key.json, .env, app-dist, release) with sanitized status()', async () => {
    const root = mkTemp('lattice-fsw-iso-secrets-');

    // Static filter verification for required secret & build-dir patterns.
    for (const p of ['page.key', 'data/page.key', 'data/voice/hermes-key.json', 'secrets/foo-key.json', '.env', '.env.local']) {
      expect(isSecretPath(p)).toBe(true);
      expect(isIgnoredOrSecretPath(p)).toBe(true);
    }
    for (const p of ['app-dist/bundle.js', 'release/installer.exe', 'nested/app-dist/file.js', 'nested/release/pkg.zip']) {
      expect(isSecretPath(p)).toBe(false);
      expect(isIgnoredOrSecretPath(p)).toBe(true);
    }
    expect(isIgnoredOrSecretPath('src/index.ts')).toBe(false);

    let emitRaw!: (eventType: string, filename: string | Buffer | null) => void;
    const svc = new FsWatchService({
      debounceMs: 25,
      watchFactory: (_dir, listener) => {
        emitRaw = listener;
        return { close() { /* noop */ } };
      },
    });
    services.push(svc);

    const batches: FsWatchBatchEvent[] = [];
    const handle = svc.watch(root, (b) => batches.push(b));

    emitRaw('change', 'data/page.key');
    emitRaw('change', 'data/voice/hermes-key.json');
    emitRaw('change', 'secrets/foo-key.json');
    emitRaw('change', '.env');
    emitRaw('change', 'app-dist/server/index.js');
    emitRaw('change', 'release/lattice-setup.exe');
    emitRaw('change', 'src/allowed.ts');

    await sleep(75);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.paths).toEqual(['src/allowed.ts']);

    const st = svc.status();
    expect(st).toEqual({
      activeWatchCount: 1,
      overflowCount: 0,
      suppressedSecretCount: 4,
    });
    const rawStatus = JSON.stringify(st);
    expect(rawStatus).not.toContain('page.key');
    expect(rawStatus).not.toContain('hermes-key.json');
    expect(rawStatus).not.toContain('foo-key.json');
    expect(rawStatus).not.toContain('.env');
    expect(rawStatus).not.toContain(root);

    handle.close();
    expect(svc.status().activeWatchCount).toBe(0);
  });

  it('tracks activeWatchCount across real native fs.watch handles and stops emitting after close() / closeAll()', async () => {
    const root1 = mkTemp('lattice-fsw-iso-real1-');
    const root2 = mkTemp('lattice-fsw-iso-real2-');
    fs.mkdirSync(path.join(root1, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root1, 'app-dist'), { recursive: true });
    fs.mkdirSync(path.join(root1, 'release'), { recursive: true });
    fs.mkdirSync(path.join(root2, 'src'), { recursive: true });

    const svc = new FsWatchService({ debounceMs: 35 });
    services.push(svc);

    const seen1: string[] = [];
    const seen2: string[] = [];
    const h1 = svc.watch(root1, (b) => seen1.push(...b.paths));
    const h2 = svc.watch(root2, (b) => seen2.push(...b.paths));
    expect(svc.status().activeWatchCount).toBe(2);

    fs.writeFileSync(path.join(root1, 'page.key'), 'stand-in-key\n');
    fs.writeFileSync(path.join(root1, 'hermes-key.json'), '{"standIn":true}\n');
    fs.writeFileSync(path.join(root1, 'foo-key.json'), '{"standIn":true}\n');
    fs.writeFileSync(path.join(root1, '.env'), 'STAND_IN=1\n');
    fs.writeFileSync(path.join(root1, 'app-dist', 'out.js'), 'export {};\n');
    fs.writeFileSync(path.join(root1, 'release', 'out.bin'), 'bin\n');
    fs.writeFileSync(path.join(root1, 'src', 'standalone.ts'), 'export const standalone = true;\n');

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !seen1.includes('src/standalone.ts')) {
      await sleep(30);
    }
    expect(seen1).toContain('src/standalone.ts');
    for (const forbidden of ['page.key', 'hermes-key.json', 'foo-key.json', '.env', 'app-dist/out.js', 'release/out.bin']) {
      expect(seen1).not.toContain(forbidden);
    }

    h1.close();
    expect(svc.status().activeWatchCount).toBe(1);

    // Events written to root1 after close() must not be delivered.
    const countAfterClose = seen1.length;
    fs.writeFileSync(path.join(root1, 'src', 'after-close.ts'), 'export const nope = 1;\n');
    await sleep(120);
    expect(seen1.length).toBe(countAfterClose);

    svc.closeAll();
    expect(svc.status().activeWatchCount).toBe(0);
    expect(seen2).toEqual([]);
    void h2;
  });
});

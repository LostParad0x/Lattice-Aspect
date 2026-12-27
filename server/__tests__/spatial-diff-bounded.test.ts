import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { gitExecutable } from '../lib/git-safety.js';
import { pageCookieName, readPageKey } from '../lib/page-key.js';
import { canonicalRepositoryKey } from '../orchestration/worktrees.js';
import {
  DIFF_SNAPSHOT_MAX_CONCURRENCY_GLOBAL,
  DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST,
} from '../spatial/routes.js';
import { startServer } from '../start.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort */ }
  }
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function sha256Text(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function runGit(cwd: string, args: string[]): string {
  const exe = gitExecutable();
  if (!exe) throw new Error('git executable not available for test fixture');
  const res = spawnSync(exe, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Spatial Diff Test',
      GIT_AUTHOR_EMAIL: 'spatial-diff@example.com',
      GIT_COMMITTER_NAME: 'Spatial Diff Test',
      GIT_COMMITTER_EMAIL: 'spatial-diff@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

describe('GET /api/files/diff bounded snapshot fanout & single-file prioritization', () => {
  it('caps snapshot hashing concurrency <= 4 per request and <= 6 globally on 45 changed files, and hashes ONLY the requested file when path= is specified', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-spatial-diff-bounded-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const repoDir = path.join(baseDir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

    const FILE_COUNT = 45;
    const expectedShas = new Map<string, string>();
    for (let i = 0; i < FILE_COUNT; i++) {
      const name = `src/file-${String(i).padStart(2, '0')}.ts`;
      fs.writeFileSync(path.join(repoDir, name), `export const INITIAL_${i} = ${i};\n`, 'utf8');
    }

    runGit(repoDir, ['init', '-b', 'main']);
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'seed 45 files']);
    const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    // Modify all 45 files in working tree so full GET /files/diff has 45 changed files.
    for (let i = 0; i < FILE_COUNT; i++) {
      const name = `src/file-${String(i).padStart(2, '0')}.ts`;
      const modified = `export const INITIAL_${i} = ${i};\nexport const MODIFIED_${i} = true;\n`;
      fs.writeFileSync(path.join(repoDir, name), modified, 'utf8');
      expectedShas.set(name, sha256Text(modified));
    }

    const port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({
      config: loadConfig({ port, dataDir, roots: [baseDir] }),
      seedReal: false,
      discoverVault: false,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const pageKey = readPageKey(dataDir);
    const cookie = `${pageCookieName(port)}=${pageKey}`;
    const readHeaders = { cookie };
    const approvedHeaders = {
      cookie,
      origin: `http://127.0.0.1:${port}`,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
      'content-type': 'application/json',
    };

    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ name: 'Bounded Diff Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };
    const rootParam = encodeURIComponent(`project:${proj.id}`);
    const canonicalKey = canonicalRepositoryKey(repoDir);
    const realRepoDir = fs.realpathSync.native(repoDir).toLowerCase();

    // Instrument fs.promises.readFile for files inside our disposable repo to observe true concurrent overlap.
    const origReadFile = fs.promises.readFile.bind(fs.promises);
    let activeReads = 0;
    let peakReads = 0;
    let delayMs = 15;
    let readPaths: string[] = [];

    const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (filePath: fs.PathLike | fs.promises.FileHandle, options?: unknown) => {
      const asPath = typeof filePath === 'string'
        ? filePath
        : filePath instanceof URL
          ? filePath.pathname
          : Buffer.isBuffer(filePath)
            ? filePath.toString('utf8')
            : '';
      const normAbs = asPath ? path.resolve(asPath) : '';
      const isTrackedRepoFile = Boolean(normAbs && normAbs.toLowerCase().startsWith(realRepoDir + path.sep) && normAbs.toLowerCase().endsWith('.ts'));
      if (!isTrackedRepoFile) {
        return origReadFile(filePath as never, options as never);
      }
      const rel = path.relative(repoDir, normAbs).replace(/\\/g, '/');
      readPaths.push(rel);
      activeReads += 1;
      if (activeReads > peakReads) peakReads = activeReads;
      try {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        return await origReadFile(filePath as never, options as never);
      } finally {
        activeReads -= 1;
      }
    }) as typeof fs.promises.readFile);

    // 1. Full Diff Review (no `path=` query) on 45 changed files: peak concurrency MUST stay <= 4!
    const fullRes = await fetch(`${service.url}/api/files/diff?root=${rootParam}`, { headers: readHeaders });
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as {
      statusOk: boolean;
      diffOk: boolean;
      baseRef?: string;
      repositoryKey: string;
      afterSnapshotSha?: string;
      fileSnapshotShas?: Record<string, string>;
    };
    expect(fullBody.statusOk).toBe(true);
    expect(fullBody.diffOk).toBe(true);
    expect(fullBody.baseRef).toBe(headSha);
    expect(fullBody.repositoryKey).toBe(canonicalKey);
    expect(fullBody.afterSnapshotSha).toBeUndefined();
    expect(Object.keys(fullBody.fileSnapshotShas ?? {})).toHaveLength(FILE_COUNT);
    for (const [rel, sha] of expectedShas) {
      expect(fullBody.fileSnapshotShas?.[rel]).toBe(sha);
    }
    expect(readPaths).toHaveLength(FILE_COUNT);
    expect(peakReads).toBeGreaterThanOrEqual(2);
    expect(peakReads).toBeLessThanOrEqual(DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST);
    expect(DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST).toBe(4);

    // 2. Three simultaneous full GET /api/files/diff requests on 45 changed files: global peak concurrency MUST stay <= 6!
    peakReads = 0;
    activeReads = 0;
    readPaths = [];
    delayMs = 10;

    const concurrentResponses = await Promise.all([
      fetch(`${service.url}/api/files/diff?root=${rootParam}`, { headers: readHeaders }),
      fetch(`${service.url}/api/files/diff?root=${rootParam}`, { headers: readHeaders }),
      fetch(`${service.url}/api/files/diff?root=${rootParam}`, { headers: readHeaders }),
    ]);
    for (const r of concurrentResponses) {
      expect(r.status).toBe(200);
      const b = (await r.json()) as { fileSnapshotShas?: Record<string, string>; baseRef?: string; repositoryKey: string };
      expect(b.baseRef).toBe(headSha);
      expect(b.repositoryKey).toBe(canonicalKey);
      expect(Object.keys(b.fileSnapshotShas ?? {})).toHaveLength(FILE_COUNT);
    }
    expect(readPaths).toHaveLength(FILE_COUNT * 3);
    expect(peakReads).toBeGreaterThan(DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST);
    expect(peakReads).toBeLessThanOrEqual(DIFF_SNAPSHOT_MAX_CONCURRENCY_GLOBAL);
    expect(DIFF_SNAPSHOT_MAX_CONCURRENCY_GLOBAL).toBe(6);

    // 3. Single-file `path=...` query (Editor open/save) while all 45 files are dirty:
    //    MUST hash ONLY the requested file (1 read, zero fanout across the other 44 dirty files) and preserve exact contract!
    peakReads = 0;
    activeReads = 0;
    readPaths = [];
    delayMs = 0;

    const targetFile = 'src/file-07.ts';
    const singleRes = await fetch(
      `${service.url}/api/files/diff?root=${rootParam}&path=${encodeURIComponent(targetFile)}`,
      { headers: readHeaders },
    );
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as {
      statusOk: boolean;
      diffOk: boolean;
      baseRef?: string;
      repositoryKey: string;
      afterSnapshotSha?: string;
      fileSnapshotShas?: Record<string, string>;
    };
    expect(singleBody.statusOk).toBe(true);
    expect(singleBody.diffOk).toBe(true);
    expect(singleBody.baseRef).toBe(headSha);
    expect(singleBody.repositoryKey).toBe(canonicalKey);
    expect(singleBody.afterSnapshotSha).toBe(expectedShas.get(targetFile));
    expect(singleBody.fileSnapshotShas).toEqual({ [targetFile]: expectedShas.get(targetFile) });
    expect(readPaths).toEqual([targetFile]);
    expect(peakReads).toBe(1);

    // 4. Staged single-file `path=...&staged=1` preserves exact staged snapshot SHA without reading working tree files.
    const stagedContent = 'export const INITIAL_7 = 7;\nexport const STAGED_ONLY = true;\n';
    fs.writeFileSync(path.join(repoDir, targetFile), stagedContent, 'utf8');
    runGit(repoDir, ['add', targetFile]);
    fs.writeFileSync(path.join(repoDir, targetFile), 'export const DIRTY_OVERRIDE = true;\n', 'utf8');

    readPaths = [];
    const stagedRes = await fetch(
      `${service.url}/api/files/diff?root=${rootParam}&path=${encodeURIComponent(targetFile)}&staged=1`,
      { headers: readHeaders },
    );
    expect(stagedRes.status).toBe(200);
    const stagedBody = (await stagedRes.json()) as {
      baseRef?: string;
      repositoryKey: string;
      afterSnapshotSha?: string;
      fileSnapshotShas?: Record<string, string>;
    };
    expect(stagedBody.baseRef).toBe(headSha);
    expect(stagedBody.repositoryKey).toBe(canonicalKey);
    expect(stagedBody.afterSnapshotSha).toBe(sha256Text(stagedContent));
    expect(stagedBody.fileSnapshotShas).toEqual({ [targetFile]: sha256Text(stagedContent) });
    expect(readPaths).toEqual([]);

    readSpy.mockRestore();
  }, 60_000);
});

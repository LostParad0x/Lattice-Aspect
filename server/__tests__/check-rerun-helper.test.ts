import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkReceiptSchema } from '../../shared/build-identity.js';
import {
  applyRerunToTimings,
  classifyRerunOutcome,
  exportMergedWorkerLog,
  extractFailedFilesFromTimings,
  formatTimingsJson,
  MAX_AUTO_RERUN_FILES,
  mergeTimingsReports,
  parsePriorityFlag,
  unfinishedFiles,
} from '../../scripts/check-rerun-helper.mjs';
import TimingsReporter from '../../scripts/test-timings-reporter.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe('check-isolated auto-rerun helper & receipt schema', () => {
  it('extracts sorted unique failed test files and rejects traversal, absolute, or missing paths', () => {
    const root = makeTempDir('lattice-rerun-root-');
    const f1 = path.join(root, 'server', '__tests__', 'a.test.ts');
    const f2 = path.join(root, 'server', '__tests__', 'b.test.ts');
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    fs.writeFileSync(f1, 'export {};\n');
    fs.writeFileSync(f2, 'export {};\n');

    const timings = path.join(root, 'timings.json');
    fs.writeFileSync(timings, JSON.stringify({
      fileCount: 3,
      tests: 5,
      passed: 3,
      failed: 2,
      skipped: 0,
      files: [
        { file: 'server\\__tests__\\b.test.ts', state: 'failed' },
        { file: 'server/__tests__/a.test.ts', state: 'passed' },
        { file: 'server/__tests__/b.test.ts', state: 'failed' },
      ],
    }));
    const okRes = extractFailedFilesFromTimings(timings, root);
    expect(okRes.ok).toBe(true);
    expect(okRes.failedFiles).toEqual(['server/__tests__/b.test.ts']);

    // Traversal rejected
    fs.writeFileSync(timings, JSON.stringify({ files: [{ file: '../outside.test.ts', state: 'failed' }] }));
    expect(extractFailedFilesFromTimings(timings, root).ok).toBe(false);

    // Absolute path rejected
    fs.writeFileSync(timings, JSON.stringify({ files: [{ file: f1, state: 'failed' }] }));
    expect(extractFailedFilesFromTimings(timings, root).ok).toBe(false);

    // Missing file rejected
    fs.writeFileSync(timings, JSON.stringify({ files: [{ file: 'server/__tests__/ghost.test.ts', state: 'failed' }] }));
    expect(extractFailedFilesFromTimings(timings, root).ok).toBe(false);

    // Corrupt JSON rejected
    fs.writeFileSync(timings, '{not-json');
    expect(extractFailedFilesFromTimings(timings, root).ok).toBe(false);

    // Missing timings file rejected
    expect(extractFailedFilesFromTimings(path.join(root, 'absent.json'), root).ok).toBe(false);
    expect(MAX_AUTO_RERUN_FILES).toBe(50);
  });

  it('a test file that threw an uncaught error is run again although its tests passed; the runner\'s own late-worker error names no file', () => {
    const root = makeTempDir('lattice-uncaught-');
    const module = (name: string) => {
      const file = path.join(root, 'server', '__tests__', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export {};\n');
      return { moduleId: file.replace(/\\/g, '/'), diagnostic: () => ({ duration: 10 }), children: { allTests: () => [{ result: () => ({ state: 'passed' }) }] }, state: () => 'passed' };
    };
    const modules = [module('quiet.test.ts'), module('throws.test.ts')], timings = path.join(root, 'timings.json');
    const report = (errors: unknown[]) => {
      vi.stubEnv('AOS_TEST_TIMINGS', timings);
      try { const reporter = new TimingsReporter(); reporter.onInit({ config: { root } }); reporter.onTestRunEnd(modules, errors, 'failed'); } finally { vi.unstubAllEnvs(); }
      return extractFailedFilesFromTimings(timings, root);
    };
    const thrown = report([{ message: 'ReadBuffer exceeded', VITEST_TEST_PATH: modules[1]!.moduleId }]);
    expect(thrown).toMatchObject({ ok: true, failedFiles: ['server/__tests__/throws.test.ts'] });
    expect(thrown.report.files.find((f: { file: string }) => f.file.endsWith('throws.test.ts'))).toMatchObject({ state: 'failed', uncaught: true });
    expect(report([{ message: '[vitest-worker]: Timeout calling "onTaskUpdate"' }]).failedFiles).toEqual([]);
  });

  it('classifies rerun outcomes strictly: passes only when every attempted file passes with exit 0 and no watchdog stop', () => {
    const allPassed = classifyRerunOutcome({
      attempted: ['server/__tests__/a.test.ts', 'server/__tests__/b.test.ts'],
      rerunExitCode: 0,
      rerunWhy: '',
      rerunTimings: {
        failed: 0,
        files: [
          { file: 'server/__tests__/a.test.ts', state: 'passed' },
          { file: 'server\\__tests__\\b.test.ts', state: 'passed' },
        ],
      },
    });
    expect(allPassed).toEqual({
      ok: true,
      passedOnRerun: ['server/__tests__/a.test.ts', 'server/__tests__/b.test.ts'],
      stillFailed: [],
    });

    const partial = classifyRerunOutcome({
      attempted: ['server/__tests__/a.test.ts', 'server/__tests__/b.test.ts'],
      rerunExitCode: 1,
      rerunWhy: '',
      rerunTimings: {
        failed: 1,
        files: [
          { file: 'server/__tests__/a.test.ts', state: 'passed' },
          { file: 'server/__tests__/b.test.ts', state: 'failed' },
        ],
      },
    });
    expect(partial.ok).toBe(false);
    expect(partial.passedOnRerun).toEqual(['server/__tests__/a.test.ts']);
    expect(partial.stillFailed).toEqual(['server/__tests__/b.test.ts']);

    // Watchdog stop always fails even if exit code was 0
    const stopped = classifyRerunOutcome({
      attempted: ['server/__tests__/a.test.ts'],
      rerunExitCode: 0,
      rerunWhy: 'over 40 minutes',
      rerunTimings: { failed: 0, files: [{ file: 'server/__tests__/a.test.ts', state: 'passed' }] },
    });
    expect(stopped.ok).toBe(false);
    expect(stopped.stillFailed).toEqual(['server/__tests__/a.test.ts']);

    // Missing file from timings fails closed
    const missingFromReport = classifyRerunOutcome({
      attempted: ['server/__tests__/a.test.ts', 'server/__tests__/b.test.ts'],
      rerunExitCode: 0,
      rerunWhy: '',
      rerunTimings: { failed: 0, files: [{ file: 'server/__tests__/a.test.ts', state: 'passed' }] },
    });
    expect(missingFromReport.ok).toBe(false);
    expect(missingFromReport.stillFailed).toEqual(['server/__tests__/b.test.ts']);

    // Empty attempted list fails closed
    expect(classifyRerunOutcome({ attempted: [], rerunExitCode: 0, rerunWhy: '', rerunTimings: { failed: 0, files: [] } }).ok).toBe(false);
  });

  it('keeps checkReceiptSchema backward-compatible while validating optional passedOnRerun', () => {
    const base = {
      receiptVersion: 1,
      kind: 'check',
      id: 'cr-check-isolated-20261204-080000-abcdef',
      collector: 'check-isolated',
      command: 'node scripts/check-isolated.mjs',
      startedAt: '2026-12-04T08:00:00.000Z',
      endedAt: '2026-12-04T08:10:00.000Z',
      exitCode: 0,
      result: 'passed',
      source: { clean: true, commit: 'a'.repeat(40), fingerprint: 'b'.repeat(64), files: 100, capture: 'git' },
      summary: ['ok'],
    };
    expect(checkReceiptSchema.parse(base).passedOnRerun).toBeUndefined();
    const withRerun = checkReceiptSchema.parse({ ...base, passedOnRerun: ['server/__tests__/local-page-setup-sweep.test.ts'] });
    expect(withRerun.passedOnRerun).toEqual(['server/__tests__/local-page-setup-sweep.test.ts']);
  });

  it('merges two-bucket timings reports, detects overlap, and applies passing rerun timings cleanly', () => {
    const light = {
      at: '2026-12-05T17:00:00.000Z',
      reason: 'passed',
      workers: 16,
      wallSeconds: 95.5,
      workerSeconds: 20.5,
      fileCount: 2,
      tests: 10,
      passed: 10,
      failed: 0,
      skipped: 0,
      pending: 0,
      files: [
        { file: 'server/__tests__/fast-b.test.ts', seconds: 12.5, run: 10, collect: 2, setup: 0.3, prepare: 0.2, environment: 0, tests: 6, state: 'passed' },
        { file: 'server/__tests__/fast-a.test.ts', seconds: 8, run: 6, collect: 1.5, setup: 0.3, prepare: 0.2, environment: 0, tests: 4, state: 'passed' },
      ],
    };
    const heavy = {
      at: '2026-12-05T17:05:00.000Z',
      reason: 'failed',
      workers: 8,
      wallSeconds: 210.2,
      workerSeconds: 130,
      fileCount: 2,
      tests: 8,
      passed: 7,
      failed: 1,
      skipped: 0,
      pending: 0,
      files: [
        { file: 'server\\__tests__\\heavy-1.test.ts', seconds: 90, run: 85, collect: 4, setup: 0.5, prepare: 0.5, environment: 0, tests: 5, state: 'passed' },
        { file: 'server/__tests__/heavy-2.test.ts', seconds: 40, run: 38, collect: 1.5, setup: 0.3, prepare: 0.2, environment: 0, tests: 3, state: 'failed' },
      ],
    };

    const { report, overlap } = mergeTimingsReports(
      [
        { report: light, bucket: 'light', workers: 16 },
        { report: heavy, bucket: 'heavy', workers: 8 },
      ],
      { wallSeconds: 305.7, at: '2026-12-05T17:06:00.000Z' },
    );
    expect(overlap).toEqual([]);
    expect(report.workers).toBe('16/8');
    expect(report.reason).toBe('failed');
    expect(report.fileCount).toBe(4);
    expect(report.tests).toBe(18);
    expect(report.passed).toBe(17);
    expect(report.failed).toBe(1);
    expect(report.workerSeconds).toBe(150.5);
    expect(report.wallSeconds).toBe(305.7);
    expect(report.files.map((f: { file: string }) => f.file)).toEqual([
      'server/__tests__/heavy-1.test.ts',
      'server/__tests__/heavy-2.test.ts',
      'server/__tests__/fast-b.test.ts',
      'server/__tests__/fast-a.test.ts',
    ]);
    expect(report.buckets?.light.fileCount).toBe(2);
    expect(report.buckets?.heavy.workers).toBe(8);

    // Formatting round-trips cleanly.
    expect(JSON.parse(formatTimingsJson(report)).fileCount).toBe(4);

    // Overlap detection reports duplicate file across buckets.
    const dup = mergeTimingsReports([
      { report: light, bucket: 'light', workers: 16 },
      { report: { ...heavy, files: [...heavy.files, light.files[0]] }, bucket: 'heavy', workers: 8 },
    ]);
    expect(dup.overlap).toEqual(['server/__tests__/fast-b.test.ts']);

    // Applying passing rerun replaces failed file entry and zeroes failed count without mutating original.
    const updated = applyRerunToTimings(report, {
      files: [{ file: 'server/__tests__/heavy-2.test.ts', seconds: 25, run: 23, collect: 1.5, setup: 0.3, prepare: 0.2, environment: 0, tests: 3, state: 'passed' }],
    });
    expect(report.failed).toBe(1);
    expect(updated.reason).toBe('passed');
    expect(updated.failed).toBe(0);
    expect(updated.passed).toBe(18);
    expect(updated.workerSeconds).toBe(135.5);
    expect(updated.passedOnRerun).toEqual(['server/__tests__/heavy-2.test.ts']);
    const rerunEntry = updated.files.find((f: { file: string }) => f.file === 'server/__tests__/heavy-2.test.ts');
    expect(rerunEntry).toMatchObject({ state: 'passed', seconds: 25, passedOnRerun: true });
  });

  it('reads per-PID and legacy worker logs for unfinishedFiles and chronological exportMergedWorkerLog', () => {
    const dir = makeTempDir('lattice-worker-logs-');
    const lightBase = path.join(dir, 'workers-light.log');
    const heavyBase = path.join(dir, 'workers-heavy.log');

    // PID 101 finishes cleanly; PID 202 crashes mid-test; legacy single-file entry finishes cleanly.
    fs.writeFileSync(lightBase, `${JSON.stringify({ pid: 50, file: 'a.test.ts', event: 'start', at: '2026-12-05T17:00:01.000Z' })}\n${JSON.stringify({ pid: 50, file: 'a.test.ts', event: 'end', at: '2026-12-05T17:00:02.000Z' })}\n`);
    fs.writeFileSync(`${lightBase}.101`, [
      JSON.stringify({ pid: 101, file: 'b.test.ts', event: 'start', at: '2026-12-05T17:00:01.500Z' }),
      JSON.stringify({ pid: 101, file: 'b.test.ts', event: 'test', test: 'passes ok', at: '2026-12-05T17:00:01.700Z' }),
      JSON.stringify({ pid: 101, file: 'b.test.ts', event: 'end', at: '2026-12-05T17:00:02.500Z' }),
      JSON.stringify({ pid: 101, file: 'b.test.ts', event: 'exit', test: 'code 0', at: '2026-12-05T17:00:02.600Z' }),
    ].join('\n') + '\n');
    fs.writeFileSync(`${heavyBase}.202`, [
      JSON.stringify({ pid: 202, file: 'c.test.ts', event: 'start', at: '2026-12-05T17:01:00.000Z' }),
      JSON.stringify({ pid: 202, file: 'c.test.ts', event: 'test', test: 'hangs forever', at: '2026-12-05T17:01:01.000Z' }),
      JSON.stringify({ pid: 202, file: 'c.test.ts', event: 'disconnect', at: '2026-12-05T17:01:05.000Z' }),
    ].join('\n') + '\n');

    const open = unfinishedFiles([lightBase, heavyBase]);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      pid: 202,
      file: 'c.test.ts',
      test: 'hangs forever',
      testAt: '2026-12-05T17:01:01.000Z',
    });

    const mergedPath = path.join(dir, 'exported.workers.log');
    const exported = exportMergedWorkerLog([lightBase, heavyBase], mergedPath);
    expect(exported).toEqual({ written: true, lineCount: 9 });
    const lines = fs.readFileSync(mergedPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { at: string });
    for (let i = 1; i < lines.length; i += 1) {
      expect(lines[i]!.at >= lines[i - 1]!.at).toBe(true);
    }
  });

  it('parses --priority flag with strict validation and preserves non-recursive childProcess spying in temp-sandbox', () => {
    expect(parsePriorityFlag([])).toEqual({ ok: true, priority: 'below-normal' });
    expect(parsePriorityFlag(['--priority', 'normal'])).toEqual({ ok: true, priority: 'normal' });
    expect(parsePriorityFlag(['--priority=below-normal'])).toEqual({ ok: true, priority: 'below-normal' });
    expect(parsePriorityFlag(['--priority', 'high']).ok).toBe(false);
    expect(parsePriorityFlag(['--priority']).ok).toBe(false);

    // Ensure temp-sandbox's default Windows probe wrappers do not recurse when a test captures `const real = childProcess.spawnSync`.
    if (process.platform === 'win32') {
      const realSpawn = childProcess.spawnSync;
      const sys32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const stubbed = childProcess.spawnSync(path.join(sys32, 'subst.exe'), [], { encoding: 'utf8' });
      expect(stubbed.status).toBe(0);
      expect(stubbed.stdout).toBe('');
      vi.spyOn(childProcess, 'spawnSync').mockImplementation(((cmd: string, ...rest: unknown[]) => {
        return (realSpawn as (...a: unknown[]) => unknown)(cmd, ...rest);
      }) as typeof childProcess.spawnSync);
      const viaSpy = childProcess.spawnSync(path.join(sys32, 'subst.exe'), [], { encoding: 'utf8' });
      expect(viaSpy.status).toBe(0);
      vi.restoreAllMocks();
    }
  });
});

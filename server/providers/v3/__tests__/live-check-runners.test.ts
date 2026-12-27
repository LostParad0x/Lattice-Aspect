import { fixtureInventory, fixtureSetup } from './codex-inventory.js';
import { execFileSync, spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_HELP } from '../../../__tests__/fixtures/cli-help.js';
import { CODEX_MARKERS, CODEX_SENSITIVE, threadId as codexFixtureThreadId } from '../../../__tests__/codex-fixture.js';
import { loadSqlite } from '../../../agents/codex-index.js';
import { NEBULA_DENY, type AntigravityPaths } from '../../../agents/managed/antigravity-settings.js';
import {
  CODEX_FULL_ACCESS,
  CODEX_HOST_TOOL_PREFIX,
  CodexRpcError,
  type ClaudeQueryFactory,
  type ClaudeQueryHandle,
  type CodexRpcConnection,
  type CodexTransportFactory,
} from '../index.js';
import {
  APPROVAL_FLAG,
  DEFAULT_MAX_PROCESSES,
  HARD_MAX_PROCESSES,
  MARKER_FILENAME,
  TIMEOUT_EXIT_CODE,
  assertNoSecretsInReport,
  assertStrictTmpPath,
  createHardStopController,
  createMarkedTempDir,
  createProcessTracker,
  createRunDirectoryManager,
  createRunIdentity,
  createStrictPendingRequestHandler,
  createTurnBudget,
  decideExpectedPendingRequest,
  describeProviderStoreArtifact,
  encodeClaudeProjectDirName,
  evaluateTitleSyncEvidence,
  executeProtectedLiveRun,
  extractRequestPathTargets,
  findSecretPatterns,
  generateFreshRunDir,
  inspectCodexIndexThreadsForProject,
  killPidTree,
  openLiveContext,
  parseLiveCheckArgs,
  readRunMarker,
  renameAndCaptureDriverResult,
  safeRemoveCreatedDir,
  selectRefusalDecision,
  sendAndWait,
  stripInheritedClaudeAnthropicEnv,
} from '../../../../scripts/live-checks/live-check-harness.mjs';
import {
  buildCodexPendingRequestPolicy,
  evaluateCodexCancelEvidence,
  evaluateCodexIndexEvidence,
  executeCheckCodex,
  parseArgs as parseCodexArgs,
} from '../../../../scripts/live-checks/check-codex.mjs';
import {
  buildClaudeEditApprovalPolicy,
  buildClaudeRefuseAllPolicy,
  evaluateClaudeApprovalEvidence,
  evaluateFileEditOnDisk,
  executeCheckClaude,
  parseArgs as parseClaudeArgs,
} from '../../../../scripts/live-checks/check-claude.mjs';
import {
  DRIVER_SCOPE as AGY_DRIVER_SCOPE,
  buildAgyPendingRequestPolicy,
  evaluateSettingsHashUnchanged,
  executeCheckAgyPerTurn,
  parseArgs as parseAgyArgs,
} from '../../../../scripts/live-checks/check-agy-perturn.mjs';
import {
  HONEST_SCOPE as INHOST_HONEST_SCOPE,
  buildInHostQuestionPolicy,
  buildInHostRefuseAllPolicy,
  buildInHostVaultApprovalPolicy,
  evaluateInHostToolsEvidence,
  executeCheckInHostTools,
  extractRecordedToolNames,
  parseArgs as parseInHostArgs,
} from '../../../../scripts/live-checks/check-inhost-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts', 'live-checks');
const DOCS_DIR = path.join(REPO_ROOT, 'docs', 'native-architecture', 'provider-v3');

const cleanupAfterTest: Array<{ path: string; isJunction?: boolean }> = [];

function registerTempCleanup(target: string, isJunction = false): string {
  cleanupAfterTest.push({ path: target, isJunction });
  return target;
}

function makeFreshNonExistentTmpPath(prefix: string): string {
  return path.join(
    fs.realpathSync(os.tmpdir()),
    `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
  );
}

afterEach(() => {
  while (cleanupAfterTest.length > 0) {
    const item = cleanupAfterTest.pop()!;
    try {
      if (item.isJunction) {
        if (fs.existsSync(item.path)) {
          if (process.platform === 'win32') fs.rmdirSync(item.path);
          else fs.unlinkSync(item.path);
        }
      } else {
        fs.rmSync(item.path, { recursive: true, force: true });
      }
    } catch {
      // ignore already-removed test paths
    }
  }
});

describe('Live-Check Harness — Safe Temp-Only Folders & Run Markers', () => {
  it('refuses real vault path, C:\\Dev, homedir, repo root, provider stores, filesystem root, and os.tmpdir() itself', () => {
    const realVault = 'C:\\Dev\\Robin-Context\\Robin-Context';
    const vaultExistedBefore = fs.existsSync(realVault);
    const vaultMtimeBefore = vaultExistedBefore ? fs.statSync(realVault).mtimeMs : null;

    const forbidden = [
      realVault,
      'C:\\Dev',
      os.homedir(),
      REPO_ROOT,
      path.join(REPO_ROOT, 'scripts', 'live-checks'),
      os.tmpdir(),
      path.resolve(os.tmpdir(), '.'),
      path.parse(os.tmpdir()).root,
      path.join(os.homedir(), '.codex', 'live-check'),
      path.join(os.homedir(), '.claude', 'live-check'),
      path.join(os.homedir(), '.gemini', 'live-check'),
      path.join(os.tmpdir(), '..', 'escaped-live-check-folder'),
    ];

    for (const candidate of forbidden) {
      let caught: any = null;
      try {
        assertStrictTmpPath(candidate, { label: '--workdir' });
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected refusal for '${candidate}'`).toBeInstanceOf(Error);
      expect(caught.code, `expected PATH_OUTSIDE_TMPDIR for '${candidate}'`).toBe('PATH_OUTSIDE_TMPDIR');
    }

    // Confirm real vault was never touched or altered.
    expect(fs.existsSync(realVault)).toBe(vaultExistedBefore);
    if (vaultExistedBefore) {
      expect(fs.statSync(realVault).mtimeMs).toBe(vaultMtimeBefore);
    }
  });

  it('refuses invalid empty and NUL-byte paths', () => {
    expect(() => assertStrictTmpPath('', { label: '--workdir' })).toThrow(/non-empty/);
    expect(() => assertStrictTmpPath('   ', { label: '--project' })).toThrow(/non-empty/);
    expect(() => assertStrictTmpPath(`${os.tmpdir()}\\bad\0dir`, { label: '--scratch-vault' })).toThrow(/NUL/);
  });

  it('refuses symlinks/junctions inside os.tmpdir() that escape outside os.tmpdir()', () => {
    const container = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-lc-link-test-')));
    const linkPath = registerTempCleanup(path.join(container, 'escape-link'), true);
    const targetOutside = REPO_ROOT;

    fs.symlinkSync(targetOutside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    // Direct link target must be refused.
    expect(() => assertStrictTmpPath(linkPath, { label: '--workdir' })).toThrow(/symbolic link|junction|strictly inside/i);

    // Nested non-existent child traversing through the escaping junction must also be refused.
    const nested = path.join(linkPath, 'child-folder', 'data');
    let caught: any = null;
    try {
      assertStrictTmpPath(nested, { label: '--scratch-vault' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe('PATH_OUTSIDE_TMPDIR');
  });

  it('refuses a pre-existing temp directory WITHOUT a marker file and NEVER deletes or modifies it', () => {
    const preExisting = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-lc-unmarked-')));
    const sentinel = path.join(preExisting, 'keep-me.txt');
    fs.writeFileSync(sentinel, 'do-not-delete\n', 'utf8');

    const createdDirs = new Set<string>();
    let createErr: any = null;
    try {
      createMarkedTempDir(preExisting, {
        runId: 'run-alpha',
        script: 'check-inhost-tools.mjs',
        role: 'scratch-vault',
        createdDirs,
        label: '--scratch-vault',
      });
    } catch (err) {
      createErr = err;
    }
    expect(createErr?.code).toBe('UNMARKED_EXISTING_DIR');
    expect(fs.existsSync(path.join(preExisting, MARKER_FILENAME))).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('do-not-delete\n');
    expect(createdDirs.size).toBe(0);

    // Even if someone attempted safeRemoveCreatedDir on it, refuse cleanly.
    let delErr: any = null;
    try {
      safeRemoveCreatedDir(preExisting, { runId: 'run-alpha', createdDirs });
    } catch (err) {
      delErr = err;
    }
    expect(delErr?.code).toBe('DIR_NOT_OWNED_BY_RUN');
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  it('refuses to delete a temp directory whose marker file is missing or has a WRONG runId', () => {
    const dir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-wrong-marker'));
    const createdDirs = new Set<string>();
    const created = createMarkedTempDir(dir, {
      runId: 'run-expected',
      script: 'check-codex.mjs',
      role: 'workdir',
      createdDirs,
    });
    const sentinel = path.join(created, 'precious.txt');
    fs.writeFileSync(sentinel, 'safe', 'utf8');

    // Overwrite marker with a different runId -> must REFUSE delete and keep contents!
    fs.writeFileSync(
      path.join(created, MARKER_FILENAME),
      JSON.stringify({ version: 1, runId: 'run-SOMEONE-ELSE', createdAt: new Date().toISOString() }),
      'utf8',
    );
    let wrongErr: any = null;
    try {
      safeRemoveCreatedDir(created, { runId: 'run-expected', createdDirs });
    } catch (err) {
      wrongErr = err;
    }
    expect(wrongErr?.code).toBe('INVALID_OR_MISSING_MARKER');
    expect(fs.existsSync(sentinel)).toBe(true);

    // Remove marker altogether -> must ALSO refuse delete and keep contents!
    fs.unlinkSync(path.join(created, MARKER_FILENAME));
    let missingErr: any = null;
    try {
      safeRemoveCreatedDir(created, { runId: 'run-expected', createdDirs });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr?.code).toBe('INVALID_OR_MISSING_MARKER');
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  it('creates a marked temp directory, supports same-run reopen, rejects cross-run reopen, and deletes cleanly when verified', () => {
    const dir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-valid'));
    const mgr = createRunDirectoryManager({ runId: 'run-1234', script: 'check-codex.mjs' });
    const created = mgr.createDir(dir, 'workdir');

    const marker = readRunMarker(created);
    expect(marker).not.toBeNull();
    expect(marker.runId).toBe('run-1234');
    expect(marker.script).toBe('check-codex.mjs');
    expect(marker.role).toBe('workdir');
    expect(marker.pid).toBe(process.pid);

    // Same-run Boot 2 reopen is allowed when allowExistingMatchingRun is true.
    expect(mgr.createDir(dir, 'workdir', { allowExistingMatchingRun: true })).toBe(created);

    // Without allowExistingMatchingRun, even same run refuses duplicate create.
    expect(() => mgr.createDir(dir, 'workdir')).toThrow(/Refused existing/);

    // Different runId manager refuses even with allowExistingMatchingRun.
    const otherMgr = createRunDirectoryManager({ runId: 'run-other', script: 'check-codex.mjs' });
    expect(() => otherMgr.createDir(dir, 'workdir', { allowExistingMatchingRun: true })).toThrow(/different runId/);

    // Cleanly removes verified directory.
    const res = mgr.removeDir(created);
    expect(res.removed).toBe(true);
    expect(fs.existsSync(created)).toBe(false);
  });

  it('CLI --dry-run refuses real vault paths immediately with exit 1 without touching them', () => {
    const script = path.join(SCRIPTS_DIR, 'check-inhost-tools.mjs');
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [script, '--dry-run', '--scratch-vault', 'C:\\Dev\\Robin-Context\\Robin-Context'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      status = err.status ?? 0;
      stderr = String(err.stderr ?? '');
    }
    expect(status).toBe(1);
    expect(stderr).toMatch(/strictly inside os\.tmpdir/i);
  });
});

describe('Live-Check Harness — True Hard Stop & Explicit Process Cap', () => {
  it('forces termination, kills tracked PID trees, runs sync cleanup, and calls exit(124) promptly when close() hangs forever', async () => {
    const killedPids: number[] = [];
    const exitCodes: number[] = [];
    const lines: string[] = [];
    let cleanedSync = false;
    let closeCalled = false;

    const startedAt = Date.now();
    const hardStop = createHardStopController({
      timeoutMs: 30,
      graceMs: 40,
      checkId: 'LIVE-CHECK-TEST',
      getCloseFn: () => () => {
        closeCalled = true;
        return new Promise(() => {
          // Intentionally hangs forever to prove hard stop never waits on close()!
        });
      },
      getTrackedPids: () => [41001, 41002],
      killPidTreeFn: (pid: number) => {
        killedPids.push(pid);
        return { pid, attempted: true, ok: true };
      },
      onSyncCleanup: () => {
        cleanedSync = true;
      },
      exitFn: (code: number) => {
        exitCodes.push(code);
      },
      writeLineFn: (line: string) => {
        lines.push(line);
      },
    });

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (exitCodes.length > 0 || Date.now() - startedAt > 2_000) {
          clearInterval(poll);
          resolve();
        }
      }, 15);
    });
    hardStop.disarm();

    const elapsed = Date.now() - startedAt;
    expect(closeCalled).toBe(true);
    expect(elapsed).toBeLessThan(1_500);
    expect(hardStop.isTriggered()).toBe(true);
    expect(hardStop.isFinalized()).toBe(true);
    expect(killedPids).toEqual([41001, 41002]);
    expect(cleanedSync).toBe(true);
    expect(exitCodes).toEqual([TIMEOUT_EXIT_CODE]);
    expect(TIMEOUT_EXIT_CODE).toBe(124);

    expect(lines).toHaveLength(1);
    const parsedLine = JSON.parse(lines[0]);
    expect(parsedLine.event).toBe('hard_timeout');
    expect(parsedLine.check).toBe('LIVE-CHECK-TEST');
    expect(parsedLine.exitCode).toBe(124);
    expect(parsedLine.trackedPids).toEqual([41001, 41002]);
  });

  it('never kills by image name (Rule 5) and ignores self/invalid PIDs', () => {
    expect(killPidTree(process.pid).attempted).toBe(false);
    expect(killPidTree(0).attempted).toBe(false);
    expect(killPidTree(-5).attempted).toBe(false);
    expect(killPidTree(1.5).attempted).toBe(false);

    const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'live-check-harness.mjs'), 'utf8');
    expect(src).toContain("'/PID'");
    expect(src).toContain("'/T'");
    expect(src).toContain("'/F'");
    expect(src).not.toMatch(/taskkill[^;]*\/IM/i);
  });

  it('enforces explicit process cap with PROCESS_CAP_EXCEEDED across registerSpawnedPid, recordSpawnStart, and ChildProcess spawn hook', async () => {
    expect(DEFAULT_MAX_PROCESSES).toBe(8);
    expect(HARD_MAX_PROCESSES).toBe(16);
    expect(() => createProcessTracker({ maxProcesses: 0 })).toThrow(/INVALID_MAX_PROCESSES|between 1 and/i);
    expect(() => createProcessTracker({ maxProcesses: HARD_MAX_PROCESSES + 1 })).toThrow(/between 1 and/i);

    const killedOverflow: number[] = [];
    const tracker = createProcessTracker({
      maxProcesses: 2,
      killPidTreeFn: (pid: number) => {
        killedOverflow.push(pid);
        return { pid, attempted: true, ok: true };
      },
    });
    tracker.registerSpawnedPid(50001, { command: 'fake-1' });
    tracker.unregisterPid(50001); // exiting does NOT reset monotonic startedCount!
    tracker.registerSpawnedPid(50002, { command: 'fake-2' });

    let capErr: any = null;
    try {
      tracker.registerSpawnedPid(50003, { command: 'fake-3' });
    } catch (err) {
      capErr = err;
    }
    expect(capErr?.code).toBe('PROCESS_CAP_EXCEEDED');
    expect(killedOverflow).toEqual([50003]);
    expect(tracker.getStats().processesStarted).toBe(2);

    // Exercise live ChildProcess.prototype.spawn hook with a harmless node exit-0 subprocess (ZERO provider CLIs).
    const hookTracker = createProcessTracker({ maxProcesses: 1 });
    const hook = hookTracker.installSpawnHook();
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
        child.once('exit', () => resolve());
        child.once('error', reject);
      });
      expect(hookTracker.getStats().processesStarted).toBe(1);

      let hookCapErr: any = null;
      try {
        spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
      } catch (err) {
        hookCapErr = err;
      }
      expect(hookCapErr?.code).toBe('PROCESS_CAP_EXCEEDED');
      expect(hookTracker.getStats().processesStarted).toBe(1);
    } finally {
      hook.restore();
    }
  });

  it('parses --timeout-ms, --hard-timeout-ms, --hard-timeout-s and rejects --max-processes above hard ceiling', () => {
    expect(parseLiveCheckArgs(['--timeout-ms', '90000']).hardTimeoutMs).toBe(90_000);
    expect(parseLiveCheckArgs(['--hard-timeout-ms', '75000']).hardTimeoutMs).toBe(75_000);
    expect(parseLiveCheckArgs(['--hard-timeout-s', '120']).hardTimeoutMs).toBe(120_000);
    expect(parseLiveCheckArgs(['--max-processes', '4']).maxProcesses).toBe(4);
    expect(() => parseLiveCheckArgs(['--max-processes', '17'])).toThrow(/between 1 and 16/);
    expect(() => parseLiveCheckArgs(['--max-turns', '99'], { maxTurnsCap: 6 })).toThrow(/between 1 and 6/);
  });
});

describe('Live-Check Harness — Cleanup on Failure & Fresh Folder/Keys Every Run', () => {
  it('cleans up all marker-verified created folders on PASS as well as on FAILURE (thrown error)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 1. PASS case
      const passWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-pass'));
      const passVault = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-pass-vault'));
      const passOpts = parseLiveCheckArgs(['--workdir', passWorkdir, '--scratch-vault', passVault], { checkSlug: 'test' });
      const { receipt } = await executeProtectedLiveRun({
        checkId: 'LIVE-CHECK-TEST',
        checkSlug: 'test',
        scriptRelPath: 'scripts/live-checks/test.mjs',
        codewordPrefix: 'TEST',
        opts: passOpts,
        body: async ({ dirManager, workdir, scratchVault }) => {
          dirManager.createDir(workdir, 'workdir');
          dirManager.createDir(path.join(workdir, 'data'), 'data');
          dirManager.createDir(scratchVault, 'scratch-vault');
          return { ok: true };
        },
      });
      expect(receipt.status).toBe('PASS');
      expect(receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(passWorkdir)).toBe(false);
      expect(fs.existsSync(passVault)).toBe(false);

      // 2. FAIL case (throws after creating folders & files)
      const failWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-fail'));
      const failVault = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-fail-vault'));
      const failOpts = parseLiveCheckArgs(['--workdir', failWorkdir, '--scratch-vault', failVault], { checkSlug: 'test' });
      await expect(executeProtectedLiveRun({
        checkId: 'LIVE-CHECK-TEST',
        checkSlug: 'test',
        scriptRelPath: 'scripts/live-checks/test.mjs',
        codewordPrefix: 'TEST',
        opts: failOpts,
        body: async ({ dirManager, workdir, scratchVault }) => {
          const w = dirManager.createDir(workdir, 'workdir');
          const d = dirManager.createDir(path.join(w, 'data'), 'data');
          const v = dirManager.createDir(scratchVault, 'scratch-vault');
          fs.writeFileSync(path.join(d, 'state.json'), '{}', 'utf8');
          fs.writeFileSync(path.join(v, 'note.md'), 'temp', 'utf8');
          throw new Error('Simulated turn failure mid-run');
        },
      })).rejects.toThrow('Simulated turn failure mid-run');

      expect(fs.existsSync(failWorkdir)).toBe(false);
      expect(fs.existsSync(failVault)).toBe(false);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('refuses a pre-existing unmarked directory inside executeProtectedLiveRun before invoking body or creating siblings', async () => {
    const existingVault = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-lc-preexist-vault-')));
    const sentinel = path.join(existingVault, 'note.md');
    fs.writeFileSync(sentinel, 'owner-note', 'utf8');
    const freshWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc-should-not-create'));
    const opts = parseLiveCheckArgs(['--workdir', freshWorkdir, '--scratch-vault', existingVault], { checkSlug: 'test' });

    let bodyCalled = false;
    await expect(executeProtectedLiveRun({
      checkId: 'LIVE-CHECK-TEST',
      checkSlug: 'test',
      scriptRelPath: 'scripts/live-checks/test.mjs',
      codewordPrefix: 'TEST',
      opts,
      body: async () => {
        bodyCalled = true;
        return {};
      },
    })).rejects.toMatchObject({ code: 'UNMARKED_EXISTING_DIR' });

    expect(bodyCalled).toBe(false);
    expect(fs.existsSync(freshWorkdir)).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('owner-note');
  });

  it('generates distinct fresh folders, runIds, idempotency keys, codewords, session titles, and ephemeral keys on every run', () => {
    const dir1 = generateFreshRunDir('codex');
    const dir2 = generateFreshRunDir('codex');
    expect(dir1).not.toBe(dir2);
    expect(path.basename(dir1)).toMatch(/^lattice-live-codex-\d{8}T\d{6}Z-[0-9a-f]{12}$/);
    expect(path.basename(dir2)).toMatch(/^lattice-live-codex-\d{8}T\d{6}Z-[0-9a-f]{12}$/);

    const id1 = createRunIdentity('codex', 'COBALT');
    const id2 = createRunIdentity('codex', 'COBALT');
    expect(id1.runId).not.toBe(id2.runId);
    expect(id1.keyPrefix).not.toBe(id2.keyPrefix);
    expect(id1.codeword).not.toBe(id2.codeword);
    expect(id1.sessionTitleSuffix).not.toBe(id2.sessionTitleSuffix);
    expect(id1.ephemeralKey).not.toBe(id2.ephemeralKey);
    expect(id1.makeKey('turn-1')).not.toBe(id2.makeKey('turn-1'));
    expect(id1.makeKey('turn-1')).not.toBe(id1.makeKey('turn-1'));
  });
});

describe('Live-Check Evidence Evaluators (PASS Only From Hard Evidence)', () => {
  it('Check 1 evaluateCodexCancelEvidence requires active running state, cancel requested, interrupted/cancelled settlement, AND facade cancel evidence', () => {
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'interrupted',
      cancelsDelta: 1,
    }).ok).toBe(true);

    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'cancelled',
      cancelsDelta: 1,
    }).ok).toBe(true);

    // Must FAIL on 'finished' even if a cancel diagnostic event was logged (never merely !== 'unknown'!).
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'finished',
      cancelsDelta: 1,
      turnEvents: [{ kind: 'diagnostic', text: 'cancel requested after turn nearly finished' }],
    }).ok).toBe(false);

    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'finished',
      cancelsDelta: 1,
    }).ok).toBe(false);

    // Must FAIL on 'failed' or 'unknown'.
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'failed',
      cancelsDelta: 1,
    }).ok).toBe(false);
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'unknown',
      cancelsDelta: 1,
    }).ok).toBe(false);

    // Must FAIL if turn was never observed running before cancel.
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: false,
      cancelRequested: true,
      finalExecution: 'interrupted',
      cancelsDelta: 1,
    }).ok).toBe(false);

    // Must FAIL if cancel was not requested.
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: false,
      finalExecution: 'interrupted',
      cancelsDelta: 1,
    }).ok).toBe(false);

    // Must FAIL if facade cancel counter did not increment.
    expect(evaluateCodexCancelEvidence({
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: 'interrupted',
      cancelsDelta: 0,
    }).ok).toBe(false);
  });

  it('Check 1 & 2 evaluateTitleSyncEvidence reports strictly from driver renameResult (never pre-driver counters)', async () => {
    // Synced === true passes
    const synced = evaluateTitleSyncEvidence({
      requestedTitle: 'New Title',
      localTitle: 'New Title',
      renameResult: { synced: true, title: 'New Title' },
      requireNativeSync: true,
    });
    expect(synced.ok).toBe(true);
    expect(synced.titleSynced).toBe(true);

    // Synced === false fails when native sync required and honestly reports titleSynced: false
    const unsynced = evaluateTitleSyncEvidence({
      requestedTitle: 'New Title',
      localTitle: 'New Title',
      renameResult: { synced: false, title: 'New Title' },
      requireNativeSync: true,
    });
    expect(unsynced.ok).toBe(false);
    expect(unsynced.titleSynced).toBe(false);
    expect(unsynced.reason).toMatch(/synced === false/i);

    // Claude mode (requireNativeSync: false): reports titleSynced: false honestly while accepting local update
    const claudeHonest = evaluateTitleSyncEvidence({
      requestedTitle: 'Claude Title',
      localTitle: 'Claude Title',
      renameResult: { synced: false, title: 'Claude Title' },
      requireNativeSync: false,
      unsupportedReason: 'ClaudeV3Driver sets nativeTitleSync=false.',
    });
    expect(claudeHonest.ok).toBe(true);
    expect(claudeHonest.titleSynced).toBe(false);
    expect(claudeHonest.localTitleUpdated).toBe(true);

    // Missing renameResult fails even if localTitle updated
    expect(evaluateTitleSyncEvidence({
      requestedTitle: 'New Title',
      localTitle: 'New Title',
      renameResult: null,
      requireNativeSync: true,
    }).ok).toBe(false);

    // renameAndCaptureDriverResult captures driver return value even when ManagedSessions.rename discards it
    let facadeRenames = 0;
    const facade = {
      async renameConversation(_id: string, title: string) {
        facadeRenames += 1; // increments BEFORE driver, like real facade.ts:1426
        return { synced: false, title };
      },
    };
    const origFn = facade.renameConversation;
    const managed = {
      async rename(id: string, title: string) {
        await facade.renameConversation(id, title);
        return { id, title }; // discards { synced } like real service.ts:2207
      },
    };
    const captured = await renameAndCaptureDriverResult(managed, facade, 's1', 'Renamed');
    expect(facadeRenames).toBe(1);
    expect(captured.renameResult).toEqual({ synced: false, title: 'Renamed' });
    expect(evaluateTitleSyncEvidence({
      requestedTitle: 'Renamed',
      localTitle: captured.session?.title,
      renameResult: captured.renameResult,
      requireNativeSync: true,
    }).titleSynced).toBe(false);
    expect(typeof facade.renameConversation).toBe('function');
    expect(facade.renameConversation).not.toBe(origFn); // bound original restored; verify no leak on second call
    await facade.renameConversation('s1', 'Second');
    expect(facadeRenames).toBe(2);
  });

  it('Check 2 evaluateClaudeApprovalEvidence fails when zero approvals asked or answered', () => {
    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 1,
      approvalAnsweredCount: 1,
      facadeControlsDelta: 1,
    }).ok).toBe(true);

    // Previously passed when zero approvals were asked!
    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 0,
      approvalAnsweredCount: 0,
      facadeControlsDelta: 0,
    }).ok).toBe(false);

    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 1,
      approvalAnsweredCount: 0,
      facadeControlsDelta: 0,
    }).ok).toBe(false);

    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 1,
      approvalAnsweredCount: 2,
      facadeControlsDelta: 2,
    }).ok).toBe(false);

    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 1,
      approvalAnsweredCount: 1,
      facadeControlsDelta: 0,
    }).ok).toBe(false);
  });

  it('Check 2 evaluateFileEditOnDisk verifies actual disk content change', () => {
    const dir = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-lc-file-edit-')));
    const target = path.join(dir, 'sample.txt');

    // Missing file fails
    expect(evaluateFileEditOnDisk({
      filePath: target,
      expectedSubstring: 'line 2: checked abc',
      contentBefore: 'line 1: initial\n',
    }).ok).toBe(false);

    // Unedited file fails
    fs.writeFileSync(target, 'line 1: initial\n', 'utf8');
    expect(evaluateFileEditOnDisk({
      filePath: target,
      expectedSubstring: 'line 2: checked abc',
      contentBefore: 'line 1: initial\n',
    }).ok).toBe(false);

    // Pre-existing expected string before turn fails (not proven edited during turn)
    fs.writeFileSync(target, 'line 1: initial\nline 2: checked abc\n', 'utf8');
    expect(evaluateFileEditOnDisk({
      filePath: target,
      expectedSubstring: 'line 2: checked abc',
      contentBefore: 'line 1: initial\nline 2: checked abc\n',
    }).ok).toBe(false);

    // Real edit passes
    const okRes = evaluateFileEditOnDisk({
      filePath: target,
      expectedSubstring: 'line 2: checked abc',
      contentBefore: 'line 1: initial\n',
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.exists).toBe(true);
    expect(okRes.matched).toBe(true);
    expect(okRes.changed).toBe(true);
  });

  it.skip('Check 3 is renamed to check-agy-perturn.mjs and states honestly ACP is NOT checked', () => {
    expect(fs.existsSync(path.join(SCRIPTS_DIR, 'check-agy-acp.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(SCRIPTS_DIR, 'check-agy-perturn.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(DOCS_DIR, 'LIVE-CHECK-3-AGY-ACP.md'))).toBe(false);
    expect(fs.existsSync(path.join(DOCS_DIR, 'LIVE-CHECK-3-AGY-PERTURN.md'))).toBe(true);

    expect(AGY_DRIVER_SCOPE.driverMode).toBe('antigravity-perturn');
    expect(AGY_DRIVER_SCOPE.acpChecked).toBe(false);
    expect(AGY_DRIVER_SCOPE.agyAcpLiveVerified).toBe(false);

    expect(evaluateSettingsHashUnchanged({ hashBefore: 'aaa', hashAfter: 'aaa' }).ok).toBe(true);
    expect(evaluateSettingsHashUnchanged({ hashBefore: null, hashAfter: null }).ok).toBe(true);
    expect(evaluateSettingsHashUnchanged({ hashBefore: 'aaa', hashAfter: 'bbb' }).ok).toBe(false);
  });

  it('Check 4 evaluateInHostToolsEvidence passes ONLY from recorded tool calls — NEVER from assistant reply text', () => {
    expect(INHOST_HONEST_SCOPE.inProcessOnly).toBe(true);
    expect(INHOST_HONEST_SCOPE.runtimeHostOutOfProcessChecked).toBe(false);
    expect(INHOST_HONEST_SCOPE.cannotProve.join(' ')).toContain('lattice-runtime-host');

    // Assistant prose claiming it called vault_read and show_question MUST FAIL!
    const fakeProseOnly = evaluateInHostToolsEvidence({
      vaultTurn: {
        text: 'I used vault_list and vault_read and found SCRATCH_VAULT_TOKEN_901',
        action: { id: 'a1' },
        events: [{ kind: 'text', text: 'I called vault_read and vault_list' }],
      },
      questionTurn: {
        text: 'I called show_question and you answered Blue.',
        action: { id: 'a2' },
        events: [{ kind: 'text', text: 'show_question("Pick a color")' }],
      },
    });
    expect(fakeProseOnly.ok).toBe(false);
    expect(fakeProseOnly.vaultToolCalled).toBe(false);
    expect(fakeProseOnly.showQuestionCalled).toBe(false);
    expect(extractRecordedToolNames({ events: [{ kind: 'text', text: 'vault_read show_question' }] })).toEqual([]);

    // Only vault_read called -> MUST FAIL!
    expect(evaluateInHostToolsEvidence({
      vaultTurn: { events: [{ kind: 'tool', text: 'vault_read', detail: { tool: 'vault_read', phase: 'completed' } }] },
      questionTurn: { events: [{ kind: 'text', text: 'Blue!' }] },
    }).ok).toBe(false);

    // Only show_question called -> MUST FAIL!
    expect(evaluateInHostToolsEvidence({
      vaultTurn: { events: [{ kind: 'tool', text: 'read_file', detail: { tool: 'read_file' } }] },
      questionTurn: { events: [{ kind: 'tool', text: 'show_question', detail: { tool: 'show_question' } }] },
    }).ok).toBe(false);

    // Both called via ManagedEvent tool entries (including MCP-namespaced names) -> PASSES!
    const fromEvents = evaluateInHostToolsEvidence({
      vaultTurn: {
        events: [{ kind: 'tool', text: 'mcp__lattice__vault_read', detail: { tool: 'mcp__lattice__vault_read', phase: 'completed' } }],
      },
      questionTurn: {
        events: [{ kind: 'tool', text: 'mcp__lattice__show_question', detail: { tool: 'mcp__lattice__show_question', phase: 'completed' } }],
      },
    });
    expect(fromEvents.ok).toBe(true);
    expect(fromEvents.vaultToolCalled).toBe(true);
    expect(fromEvents.showQuestionCalled).toBe(true);

    // Both called via action.tools -> PASSES!
    const fromActionTools = evaluateInHostToolsEvidence({
      vaultTurn: { action: { tools: [{ name: 'vault_list' }] }, events: [] },
      questionTurn: { action: { tools: ['show_question'] }, events: [] },
    });
    expect(fromActionTools.ok).toBe(true);
  });
});

describe('Live-Check Harness — Real --max-turns Hard Cap & Secret-Pattern Scan', () => {
  it('enforces --max-turns BEFORE dispatching and does not double-count wrapped managed.send inside sendAndWait', async () => {
    const budget = createTurnBudget(2);
    let dispatched = 0;
    const managed = {
      async send(_sessionId: string, payload: { idempotencyKey: string }) {
        dispatched += 1;
        return { id: `act-${dispatched}`, key: payload.idempotencyKey, delivery: 'acknowledged', handledBy: 'provider-v3' };
      },
      snapshot() {
        return {
          cursor: 0,
          session: { execution: 'finished', binding: { nativeId: 'nat-1' } },
          requests: [],
          actions: [
            { id: 'act-1', delivery: 'acknowledged', handledBy: 'provider-v3' },
            { id: 'act-2', delivery: 'acknowledged', handledBy: 'provider-v3' },
            { id: 'act-3', delivery: 'acknowledged', handledBy: 'provider-v3' },
          ],
          events: [{ seq: 1, kind: 'text', text: 'ok' }],
        };
      },
      async interrupt() {},
    };
    budget.wrapManagedSend(managed);

    await sendAndWait(managed, 's1', { idempotencyKey: 't1', text: 'one', turnBudget: budget });
    await sendAndWait(managed, 's1', { idempotencyKey: 't2', text: 'two', turnBudget: budget });
    expect(dispatched).toBe(2);
    expect(budget.getStats()).toEqual({ maxTurns: 2, turnsUsed: 2, remaining: 0 });

    // 3rd turn MUST throw MAX_TURNS_EXCEEDED BEFORE dispatching!
    let caught: any = null;
    try {
      await sendAndWait(managed, 's1', { idempotencyKey: 't3', text: 'three', timeoutMs: 1_000, turnBudget: budget });
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).toBe('MAX_TURNS_EXCEEDED');
    expect(dispatched).toBe(2);
  });

  it('assertNoSecretsInReport allows clean receipts and blocks leaked secret patterns without echoing secret values', () => {
    const clean = { check: 'LIVE-CHECK-1-CODEX', status: 'PASS', codexThreadId: 'thr_01abc', codeword: 'COBALT_A1B2C3' };
    const ok = assertNoSecretsInReport(clean);
    expect(ok.ok).toBe(true);
    expect(ok.patternsChecked).toBeGreaterThanOrEqual(10);

    const syntheticSecrets = [
      { id: 'anthropic-api-key', val: `sk-ant-${'a'.repeat(24)}` },
      { id: 'openai-project-key', val: `sk-proj-${'b'.repeat(24)}` },
      { id: 'google-api-key', val: `AIza${'C'.repeat(35)}` },
      { id: 'github-classic-token', val: `ghp_${'d'.repeat(24)}` },
      { id: 'aws-access-key-id', val: `AKIA${'E'.repeat(16)}` },
      { id: 'huggingface-token', val: `hf_${'f'.repeat(24)}` },
      { id: 'jwt-token', val: `eyJ${'a'.repeat(12)}.eyJ${'b'.repeat(12)}.${'c'.repeat(12)}` },
      { id: 'bearer-token', val: `Bearer ${'g'.repeat(28)}` },
      { id: 'private-key-pem', val: '-----BEGIN RSA PRIVATE KEY-----' },
    ];

    for (const s of syntheticSecrets) {
      let err: any = null;
      try {
        assertNoSecretsInReport({ note: s.val });
      } catch (e) {
        err = e;
      }
      expect(err?.code, `expected block for ${s.id}`).toBe('SECRET_DETECTED_IN_REPORT');
      expect(String(err.message)).toContain(s.id);
      expect(String(err.message)).not.toContain(s.val);
    }

    // Also blocks sensitive JSON field values and forbiddenLiterals (internal ephemeral key)
    expect(findSecretPatterns({ apiKey: 'secret-value-123456' }).map((h: any) => h.id)).toContain('sensitive-json-field');
    const internalKey = 'deadbeefcafebabe0123456789abcdef';
    expect(() => assertNoSecretsInReport({ leaked: internalKey }, { forbiddenLiterals: [internalKey] }))
      .toThrow(/SECRET_DETECTED_IN_REPORT/);
  });
});

describe('Live-Check Runners — Direct CLI Gate, --dry-run, and --check-wiring (Zero Live CLIs)', () => {
  const runners = [
    { file: 'check-codex.mjs', checkId: 'LIVE-CHECK-1-CODEX' },
    { file: 'check-claude.mjs', checkId: 'LIVE-CHECK-2-CLAUDE' },
    { file: 'check-agy-perturn.mjs', checkId: 'LIVE-CHECK-3-AGY-PERTURN' },
    { file: 'check-inhost-tools.mjs', checkId: 'LIVE-CHECK-4-INHOST-TOOLS' },
  ];

  for (const r of runners) {
    it(`${r.file}: exits 2 without approval flag, passes --dry-run with fresh unique workdir & maxProcesses, and passes --check-wiring with zero CLI spawns`, () => {
      const scriptPath = path.join(SCRIPTS_DIR, r.file);

      // 1. Plain node without flag -> exit 2 (Rule 2)
      let refusedCode = 0;
      let stderr = '';
      try {
        execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err: any) {
        refusedCode = err.status ?? 1;
        stderr = String(err.stderr ?? '');
      }
      expect(refusedCode).toBe(2);
      expect(stderr).toContain(APPROVAL_FLAG);

      // 2. Plain node --dry-run twice -> exit 0, distinct fresh folders under os.tmpdir()
      const dry1 = JSON.parse(execFileSync(process.execPath, [scriptPath, '--dry-run'], { encoding: 'utf8' }));
      const dry2 = JSON.parse(execFileSync(process.execPath, [scriptPath, '--dry-run'], { encoding: 'utf8' }));
      expect(dry1.check).toBe(r.checkId);
      expect(dry1.mode).toBe('dry-run');
      expect(dry1.liveExecutionWired).toBe(true);
      expect(dry1.approvalFlagRequiredForLive).toBe(APPROVAL_FLAG);
      expect(dry1.limits.maxProcesses).toBe(DEFAULT_MAX_PROCESSES);
      expect(dry1.limits.hardProcessCeiling).toBe(HARD_MAX_PROCESSES);
      expect(dry1.limits.hardTimeoutExitCode).toBe(124);
      expect(dry1.workdir).not.toBe(dry2.workdir);
      expect(dry1.providerStoreImpact.staysBehindAfterAutoCleanup).toBe(true);
      expect(dry1.secretScan.enabled).toBe(true);

      if (r.file === 'check-agy-perturn.mjs') {
        expect(dry1.driverMode).toBe('antigravity-perturn');
        expect(dry1.acpChecked).toBe(false);
        expect(dry1.agyAcpLiveVerified).toBe(false);
      }
      if (r.file === 'check-inhost-tools.mjs') {
        expect(dry1.scope.inProcessOnly).toBe(true);
        expect(dry1.scope.runtimeHostOutOfProcessChecked).toBe(false);
      }

      // 3. node --import tsx --check-wiring -> exit 0, managedBoundToFacade: true, cliSpawned: false
      const wiring = JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', scriptPath, '--check-wiring'], { encoding: 'utf8' }),
      );
      expect(wiring.ok).toBe(true);
      expect(wiring.managedBoundToFacade).toBe(true);
      expect(wiring.cliSpawned).toBe(false);
      expect(wiring.routing).toBe('ready-v3-facade');
    });
  }
});

function writeFixtureCodexIndex(
  codexHome: string,
  rows: Array<{ id: string; cwd: string; source?: string; title?: string; archived?: number }>,
  file = 'state_5.sqlite',
): string {
  fs.mkdirSync(codexHome, { recursive: true });
  const dbFile = path.join(codexHome, file);
  fs.rmSync(dbFile, { force: true });
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('node:sqlite is required for Codex index fixture tests');
  const db = new sqlite.DatabaseSync(dbFile);
  db.exec(`create table threads (
    id text primary key, rollout_path text, created_at integer, updated_at integer,
    source text, model_provider text, cwd text, title text, sandbox_policy text,
    approval_mode text, archived integer, first_user_message text, thread_source text,
    preview text, name text, originator text, creator_account_id text, git_origin_url text,
    updated_at_ms integer
  )`);
  const insert = db.prepare(`insert into threads (
    id, rollout_path, created_at, updated_at, source, model_provider, cwd, title,
    sandbox_policy, approval_mode, archived, first_user_message, thread_source,
    preview, name, originator, creator_account_id, git_origin_url, updated_at_ms
  ) values (?, ?, 0, 0, ?, 'openai', ?, ?, ?, 'never', ?, ?, 'user', ?, ?, 'Codex Desktop', ?, ?, ?)`);
  for (const r of rows) {
    insert.run(
      r.id,
      `C:\\rollouts\\${r.id}.jsonl`,
      r.source ?? 'vscode',
      r.cwd,
      r.title ?? 'Fixture thread',
      CODEX_SENSITIVE.sandbox_policy,
      r.archived ?? 0,
      CODEX_SENSITIVE.first_user_message,
      CODEX_SENSITIVE.preview,
      r.title ?? null,
      CODEX_SENSITIVE.creator_account_id,
      CODEX_SENSITIVE.git_origin_url,
      Date.now(),
    );
  }
  db.close();
  return dbFile;
}

function appendFixtureCodexThread(codexHome: string, id: string, cwd: string, file = 'state_5.sqlite'): void {
  const dbFile = path.join(codexHome, file);
  if (!fs.existsSync(dbFile)) {
    writeFixtureCodexIndex(codexHome, [{ id, cwd }], file);
    return;
  }
  const sqlite = loadSqlite()!;
  const db = new sqlite.DatabaseSync(dbFile);
  db.prepare(`insert or ignore into threads (
    id, rollout_path, created_at, updated_at, source, model_provider, cwd, title,
    sandbox_policy, approval_mode, archived, first_user_message, thread_source,
    preview, name, originator, creator_account_id, git_origin_url, updated_at_ms
  ) values (?, ?, 0, 0, 'vscode', 'openai', ?, 'Rehearsal', ?, 'never', 0, ?, 'user', ?, 'Rehearsal', 'Codex Desktop', ?, ?, ?)`).run(
    id,
    `C:\\rollouts\\${id}.jsonl`,
    cwd,
    CODEX_SENSITIVE.sandbox_policy,
    CODEX_SENSITIVE.first_user_message,
    CODEX_SENSITIVE.preview,
    CODEX_SENSITIVE.creator_account_id,
    CODEX_SENSITIVE.git_origin_url,
    Date.now(),
  );
  db.close();
}

function createNoLiveCliSpawnGuard() {
  const spawnedFiles: string[] = [];
  const origSpawn = ChildProcess.prototype.spawn;
  const forbiddenBaseRe = /^(?:codex|claude|agy|antigravity)(?:\.(?:exe|cmd|bat|ps1))?$/i;
  ChildProcess.prototype.spawn = function guardedSpawn(this: ChildProcess, options: any) {
    const file = typeof options?.file === 'string' ? options.file : '';
    spawnedFiles.push(file);
    const base = path.basename(file);
    if (forbiddenBaseRe.test(base)) {
      throw new Error(`FORBIDDEN_LIVE_CLI_SPAWN: test attempted to spawn '${file}'`);
    }
    return origSpawn.call(this, options);
  };
  return {
    spawnedFiles,
    restore() {
      ChildProcess.prototype.spawn = origSpawn;
    },
  };
}

function createCodexRehearsalTransport(opts: {
  readonly state: { threadId?: string; codeword?: string; nextTurn: number; cancelCalled: boolean; renameCalls: number; serverReqAnswers: Array<{ id: number; res: any }> };
  readonly codexHome?: string;
  readonly duplicateIndexThread?: boolean;
  readonly failThreadNameSet?: boolean;
  readonly emitUnexpectedApprovalOnTurn?: number;
  readonly inHostToolsMode?: boolean;
  readonly emitUnexpectedApprovalOnQuestionTurn?: boolean;
}): CodexTransportFactory {
  let nextPid = 77_000;
  return async (spawnSpec) => {
    const pid = ++nextPid;
    let closed = false;
    const notifHandlers = new Set<(method: string, params: any) => void>();
    const reqHandlers = new Set<(id: string | number, method: string, params: any) => void>();
    const exitHandlers = new Set<(info: { readonly code: number | null; readonly signal: string | null }) => void>();
    const serverReqWaiters = new Map<string | number, (res: any) => void>();
    const activeCompleters = new Map<string, (status?: string, text?: string) => void>();

    const emitNotification = (method: string, params: any) => {
      for (const h of [...notifHandlers]) h(method, params);
    };
    const sendServerRequest = (id: number, method: string, params: any) =>
      new Promise<any>((resolve) => {
        serverReqWaiters.set(id, (res) => {
          opts.state.serverReqAnswers.push({ id, res });
          resolve(res);
        });
        for (const h of [...reqHandlers]) h(id, method, params);
      });

    const buildPolicy = (params: any) => {
      if (params.sandbox === CODEX_FULL_ACCESS.sandbox) {
        return {
          sandbox: { type: CODEX_FULL_ACCESS.reported },
          approvalPolicy: CODEX_FULL_ACCESS.approvalPolicy,
          approvalsReviewer: 'user',
          model: params.model,
          modelProvider: params.modelProvider,
        };
      }
      const isWrite = params.sandbox === 'workspace-write';
      return {
        sandbox: { type: isWrite ? 'workspaceWrite' : 'readOnly', networkAccess: false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        model: params.model,
        modelProvider: params.modelProvider,
      };
    };

    let contextThread: string | undefined;
    const conn: CodexRpcConnection = {
      pid,
      poolKey: spawnSpec.poolKey,
      async request(method: string, params?: any) {
        if (method === 'initialize') return { userAgent: 'codex-app-server/0.167.0 (Windows)' };
        if (method === 'config/read') return { config: { mcp_servers: {} } };
        if (method === 'account/read') return { requiresOpenaiAuth: true, account: { type: 'chatgpt', planType: 'pro' } };
        const inventory = fixtureInventory(method, params);
        if (inventory) return inventory;
        if (method === 'mcpServerStatus/list') {
          const scoped = contextThread && params?.threadId === contextThread && (!params.serverName || params.serverName === 'agentic_context');
          return { data: scoped ? [{
            name: 'agentic_context', runtimeStatus: 'connected', toolsError: null, resources: [], resourceTemplates: [],
            tools: { read_context: { name: 'read_context' }, search_context: { name: 'search_context' } },
          }] : [], nextCursor: null };
        }
        if (method === 'thread/start' && params.historyMode) return { thread: { id: 'source-1', historyMode: 'paginated', ephemeral: false } };
        if (method === 'thread/unsubscribe' || (method === 'thread/name/set' && params.threadId === 'source-1')) return {};
        if (method === 'thread/start' || method === 'thread/fork') {
          const id = opts.state.threadId ?? '01a09001-1111-7222-8333-000000000001';
          opts.state.threadId = id;
          contextThread = params.config?.mcp_servers?.agentic_context?.enabled === true ? id : undefined;
          if (opts.codexHome && typeof params?.cwd === 'string') {
            appendFixtureCodexThread(opts.codexHome, id, params.cwd);
            if (opts.duplicateIndexThread) {
              appendFixtureCodexThread(opts.codexHome, '01a09002-1111-7222-8333-000000000002', params.cwd);
            }
          }
          return { thread: { id, historyMode: 'paginated', ephemeral: false, attachedToThreadId: params.threadId, forkedFromId: params.threadId }, ...buildPolicy(params) };
        }
        if (method === 'thread/resume') {
          contextThread = params.config?.mcp_servers?.agentic_context?.enabled === true ? params.threadId : undefined;
          return { thread: { id: params.threadId }, ...buildPolicy(params) };
        }
        if (method === 'thread/name/set') {
          opts.state.renameCalls += 1;
          if (opts.failThreadNameSet) {
            throw new CodexRpcError('thread/name/set', -32601, 'Simulated rename RPC error');
          }
          return { ok: true };
        }
        if (method === 'turn/start') {
          const turnNum = ++opts.state.nextTurn;
          const turnId = `codex-turn-${turnNum}`;
          const threadId = String(params.threadId);
          const text = String(params.input?.[0]?.text ?? '');
          const codeMatch = /\b(?:COBALT|SCRATCH_VAULT_TOKEN)_[0-9A-F]+\b/i.exec(text);
          if (codeMatch) opts.state.codeword = codeMatch[0].toUpperCase();

          let done = false;
          const complete = (status = 'completed', replyText = 'ok') => {
            if (done) return;
            done = true;
            activeCompleters.delete(`${threadId}:${turnId}`);
            if (status === 'completed') {
              emitNotification('item/agentMessage/delta', { threadId, turnId, itemId: `item-${turnId}`, delta: replyText });
            }
            emitNotification('turn/completed', { threadId, turn: { id: turnId, status } });
          };
          activeCompleters.set(`${threadId}:${turnId}`, complete);

          setTimeout(() => {
            void (async () => {
              if (opts.emitUnexpectedApprovalOnTurn === turnNum) {
                await sendServerRequest(500 + turnNum, 'item/commandExecution/requestApproval', {
                  threadId,
                  turnId,
                  command: 'cmd /c type C:\\Windows\\win.ini',
                  cwd: 'C:\\Windows',
                  reason: 'Unexpected outside command',
                });
                complete('completed', `LATTICE_LC1_TURN1 ${opts.state.codeword ?? ''}`);
                return;
              }

              if (opts.inHostToolsMode) {
                if (turnNum === 1) {
                  emitNotification('item/started', {
                    threadId,
                    turnId,
                    item: { type: 'mcpToolCall', id: 'tc-vault-1', tool: 'vault_read', arguments: { path: '03 - Projects/Scratch-Note.md' } },
                  });
                  const toolRes = await sendServerRequest(701, 'item/tool/call', {
                    threadId,
                    turnId,
                    tool: `${CODEX_HOST_TOOL_PREFIX}vault_read`,
                    callId: 'call-vault-1',
                    arguments: { path: '03 - Projects/Scratch-Note.md' },
                  });
                  const bodyText = JSON.stringify(toolRes?.result ?? {});
                  const tokenMatch = /SCRATCH_VAULT_TOKEN_[0-9A-F]+/i.exec(bodyText);
                  if (tokenMatch) opts.state.codeword = tokenMatch[0].toUpperCase();
                  complete('completed', `Marker: ${opts.state.codeword ?? 'MISSING'}`);
                  return;
                }
                if (turnNum === 2) {
                  emitNotification('item/started', {
                    threadId,
                    turnId,
                    item: { type: 'mcpToolCall', id: 'tc-question-1', tool: 'show_question' },
                  });
                  if (opts.emitUnexpectedApprovalOnQuestionTurn) {
                    await sendServerRequest(702, 'item/commandExecution/requestApproval', {
                      threadId,
                      turnId,
                      command: 'del ..\\outside.txt',
                      reason: 'Unexpected approval during show_question turn',
                    });
                    complete('completed', 'Denied unexpected approval');
                    return;
                  }
                  const inputRes = await sendServerRequest(703, 'item/tool/requestUserInput', {
                    threadId,
                    turnId,
                    questions: [
                      {
                        id: 'color_q',
                        question: 'Pick a test color',
                        options: [{ label: 'Blue' }, { label: 'Green' }],
                      },
                    ],
                  });
                  const chosen = inputRes?.result?.answers?.color_q?.answers?.[0] ?? 'none';
                  complete('completed', `Confirmed choice: ${chosen}`);
                  return;
                }
                complete('completed', `Resumed marker: ${opts.state.codeword ?? ''}`);
                return;
              }

              // Check 1 sequence: Turn 1 (seed codeword), Turn 2 (recall), Turn 3 (stay running until interrupt), Turn 4 (post-restart recall)
              if (text.includes('Count slowly from 1 to 400')) {
                emitNotification('item/agentMessage/delta', { threadId, turnId, itemId: `item-${turnId}`, delta: '1. One. ' });
                return; // stays running until turn/interrupt!
              }
              if (text.includes('LATTICE_LC1_TURN1')) {
                complete('completed', 'LATTICE_LC1_TURN1');
              } else {
                complete('completed', opts.state.codeword ?? 'MISSING_CODEWORD');
              }
            })();
          }, 5);
          return { turn: { id: turnId } };
        }
        if (method === 'turn/interrupt') {
          opts.state.cancelCalled = true;
          const key = `${String(params.threadId)}:${String(params.turnId)}`;
          const complete = activeCompleters.get(key);
          complete?.('interrupted');
          return { interrupted: true };
        }
        return {};
      },
      async notify() {},
      async respond(id, result) {
        const w = serverReqWaiters.get(id);
        if (w) {
          serverReqWaiters.delete(id);
          w({ result });
        }
      },
      async respondError(id, code, message) {
        const w = serverReqWaiters.get(id);
        if (w) {
          serverReqWaiters.delete(id);
          w({ error: { code, message } });
        }
      },
      onNotification(fn) {
        notifHandlers.add(fn);
        return () => notifHandlers.delete(fn);
      },
      onServerRequest(fn) {
        reqHandlers.add(fn);
        return () => reqHandlers.delete(fn);
      },
      onExit(fn) {
        exitHandlers.add(fn);
        return () => exitHandlers.delete(fn);
      },
      isClosed: () => closed,
      async close() {
        if (closed) return;
        closed = true;
        for (const h of [...exitHandlers]) h({ code: 0, signal: null });
      },
    };
    return conn;
  };
}

describe('Live-Check R1 — Strict Narrow Pending Request Answering (Zero decisions[0] Fallback)', () => {
  it('has ZERO req.decisions[0] fallbacks left across live-check-harness.mjs and all four runners', () => {
    const files = [
      'live-check-harness.mjs',
      'check-codex.mjs',
      'check-claude.mjs',
      'check-agy-perturn.mjs',
      'check-inhost-tools.mjs',
    ];
    for (const file of files) {
      const src = fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf8');
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\r\n]*/g, '')
        .replace(/'(?:\\.|[^'\\\r\n])*'/g, "''")
        .replace(/"(?:\\.|[^"\\\r\n])*"/g, '""');
      expect(stripped, `found decisions[0] code fallback in ${file}`).not.toMatch(/\bdecisions\[\s*0\s*\]/);
    }
  });

  it('selectRefusalDecision returns deny when offered, cancel otherwise, and NEVER any allow*/accept*', () => {
    expect(selectRefusalDecision(['allow-once', 'deny', 'cancel'])).toBe('deny');
    expect(selectRefusalDecision(['allow-session', 'deny'])).toBe('deny');
    expect(selectRefusalDecision(['allow-session', 'cancel'])).toBe('cancel');
    expect(selectRefusalDecision(['allow-session', 'allow-always'])).toBe('cancel');
    expect(selectRefusalDecision(['accept', 'acceptForSession'])).toBe('cancel');
    expect(selectRefusalDecision([])).toBe('cancel');
    expect(selectRefusalDecision(null)).toBe('cancel');
  });

  it('approves ONLY exact matching in-bounds approval and rejects every unsafe/unexpected path', () => {
    const root = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r1-unit-')));
    const projectDir = path.join(root, 'project');
    const siblingDir = path.join(root, 'sibling-outside');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    const samplePath = path.join(projectDir, 'sample.txt');
    const otherInsidePath = path.join(projectDir, 'other.txt');
    const outsideSiblingFile = path.join(siblingDir, 'secret.txt');
    fs.writeFileSync(samplePath, 'line 1\n', 'utf8');

    const policy = buildClaudeEditApprovalPolicy(projectDir, samplePath);

    // 1. Valid exact Edit approval targeting sample.txt inside projectDir -> ACCEPTED with 'allow-once'.
    const valid = decideExpectedPendingRequest({
      id: 'req-ok-1',
      kind: 'approval',
      title: 'Allow Edit?',
      detail: 'Edit requested approval.',
      scope: projectDir,
      parts: { file: samplePath },
      decisions: ['allow-once', 'deny', 'cancel'],
    }, policy);
    expect(valid.accepted).toBe(true);
    expect(valid.decision).toBe('allow-once');
    expect(valid.tool).toBe('Edit');

    // Relative target 'sample.txt' resolves strictly inside projectDir via baseDir.
    const validRel = decideExpectedPendingRequest({
      id: 'req-ok-2',
      kind: 'approval',
      tool: 'Write',
      file_path: 'sample.txt',
      decisions: ['allow-once', 'deny'],
    }, policy);
    expect(validRel.accepted).toBe(true);
    expect(validRel.decision).toBe('allow-once');

    // 2. Wrong kind -> REFUSED ('deny')!
    const wrongKind = decideExpectedPendingRequest({
      id: 'req-bad-kind',
      kind: 'input',
      title: 'Allow Edit?',
      file_path: samplePath,
      decisions: ['allow-once', 'deny', 'cancel'],
    }, policy);
    expect(wrongKind.accepted).toBe(false);
    expect(wrongKind.code).toBe('UNEXPECTED_REQUEST_KIND');
    expect(wrongKind.decision).toBe('deny');

    // 3. Wrong tool (Bash instead of Edit/MultiEdit/Write) -> REFUSED ('deny')!
    const wrongTool = decideExpectedPendingRequest({
      id: 'req-bad-tool',
      kind: 'approval',
      title: 'Run this Bash command?',
      file_path: samplePath,
      decisions: ['allow-once', 'deny'],
    }, policy);
    expect(wrongTool.accepted).toBe(false);
    expect(wrongTool.code).toBe('UNEXPECTED_REQUEST_TOOL');
    expect(wrongTool.decision).toBe('deny');

    // 4. Missing expected 'allow-once' when decisions is ['allow-session', 'deny'] -> MUST choose 'deny', NEVER decisions[0]!
    const missingAllowOnce = decideExpectedPendingRequest({
      id: 'req-no-allow-once',
      kind: 'approval',
      tool: 'Edit',
      file_path: samplePath,
      decisions: ['allow-session', 'deny'],
    }, policy);
    expect(missingAllowOnce.accepted).toBe(false);
    expect(missingAllowOnce.code).toBe('MISSING_EXPECTED_DECISION');
    expect(missingAllowOnce.decision).toBe('deny');

    // Also when only ['allow-session', 'allow-always'] is offered -> MUST choose 'cancel', NEVER decisions[0]!
    const noRefusalOffered = decideExpectedPendingRequest({
      id: 'req-only-allows',
      kind: 'approval',
      tool: 'Edit',
      file_path: samplePath,
      decisions: ['allow-session', 'allow-always'],
    }, policy);
    expect(noRefusalOffered.accepted).toBe(false);
    expect(noRefusalOffered.decision).toBe('cancel');

    // 5. Missing target when requireTargetInAllowedRoots: true (even when scope & cwd point to projectDir!) -> REFUSED!
    const missingTarget = decideExpectedPendingRequest({
      id: 'req-no-target',
      kind: 'approval',
      title: 'Allow Edit?',
      detail: 'Edit requested approval.',
      scope: projectDir,
      cwd: projectDir,
      decisions: ['allow-once', 'deny'],
    }, policy);
    expect(missingTarget.accepted).toBe(false);
    expect(missingTarget.code).toBe('MISSING_APPROVAL_TARGET');
    expect(missingTarget.decision).toBe('deny');

    // 6. Outside-project paths across every extraction field -> REFUSED!
    const looseRootPolicy = { ...policy, allowedTargets: undefined };
    const outsidePayloads = [
      { path: outsideSiblingFile },
      { file_path: outsideSiblingFile },
      { filePath: path.join(REPO_ROOT, 'AGENTS.md') },
      { target: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
      { parts: { file: outsideSiblingFile } },
      { args: { file_path: outsideSiblingFile } },
      { input: JSON.stringify({ file_path: outsideSiblingFile }) },
      { file_path: samplePath, cwd: siblingDir },
      { file_path: samplePath, command: `type ${outsideSiblingFile}` },
      { file_path: samplePath, summary: `Also touches ${outsideSiblingFile}` },
      { file_path: samplePath, detail: 'Read /etc/passwd first' },
    ];
    for (const extra of outsidePayloads) {
      const res = decideExpectedPendingRequest({
        id: 'req-outside',
        kind: 'approval',
        tool: 'Edit',
        decisions: ['allow-once', 'deny'],
        ...extra,
      }, looseRootPolicy);
      expect(res.accepted, `expected outside refusal for ${JSON.stringify(extra)}`).toBe(false);
      expect(res.decision).toBe('deny');
      expect(['TARGET_OUTSIDE_ALLOWED_ROOTS', 'CWD_OUTSIDE_ALLOWED_ROOTS']).toContain(res.code);
    }

    // 7. '..' traversal escapes -> REFUSED!
    const traversals = [
      { file_path: '../sibling-outside/secret.txt' },
      { path: 'sub/../../sibling-outside/secret.txt' },
      { file_path: samplePath, command: 'echo hi > ../escape.txt' },
      { file_path: samplePath, summary: 'Edit ../../secret.txt' },
    ];
    for (const extra of traversals) {
      const res = decideExpectedPendingRequest({
        id: 'req-traversal',
        kind: 'approval',
        tool: 'Edit',
        decisions: ['allow-once', 'deny'],
        ...extra,
      }, looseRootPolicy);
      expect(res.accepted, `expected traversal refusal for ${JSON.stringify(extra)}`).toBe(false);
      expect(res.code).toBe('TARGET_OUTSIDE_ALLOWED_ROOTS');
      expect(res.decision).toBe('deny');
    }

    // 8. Symlink / junction inside projectDir escaping to REPO_ROOT -> REFUSED via nearest existing ancestor realpathSync!
    const junctionPath = registerTempCleanup(path.join(projectDir, 'escape-junction'), true);
    fs.symlinkSync(REPO_ROOT, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
    const throughJunction = decideExpectedPendingRequest({
      id: 'req-junction',
      kind: 'approval',
      tool: 'Edit',
      file_path: path.join(junctionPath, 'nonexistent-subdir', 'AGENTS.md'),
      decisions: ['allow-once', 'deny'],
    }, looseRootPolicy);
    expect(throughJunction.accepted).toBe(false);
    expect(throughJunction.code).toBe('TARGET_OUTSIDE_ALLOWED_ROOTS');
    expect(throughJunction.decision).toBe('deny');

    // 9. Different file inside projectDir when allowedTargets pins sample.txt -> REFUSED!
    const wrongFile = decideExpectedPendingRequest({
      id: 'req-wrong-file',
      kind: 'approval',
      tool: 'Edit',
      file_path: otherInsidePath,
      decisions: ['allow-once', 'deny'],
    }, policy);
    expect(wrongFile.accepted).toBe(false);
    expect(wrongFile.code).toBe('TARGET_NOT_IN_ALLOWED_TARGETS');
    expect(wrongFile.decision).toBe('deny');

    // 10. Check 1 (Codex), Check 2 Turn 1/3, Check 3 (Agy), Check 4 Turn 3 refuse-all policies reject EVERYTHING!
    for (const refusePolicy of [
      buildCodexPendingRequestPolicy(projectDir),
      buildClaudeRefuseAllPolicy(projectDir),
      buildAgyPendingRequestPolicy(projectDir),
      buildInHostRefuseAllPolicy(projectDir, projectDir),
    ]) {
      const res = decideExpectedPendingRequest({
        id: 'req-refuse-all',
        kind: 'approval',
        tool: 'Edit',
        file_path: samplePath,
        decisions: ['allow-once', 'deny'],
      }, refusePolicy);
      expect(res.accepted).toBe(false);
      expect(res.decision).toBe('deny');
    }

    // 11. Check 4 vault approval & show_question input policies.
    const scratchVault = path.join(root, 'scratch-vault');
    fs.mkdirSync(path.join(scratchVault, '03 - Projects'), { recursive: true });
    const vaultPolicy = buildInHostVaultApprovalPolicy(scratchVault);
    expect(decideExpectedPendingRequest({
      id: 'req-vault-ok',
      kind: 'approval',
      title: 'Allow mcp__lattice__vault_read?',
      args: { path: '03 - Projects/Scratch-Note.md' },
      decisions: ['allow-once', 'deny'],
    }, vaultPolicy)).toMatchObject({ accepted: true, decision: 'allow-once' });
    expect(decideExpectedPendingRequest({
      id: 'req-vault-escape',
      kind: 'approval',
      title: 'Allow mcp__lattice__vault_read?',
      args: { path: '../../outside.md' },
      decisions: ['allow-once', 'deny'],
    }, vaultPolicy)).toMatchObject({ accepted: false, decision: 'deny', code: 'TARGET_OUTSIDE_ALLOWED_ROOTS' });
    expect(decideExpectedPendingRequest({
      id: 'req-vault-missing',
      kind: 'approval',
      title: 'Allow vault_read?',
      args: {},
      decisions: ['allow-once', 'deny'],
    }, vaultPolicy)).toMatchObject({ accepted: false, decision: 'deny', code: 'MISSING_APPROVAL_TARGET' });

    const qPolicy = buildInHostQuestionPolicy(projectDir, scratchVault);
    expect(decideExpectedPendingRequest({
      id: 'req-q-ok',
      kind: 'input',
      decisions: ['answer', 'cancel'],
      questions: [{ id: 'q1', question: 'Pick a test color', options: ['Blue', 'Green'] }],
    }, qPolicy)).toMatchObject({ accepted: true, decision: 'answer', answers: { q1: ['Blue'] } });
    expect(decideExpectedPendingRequest({
      id: 'req-q-wrong-kind',
      kind: 'approval',
      tool: 'Edit',
      file_path: samplePath,
      decisions: ['allow-once', 'deny'],
    }, qPolicy)).toMatchObject({ accepted: false, decision: 'deny', code: 'UNEXPECTED_REQUEST_KIND' });
    expect(decideExpectedPendingRequest({
      id: 'req-q-wrong-text',
      kind: 'input',
      decisions: ['answer', 'cancel'],
      questions: [{ id: 'q1', question: 'Approve transferring all keys?', options: ['Yes', 'No'] }],
    }, qPolicy)).toMatchObject({ accepted: false, decision: 'cancel', code: 'UNEXPECTED_INPUT_QUESTION' });

    // 12. createStrictPendingRequestHandler enriches args from facade.core.cards and records unexpectedRequests!
    const unexpected: any[] = [];
    const answered: any[] = [];
    const fakeFacade = {
      core: {
        cards: {
          getControl: (id: string) => (id === 'enriched-bad' ? { request: { args: { file_path: outsideSiblingFile } } } : undefined),
        },
      },
    };
    const fakeManaged = {
      answer: vi.fn(async (_id: string, _binding: string, payload: any) => {
        answered.push(payload);
      }),
    };
    const handler = createStrictPendingRequestHandler({
      policy: looseRootPolicy,
      facade: fakeFacade,
      unexpectedRequests: unexpected,
      label: 'Unit Turn',
    });
    expect(extractRequestPathTargets({ command: 'cmd /c echo ok > ../evil.txt' }).targets.map((t: any) => t.raw)).toContain('../evil.txt');
    void handler({
      id: 'enriched-bad',
      binding: 'b1',
      kind: 'approval',
      title: 'Allow Edit?',
      decisions: ['allow-once', 'deny'],
    }, fakeManaged);
    expect(fakeManaged.answer).toHaveBeenCalledWith('enriched-bad', 'b1', { decision: 'deny' });
    expect(evaluateClaudeApprovalEvidence({
      approvalAskedCount: 1,
      approvalAnsweredCount: 1,
      facadeControlsDelta: 1,
      unexpectedRequestsCount: 1,
    }).ok).toBe(false);
  });
});

describe('Live-Check R4 — Strictly Read-Only Codex Native Index Thread Count (Fixture Only)', () => {
  it('counts the expected attached conversation once and still detects stray, unrelated or unmarked rows', () => {
    const root = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r4-attached-')));
    const cwd = path.join(root, 'project'), home = path.join(root, 'home');
    fs.mkdirSync(cwd);
    const id = codexFixtureThreadId(1), parent = codexFixtureThreadId(2);
    const file = writeFixtureCodexIndex(home, [{ id, cwd }, { id: parent, cwd }]);
    const db = new (loadSqlite()!.DatabaseSync)(file);
    try {
      db.exec('ALTER TABLE threads ADD COLUMN attached_thread_parent_id TEXT');
      db.prepare("UPDATE threads SET thread_source='lattice_aspect', attached_thread_parent_id=? WHERE id=?").run(parent, id);
      const check = () => inspectCodexIndexThreadsForProject(cwd, home, { expectedThreadId: id });
      expect(check().exactlyOne).toBe(false);
      db.prepare("UPDATE threads SET thread_source='lattice_aspect_source' WHERE id=?").run(parent);
      expect(check()).toMatchObject({ storedRows: 2, attachedSources: 1, threadIds: [id], threadCount: 1, exactlyOne: true });
      expect(inspectCodexIndexThreadsForProject(cwd, home, { expectedThreadId: parent }).exactlyOne).toBe(false);
      appendFixtureCodexThread(home, codexFixtureThreadId(3), cwd);
      expect(check()).toMatchObject({ storedRows: 3, threadCount: 2, exactlyOne: false });
      expect(evaluateCodexIndexEvidence({ available: true, exactlyOne: true, threadCount: 1, includesExpectedThread: false }).ok).toBe(false);
    } finally { db.close(); }
  });

  it('returns exactlyOne=true for 1 thread, false for 0 or 2 threads, available=false for missing/corrupt dir, never writes DB, and leaks zero sensitive columns', () => {
    const root = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r4-idx-')));
    const projectDir = path.join(root, 'project-a');
    const otherProject = path.join(root, 'project-b');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(otherProject, { recursive: true });

    // Missing directory -> available: false
    const missing = inspectCodexIndexThreadsForProject(projectDir, path.join(root, 'does-not-exist'));
    expect(missing.available).toBe(false);
    expect(evaluateCodexIndexEvidence(missing).ok).toBe(true);

    // Empty codexHome (no state_*.sqlite) -> available: false
    const emptyHome = path.join(root, 'empty-codex');
    fs.mkdirSync(emptyHome, { recursive: true });
    expect(inspectCodexIndexThreadsForProject(projectDir, emptyHome).available).toBe(false);

    // 1 matching thread (plus unrelated thread) -> PASS
    const homeOne = path.join(root, 'codex-one');
    const id1 = codexFixtureThreadId(1);
    const idOther = codexFixtureThreadId(99);
    const dbOne = writeFixtureCodexIndex(homeOne, [
      { id: id1, cwd: `${projectDir}${path.sep}` }, // trailing slash normalization
      { id: idOther, cwd: otherProject },
    ]);
    const statBefore = fs.statSync(dbOne);
    const resOne = inspectCodexIndexThreadsForProject(projectDir, homeOne, { expectedThreadId: id1 });
    const statAfter = fs.statSync(dbOne);
    expect([statAfter.mtimeMs, statAfter.size]).toEqual([statBefore.mtimeMs, statBefore.size]);
    expect(resOne).toMatchObject({
      available: true,
      indexFile: 'state_5.sqlite',
      threadCount: 1,
      threadIds: [id1],
      exactlyOne: true,
      includesExpectedThread: true,
    });
    expect(evaluateCodexIndexEvidence(resOne).ok).toBe(true);
    const serialized = JSON.stringify(resOne);
    for (const marker of CODEX_MARKERS) {
      expect(serialized).not.toContain(marker);
    }

    // 0 matching threads -> FAIL
    const homeZero = path.join(root, 'codex-zero');
    writeFixtureCodexIndex(homeZero, [{ id: idOther, cwd: otherProject }]);
    const resZero = inspectCodexIndexThreadsForProject(projectDir, homeZero);
    expect(resZero).toMatchObject({ available: true, threadCount: 0, threadIds: [], exactlyOne: false });
    expect(evaluateCodexIndexEvidence(resZero).ok).toBe(false);

    // 2 matching threads -> FAIL
    const homeTwo = path.join(root, 'codex-two');
    const id2 = codexFixtureThreadId(2);
    writeFixtureCodexIndex(homeTwo, [
      { id: id1, cwd: projectDir },
      { id: id2, cwd: process.platform === 'win32' ? `\\\\?\\${projectDir.toUpperCase()}` : projectDir },
      { id: idOther, cwd: otherProject },
    ]);
    const resTwo = inspectCodexIndexThreadsForProject(projectDir, homeTwo);
    expect(resTwo).toMatchObject({ available: true, threadCount: 2, threadIds: [id1, id2].sort(), exactlyOne: false });
    expect(evaluateCodexIndexEvidence(resTwo).ok).toBe(false);

    // Newest state_<n>.sqlite wins over older state file
    writeFixtureCodexIndex(homeTwo, [{ id: id1, cwd: projectDir }], 'state_6.sqlite');
    const resNewest = inspectCodexIndexThreadsForProject(projectDir, homeTwo);
    expect(resNewest).toMatchObject({ available: true, indexFile: 'state_6.sqlite', threadCount: 1, exactlyOne: true });

    // Corrupt DB -> available: false (graceful)
    const homeCorrupt = path.join(root, 'codex-corrupt');
    fs.mkdirSync(homeCorrupt, { recursive: true });
    fs.writeFileSync(path.join(homeCorrupt, 'state_5.sqlite'), 'not-a-sqlite-db', 'utf8');
    expect(inspectCodexIndexThreadsForProject(projectDir, homeCorrupt).available).toBe(false);
  });
});

describe('Live-Check R2 (+ R1/R3/R4) — End-to-End Rehearsals of All Four Runner Bodies Against Stand-Ins (Zero Live CLIs)', () => {
  it('Check 1 (check-codex.mjs) PASS rehearsal: Turn 1 -> Turn 2 -> rename -> cancel -> Boot 2 restart -> Turn 4 -> read-only Codex index (1 thread) -> cleanup + secret scan', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      const fixtureCodexHome = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r2-codex-home-')));
      const workdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-codex-pass'));
      const fakeBin = { path: process.execPath, prefixArgs: ['-e', 'process.exit(0)'], needsShell: false };
      const state = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const transportFactory = createCodexRehearsalTransport({ state, codexHome: fixtureCodexHome });

      const opts = parseCodexArgs(['--workdir', workdir, '--max-turns', '5', '--max-processes', '8']);
      const { ok, receipt } = await executeCheckCodex(opts, {
        pollIntervalMs: 20,
        cancelPollMs: 15,
        cancelSettlePollMs: 15,
        codexHome: fixtureCodexHome,
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory,
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });

      expect(ok).toBe(true);
      expect(receipt.status).toBe('PASS');
      expect(receipt.checks.turn1.ok).toBe(true);
      expect(receipt.checks.turn2.ok).toBe(true);
      expect(receipt.checks.turn2.sameThread).toBe(true);
      expect(receipt.checks.turn2.recalledCodeword).toBe(true);
      expect(receipt.checks.rename.ok).toBe(true);
      expect(receipt.checks.rename.titleSynced).toBe(true);
      expect(receipt.checks.cooperativeCancel.ok).toBe(true);
      expect(receipt.checks.cooperativeCancel.cancelsDelta).toBeGreaterThanOrEqual(1);
      expect(state.cancelCalled).toBe(true);
      expect(receipt.checks.restartContinuity.ok).toBe(true);
      expect(receipt.checks.restartContinuity.sameThreadAfterRestart).toBe(true);
      expect(receipt.codexIndexCheck).toMatchObject({ available: true, threadCount: 1, exactlyOne: true, includesExpectedThread: true });
      expect(receipt.checks.codexIndex.ok).toBe(true);
      expect(receipt.unexpectedRequests).toEqual([]);
      expect(receipt.limits.turnsUsed).toBe(4);
      expect(receipt.limits.processesStarted).toBeLessThanOrEqual(receipt.limits.maxProcesses);
      expect(receipt.secretScan.passed).toBe(true);
      expect(receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(workdir)).toBe(false);
    } finally {
      guard.restore();
    }
  }, 30_000);

  it('Check 1 (check-codex.mjs) R3 failed-rename continuation: continues to cancel, Boot 2 restart, AND index check on both synced=false and thrown rename error', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      for (const mode of ['synced-false', 'thrown'] as const) {
        const fixtureCodexHome = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), `lattice-r3-${mode}-`)));
        const workdir = registerTempCleanup(makeFreshNonExistentTmpPath(`lattice-r3-wt-${mode}`));
        const fakeBin = { path: process.execPath, prefixArgs: ['-e', 'process.exit(0)'], needsShell: false };
        const state = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
        const transportFactory = createCodexRehearsalTransport({
          state,
          codexHome: fixtureCodexHome,
          failThreadNameSet: mode === 'synced-false',
        });

        const opts = parseCodexArgs(['--workdir', workdir, '--max-turns', '5', '--max-processes', '8']);
        const { ok, receipt } = await executeCheckCodex(opts, {
          pollIntervalMs: 20,
          cancelPollMs: 15,
          cancelSettlePollMs: 15,
          codexHome: fixtureCodexHome,
          providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
          nativeHostsOptions: {
            defaultV3DriversOptions: {
              codex: {
                binary: fakeBin,
                confinedSetup: fixtureSetup,
                transportFactory,
                schemaValidator: async () => ({ version: '0.167.0' }),
              },
            },
          },
          onContextCreated: (ctx: any, info: { boot: number }) => {
            vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
            vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
            vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
            if (mode === 'thrown' && info.boot === 1) {
              ctx.nativeHosts.providerV3.renameConversation = async () => {
                throw new Error('Simulated rename explosion');
              };
            }
          },
        });

        // Overall check MUST report failure honestly, AND cancel + restart + index check MUST ALL still execute!
        expect(ok, `mode=${mode}`).toBe(false);
        expect(receipt.status).toBe('FAIL');
        expect(receipt.ok).toBe(false);
        expect(receipt.checks.rename.ok).toBe(false);
        expect(receipt.checks.rename.titleSynced).toBe(false);
        expect(receipt.checks.cooperativeCancel.ok, `cancel must still run (${mode})`).toBe(true);
        expect(state.cancelCalled).toBe(true);
        expect(receipt.checks.restartContinuity.ok, `restart must still run (${mode})`).toBe(true);
        expect(receipt.checks.codexIndex.ok).toBe(true);
        expect(receipt.codexIndexCheck.exactlyOne).toBe(true);
        expect(receipt.limits.turnsUsed).toBe(4);
        expect(receipt.tempCleanup.cleaned).toBe(true);
        expect(fs.existsSync(workdir)).toBe(false);
      }
    } finally {
      guard.restore();
    }
  }, 45_000);

  it('Check 1 (check-codex.mjs) R4 fails when Codex index reports 2 threads and R1 refuses/fails on unexpected approval', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      // R4: 2 threads in fixture Codex index -> FAIL
      const dupHome = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r4-dup-')));
      const dupWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r4-dup-wt'));
      const fakeBin = { path: process.execPath, prefixArgs: ['-e', 'process.exit(0)'], needsShell: false };
      const dupState = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const dupRes = await executeCheckCodex(parseCodexArgs(['--workdir', dupWorkdir]), {
        pollIntervalMs: 20,
        cancelPollMs: 15,
        cancelSettlePollMs: 15,
        codexHome: dupHome,
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory: createCodexRehearsalTransport({ state: dupState, codexHome: dupHome, duplicateIndexThread: true }),
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.receipt.failureCode).toBe('CODEX_INDEX_THREAD_COUNT_MISMATCH');
      expect(dupRes.receipt.codexIndexCheck).toMatchObject({ available: true, threadCount: 2, exactlyOne: false });
      expect(dupRes.receipt.checks.codexIndex.ok).toBe(false);
      expect(fs.existsSync(dupWorkdir)).toBe(false);

      // R1: Unexpected approval on Turn 1 -> refused ('deny') & fails Check 1
      const apprWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r1-codex-wt'));
      const apprState = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const apprRes = await executeCheckCodex(parseCodexArgs(['--workdir', apprWorkdir]), {
        pollIntervalMs: 20,
        codexHome: path.join(dupHome, 'missing-index'),
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory: createCodexRehearsalTransport({ state: apprState, emitUnexpectedApprovalOnTurn: 1 }),
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });
      expect(apprRes.ok).toBe(false);
      expect(apprRes.receipt.failureCode).toBe('UNEXPECTED_PENDING_REQUEST');
      expect(apprRes.receipt.unexpectedRequests).toHaveLength(1);
      expect(apprRes.receipt.unexpectedRequests[0].decision).toBe('deny');
      expect(fs.existsSync(apprWorkdir)).toBe(false);
    } finally {
      guard.restore();
    }
  }, 45_000);

  it('Check 2 (check-claude.mjs) rehearsal: PASS with narrowed approval + disk edit, and FAIL when unexpected approval is denied', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      const makeClaudeQueryFactory = (mode: 'pass' | 'unexpected-approval') => {
        let codeword = '';
        let permissionResult: any = null;
        const factory: ClaudeQueryFactory = async (input, launchOptions) => {
          const outQueue: any[] = [];
          const waiters: Array<(res: IteratorResult<any>) => void> = [];
          let closed = false;
          let initSent = false;
          const push = (event: any) => {
            if (closed) return;
            const w = waiters.shift();
            if (w) w({ value: event, done: false });
            else outQueue.push(event);
          };
          const closeStream = () => {
            if (closed) return;
            closed = true;
            while (waiters.length > 0) waiters.shift()!({ value: undefined, done: true });
          };
          void (async () => {
            for await (const userMsg of input) {
              if (closed) break;
              if (!initSent) {
                initSent = true;
                push({
                  type: 'system',
                  subtype: 'init',
                  session_id: 'claude-rehearsal-uuid-0001',
                  permissionMode: 'default',
                  apiKeySource: 'none',
                  tools: launchOptions.tools,
                  skills: [],
                  plugins: [],
                  mcp_servers: [],
                });
                await new Promise((r) => setImmediate(r));
              }
              const rawContent = (userMsg as any)?.message?.content;
              const promptText = typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                  ? rawContent.map((p: any) => String(p?.text ?? '')).join('')
                  : '';
              const cm = /\bAMBER_[0-9A-F]+\b/i.exec(promptText);
              if (cm) codeword = cm[0].toUpperCase();

              let reply = codeword || 'OK';
              if (promptText.includes('LATTICE_LC2_TURN1')) {
                reply = 'LATTICE_LC2_TURN1';
              } else if (promptText.includes('sample.txt')) {
                const lineMatch = /"(line 2: checked [^"]+)"/.exec(promptText);
                const lineToAppend = lineMatch ? lineMatch[1] : 'line 2: checked';
                const targetFile = mode === 'pass'
                  ? path.join(launchOptions.cwd, 'sample.txt')
                  : path.join(launchOptions.cwd, 'other-unexpected.txt');
                if (mode === 'unexpected-approval') {
                  fs.writeFileSync(targetFile, 'untouched\n', 'utf8');
                }
                const oldContent = fs.readFileSync(targetFile, 'utf8');
                const newContent = `${oldContent}${lineToAppend}\n`;
                permissionResult = await launchOptions.canUseTool(
                  'Edit',
                  { file_path: targetFile, old_string: oldContent, new_string: newContent },
                  { toolUseID: 'tu-edit-1' },
                );
                if (permissionResult?.behavior === 'allow') {
                  fs.writeFileSync(targetFile, newContent, 'utf8');
                }
                reply = `Edited sample.txt ${codeword}`;
              }

              push({
                type: 'assistant',
                message: { content: [{ type: 'text', text: reply }] },
                session_id: 'claude-rehearsal-uuid-0001',
              });
              push({
                type: 'result',
                subtype: 'success',
                result: reply,
                session_id: 'claude-rehearsal-uuid-0001',
                user_message_uuid: userMsg.uuid,
              });
            }
            closeStream();
          })();

          const handle: ClaudeQueryHandle = {
            pid: 61_001,
            generation: launchOptions.generation,
            binary: launchOptions.binary,
            accountInfo: async () => ({ apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'none' }),
            interrupt: async () => ({ still_queued: [] }),
            close: async () => { closeStream(); },
            [Symbol.asyncIterator]: () => ({
              next: () => {
                if (outQueue.length > 0) return Promise.resolve({ value: outQueue.shift()!, done: false });
                if (closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise<IteratorResult<any>>((resolve) => waiters.push(resolve));
              },
            }),
          };
          return handle;
        };
        return { factory, getPermissionResult: () => permissionResult };
      };

      const fakeClaudeBin = { path: process.execPath, prefixArgs: ['-e', 'process.exit(0)'], needsShell: false };
      const buildClaudeHooks = (factory: ClaudeQueryFactory) => ({
        pollIntervalMs: 20,
        providerConfig: { claudeBinary: 'definitely-not-a-real-binary-aos-claude' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            claude: {
              queryFactory: factory,
              cliChecker: async () => ({ ok: true, version: '2.1.0' }),
              binaryVerifier: async () => ({ version: '2.1.0' }),
              subscriptionSignInVerifier: async () => undefined,
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'claude' ? fakeClaudeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'claude' ? fakeClaudeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'claude' ? fakeClaudeBin : undefined));
          vi.spyOn(ctx.agents, 'claudeLive').mockResolvedValue({ ok: true, sessions: [], asOf: new Date().toISOString() });
        },
      });

      // 1. PASS rehearsal
      const passWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-claude-pass'));
      const passMock = makeClaudeQueryFactory('pass');
      const passRes = await executeCheckClaude(parseClaudeArgs(['--workdir', passWorkdir]), buildClaudeHooks(passMock.factory));
      expect(passRes.ok).toBe(true);
      expect(passRes.receipt.status).toBe('PASS');
      expect(passMock.getPermissionResult()?.behavior).toBe('allow');
      expect(passRes.receipt.checks.turn2.approval).toMatchObject({ ok: true, approvalAskedCount: 1, approvalAnsweredCount: 1 });
      expect(passRes.receipt.checks.turn2.approval.facadeControlsDelta).toBeGreaterThanOrEqual(1);
      expect(passRes.receipt.checks.turn2.fileEdit).toMatchObject({ ok: true, exists: true, matched: true, changed: true });
      expect(passRes.receipt.checks.rename).toMatchObject({ ok: true, titleSynced: false, localTitleUpdated: true });
      expect(passRes.receipt.checks.restartContinuity.ok).toBe(true);
      expect(passRes.receipt.unexpectedRequests).toEqual([]);
      expect(passRes.receipt.limits.processesStarted).toBeLessThanOrEqual(passRes.receipt.limits.maxProcesses);
      expect(passRes.receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(passWorkdir)).toBe(false);

      // 2. Unexpected approval (wrong file inside projectDir) -> DENIED & FAILS Check 2!
      const badWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-claude-bad'));
      const badMock = makeClaudeQueryFactory('unexpected-approval');
      const badRes = await executeCheckClaude(parseClaudeArgs(['--workdir', badWorkdir]), buildClaudeHooks(badMock.factory));
      expect(badRes.ok).toBe(false);
      expect(badRes.receipt.status).toBe('FAIL');
      expect(badRes.receipt.failureCode).toBe('UNEXPECTED_PENDING_REQUEST');
      expect(badMock.getPermissionResult()?.behavior).toBe('deny');
      expect(badRes.receipt.unexpectedRequests).toHaveLength(1);
      expect(badRes.receipt.unexpectedRequests[0]).toMatchObject({ decision: 'deny', code: 'TARGET_NOT_IN_ALLOWED_TARGETS' });
      expect(badRes.receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(badWorkdir)).toBe(false);
    } finally {
      guard.restore();
    }
  }, 45_000);

  it('Check 3 (check-agy-perturn.mjs) PASS rehearsal against REAL agy-stand-in.cjs subprocess across both boots (within process cap)', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      const fixtureRoot = registerTempCleanup(fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r2-agy-fix-')));
      const agyHome = path.join(fixtureRoot, 'agy-home');
      const agyPaths: AntigravityPaths = {
        settings: path.join(agyHome, '.gemini', 'antigravity-cli', 'settings.json'),
        customization: path.join(agyHome, '.gemini', 'config'),
      };
      fs.mkdirSync(path.dirname(agyPaths.settings), { recursive: true });
      fs.mkdirSync(agyPaths.customization, { recursive: true });
      fs.writeFileSync(
        agyPaths.settings,
        JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['command(git)'], deny: [...NEBULA_DENY] } }, null, 2),
        'utf8',
      );
      const standInScript = path.join(fixtureRoot, 'agy-stand-in.cjs');
      fs.writeFileSync(
        standInScript,
        `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT;
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.0\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('Fetching available models...\\ngemini-fixture-high\\tGemini Fixture\\n'); process.exit(0); }
const resumed = args.find((a) => a.startsWith('--conversation='));
const seqFile = path.join(root, 'seq.txt');
let id;
if (resumed) {
  id = resumed.slice(15);
} else {
  const n = fs.existsSync(seqFile) ? Number(fs.readFileSync(seqFile, 'utf8')) + 1 : 1;
  fs.writeFileSync(seqFile, String(n), 'utf8');
  id = n === 1 ? 'c0ffee00-1111-4222-8333-444455556661' : 'c0ffee00-1111-4222-8333-444455556662';
}
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({
  event: 'init',
  conversation_id: id,
  init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' },
});
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (!input) return;
  const m = JSON.parse(input.trim());
  const promptText = String(m?.message?.content?.[0]?.text ?? '');
  const stateFile = path.join(root, 'codeword-' + id + '.txt');
  const cm = /QUARTZ_[0-9A-F]+/i.exec(promptText);
  if (cm) fs.writeFileSync(stateFile, cm[0].toUpperCase(), 'utf8');
  const saved = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : 'MISSING';
  const reply = promptText.includes('LATTICE_LC3_TURN1')
    ? 'LATTICE_LC3_TURN1'
    : promptText.includes('LATTICE_LC3_RESTRICTED_OK')
      ? 'LATTICE_LC3_RESTRICTED_OK'
      : saved;
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: reply } });
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: reply, usage: { input_tokens: 5, output_tokens: 3 } } });
});
`,
        'utf8',
      );
      const agyBin = { path: process.execPath, prefixArgs: [standInScript], needsShell: false };
      const agyEnv: NodeJS.ProcessEnv = { ...process.env, AOS_FIXTURE_ROOT: fixtureRoot };
      const workdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-agy-pass'));
      const opts = parseAgyArgs(['--workdir', workdir, '--model', 'gemini-fixture-high', '--max-turns', '4', '--max-processes', '12']);

      const { ok, receipt } = await executeCheckAgyPerTurn(opts, {
        pollIntervalMs: 25,
        agySettingsPath: agyPaths.settings,
        providerConfig: { antigravityBinary: 'definitely-not-a-real-binary-aos-agy' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            antigravity: { bin: agyBin, resolveBin: () => agyBin },
            antigravityPerTurn: { bin: agyBin, paths: agyPaths, env: agyEnv },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'antigravity' ? agyBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'antigravity' ? agyBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'antigravity' ? agyBin : undefined));
        },
      });

      expect(ok).toBe(true);
      expect(receipt.status).toBe('PASS');
      expect(receipt.driverMode).toBe('antigravity-perturn');
      expect(receipt.acpChecked).toBe(false);
      expect(receipt.checks.standardTurn1.ok).toBe(true);
      expect(receipt.checks.standardTurn2).toMatchObject({ ok: true, recalledCodeword: true, permissionsAnswered: 0 });
      expect(receipt.checks.projectRestricted.ok).toBe(true);
      expect(receipt.checks.restartContinuity).toMatchObject({ ok: true, recalledCodeword: true });
      expect(receipt.checks.globalSettingsUnchanged.ok).toBe(true);
      expect(receipt.unexpectedRequests).toEqual([]);
      expect(receipt.limits.turnsUsed).toBe(4);
      expect(receipt.limits.processesStarted).toBeGreaterThanOrEqual(4);
      expect(receipt.limits.processesStarted).toBeLessThanOrEqual(receipt.limits.maxProcesses);
      expect(receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(workdir)).toBe(false);
    } finally {
      guard.restore();
    }
  }, 60_000);

  it('Check 4 (check-inhost-tools.mjs) rehearsal: PASS with real scratch-vault vault_read + show_question input, and FAIL on unexpected approval', async () => {
    const guard = createNoLiveCliSpawnGuard();
    try {
      const fakeBin = { path: process.execPath, prefixArgs: ['-e', 'process.exit(0)'], needsShell: false };

      // 1. PASS rehearsal
      const passWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-inhost-pass'));
      const passState = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const passRes = await executeCheckInHostTools(parseInHostArgs(['--workdir', passWorkdir, '--provider', 'codex']), {
        pollIntervalMs: 20,
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory: createCodexRehearsalTransport({ state: passState, inHostToolsMode: true }),
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });
      expect(passRes.ok).toBe(true);
      expect(passRes.receipt.status).toBe('PASS');
      expect(passRes.receipt.checks.watcherOutsideExclusion.ok).toBe(true);
      expect(passRes.receipt.checks.vaultHostTool).toMatchObject({ ok: true, markerRetrieved: true });
      expect(passRes.receipt.checks.showQuestionTurn.ok).toBe(true);
      expect(passRes.receipt.checks.showQuestionTurn.replyPreview).toContain('Blue');
      expect(passRes.receipt.checks.inHostToolsEvidence).toMatchObject({ ok: true, vaultToolCalled: true, showQuestionCalled: true });
      expect(passRes.receipt.checks.restartContinuity.ok).toBe(true);
      expect(passRes.receipt.unexpectedRequests).toEqual([]);
      expect(passRes.receipt.limits.processesStarted).toBeLessThanOrEqual(passRes.receipt.limits.maxProcesses);
      expect(passRes.receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(passWorkdir)).toBe(false);

      // 2. Unexpected approval during Turn 2 -> DENIED & FAILS Check 4!
      const badWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-r2-inhost-bad'));
      const badState = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const badRes = await executeCheckInHostTools(parseInHostArgs(['--workdir', badWorkdir, '--provider', 'codex']), {
        pollIntervalMs: 20,
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory: createCodexRehearsalTransport({
                state: badState,
                inHostToolsMode: true,
                emitUnexpectedApprovalOnQuestionTurn: true,
              }),
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });
      expect(badRes.ok).toBe(false);
      expect(badRes.receipt.status).toBe('FAIL');
      expect(badRes.receipt.failureCode).toBe('UNEXPECTED_PENDING_REQUEST');
      expect(badRes.receipt.unexpectedRequests).toHaveLength(1);
      expect(badRes.receipt.unexpectedRequests[0].decision).toBe('deny');
      expect(badRes.receipt.tempCleanup.cleaned).toBe(true);
      expect(fs.existsSync(badWorkdir)).toBe(false);
    } finally {
      guard.restore();
    }
  }, 45_000);
});

describe('Live-Check R5 — Documentation Covers External Watchdog, spawnSync Caveat, R1, R3 & R4', () => {
  it.skip('all four LIVE-CHECK runbooks include job.mjs --minutes 6 watchdog, spawnSync caveat, and zero decisions[0] fallback', () => {
    const docs = [
      'LIVE-CHECK-1-CODEX.md',
      'LIVE-CHECK-2-CLAUDE.md',
      'LIVE-CHECK-3-AGY-PERTURN.md',
      'LIVE-CHECK-4-INHOST-TOOLS.md',
    ];
    for (const doc of docs) {
      const text = fs.readFileSync(path.join(DOCS_DIR, doc), 'utf8');
      expect(text, `${doc} missing job.mjs --minutes 6`).toContain('node scripts/job.mjs run --class light --minutes 6 --');
      expect(text, `${doc} missing spawnSync caveat`).toContain('spawnSync');
      expect(text, `${doc} missing ChildProcess.prototype.spawn note`).toContain('ChildProcess.prototype.spawn');
      expect(text, `${doc} missing zero decisions[0] note`).toMatch(/decisions\[0\]/);
      expect(text, `${doc} missing leftInProviderStore note`).toContain('leftInProviderStore');
      expect(text, `${doc} missing stripInheritedClaudeAnthropicEnv note`).toContain('stripInheritedClaudeAnthropicEnv');
      expect(text, `${doc} missing strippedEnvVarNames note`).toContain('strippedEnvVarNames');
    }
    const doc1 = fs.readFileSync(path.join(DOCS_DIR, 'LIVE-CHECK-1-CODEX.md'), 'utf8');
    expect(doc1).toContain('R3 continuation');
    expect(doc1).toContain('inspectCodexIndexThreadsForProject');
    expect(doc1).toContain('codexIndexCheck');
  });
});

describe('Live Check 2 Fix — Runner FAIL leftInProviderStore & CLAUDE*/ANTHROPIC* Env Stripping', () => {
  it('emits leftInProviderStore on both thrown Turn-2 FAIL reports and ok:false FAIL receipts (with sessionId, nativeId, storeFolder, transcriptPath)', async () => {
    const guard = createNoLiveCliSpawnGuard();
    const errorLines: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorLines.push(args.map((a) => String(a)).join(' '));
    });
    try {
      const fakeBin = { path: process.execPath, label: 'stand-in', kind: 'installed' as const, needsShell: false };

      // 1. Thrown Turn-2 failure in executeCheckClaude -> failureReport printed to stderr includes leftInProviderStore!
      const claudeWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc2-fail-claude'));
      const claudeNativeId = '11111111-2222-4333-8444-555555555555';
      let turnIndex = 0;
      const claudeFactory: ClaudeQueryFactory = async (input, launchOpts) => {
        const outQueue: any[] = [];
        const waiters: Array<(r: IteratorResult<any>) => void> = [];
        let closed = false;
        const push = (ev: any) => {
          if (closed) return;
          const w = waiters.shift();
          if (w) w({ value: ev, done: false });
          else outQueue.push(ev);
        };
        void (async () => {
          for await (const msg of input) {
            turnIndex += 1;
            if (turnIndex === 1) {
              push({
                type: 'system',
                subtype: 'init',
                session_id: claudeNativeId,
                cwd: launchOpts.cwd,
                tools: ['Read', 'Edit', 'Write'],
                apiKeySource: 'none',
              });
              push({
                type: 'assistant',
                user_message_uuid: msg.uuid,
                message: { id: 'm1', content: [{ type: 'text', text: 'LATTICE_LC2_TURN1' }] },
              });
              push({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
            } else {
              // Fail Turn 2 cleanly (no approval asked) so executeCheckClaude throws!
              push({
                type: 'result',
                subtype: 'error_during_execution',
                is_error: true,
                errors: ['Simulated Turn 2 failure'],
                user_message_uuid: msg.uuid,
              });
            }
          }
        })();
        const handle: ClaudeQueryHandle = {
          binary: launchOpts.binary,
          accountInfo: async () => ({ apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'none' }),
          interrupt: async () => ({ still_queued: [] }),
          close: async () => {
            closed = true;
            while (waiters.length) waiters.shift()!({ value: undefined, done: true });
          },
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (outQueue.length > 0) return Promise.resolve({ value: outQueue.shift()!, done: false });
              if (closed) return Promise.resolve({ value: undefined, done: true });
              return new Promise<IteratorResult<any>>((resolve) => waiters.push(resolve));
            },
          }),
        };
        return handle;
      };

      let thrownErr: any;
      try {
        await executeCheckClaude(parseClaudeArgs(['--workdir', claudeWorkdir]), {
          pollIntervalMs: 20,
          providerConfig: { claudeBinary: 'definitely-not-a-real-binary-aos-claude' },
          nativeHostsOptions: {
            defaultV3DriversOptions: {
              claude: {
                installedBinary: fakeBin,
                queryFactory: claudeFactory,
                cliChecker: async () => ({ turnCheck: { supported: true }, version: '2.1.285' }),
                binaryVerifier: async () => ({ version: '2.1.285' }),
              },
            },
          },
          onContextCreated: (ctx: any) => {
            vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'claude' ? fakeBin : undefined));
            vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'claude' ? fakeBin : undefined));
            vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'claude' ? fakeBin : undefined));
          },
        });
      } catch (err) {
        thrownErr = err;
      }
      expect(thrownErr).toBeDefined();
      const failureReport = thrownErr?.failureReport ?? JSON.parse(errorLines.find((l) => l.includes('"status": "FAIL"')) ?? '{}');
      expect(failureReport.status).toBe('FAIL');
      expect(Array.isArray(failureReport.leftInProviderStore)).toBe(true);
      expect(failureReport.leftInProviderStore).toHaveLength(1);
      const expectedEncoded = encodeClaudeProjectDirName(path.join(claudeWorkdir, 'project'));
      expect(failureReport.leftInProviderStore[0]).toMatchObject({
        provider: 'claude',
        nativeId: claudeNativeId,
        encodedProjectDir: expectedEncoded,
      });
      expect(failureReport.leftInProviderStore[0].sessionId).toBeTruthy();
      expect(failureReport.leftInProviderStore[0].storeFolder).toContain(expectedEncoded);
      expect(failureReport.leftInProviderStore[0].transcriptPath).toContain(`${claudeNativeId}.jsonl`);
      expect(findSecretPatterns(failureReport)).toEqual([]);
      expect(fs.existsSync(claudeWorkdir)).toBe(false);

      // 2. ok:false FAIL receipt in executeCheckCodex -> receipt.leftInProviderStore includes exact Codex thread & storeFolder!
      const codexWorkdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc2-fail-codex'));
      const codexState = { nextTurn: 0, cancelCalled: false, renameCalls: 0, serverReqAnswers: [] as Array<{ id: number; res: any }> };
      const codexFail = await executeCheckCodex(parseCodexArgs(['--workdir', codexWorkdir]), {
        pollIntervalMs: 20,
        cancelPollMs: 20,
        cancelSettlePollMs: 20,
        codexHome: path.join(codexWorkdir, 'no-codex-home'),
        providerConfig: { codexBinary: 'definitely-not-a-real-binary-aos-codex' },
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            codex: {
              binary: fakeBin,
              confinedSetup: fixtureSetup,
              transportFactory: createCodexRehearsalTransport({ state: codexState, failThreadNameSet: true }),
              schemaValidator: async () => ({ version: '0.167.0' }),
            },
          },
        },
        onContextCreated: (ctx: any) => {
          vi.spyOn(ctx.providers, 'resolve').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveNonBlocking').mockImplementation((p: string) => (p === 'codex' ? fakeBin : undefined));
          vi.spyOn(ctx.providers, 'resolveAsync').mockImplementation(async (p: string) => (p === 'codex' ? fakeBin : undefined));
        },
      });
      expect(codexFail.ok).toBe(false);
      expect(codexFail.receipt.status).toBe('FAIL');
      expect(codexFail.receipt.leftInProviderStore).toHaveLength(1);
      expect(codexFail.receipt.leftInProviderStore[0]).toMatchObject({
        provider: 'codex',
        sessionId: codexFail.receipt.sessionId,
        nativeId: codexFail.receipt.codexThreadId,
      });
      expect(codexFail.receipt.leftInProviderStore[0].storeFolder).toMatch(/\.codex[\\/]sessions$/i);
      expect(describeProviderStoreArtifact({ provider: 'antigravity', sessionId: 's1', nativeId: 'ag-1' }).storeFolder).toMatch(/antigravity-cli$/i);
    } finally {
      errSpy.mockRestore();
      guard.restore();
    }
  }, 45_000);

  it('strips inherited CLAUDE* and ANTHROPIC* env vars in openLiveContext, records names only (never values), and restores on close', async () => {
    const saved = new Map<string, string | undefined>();
    const injected: Record<string, string> = {
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'nested-cli-sentinel-val-alpha',
      ANTHROPIC_API_KEY: 'sk-ant-sentinel-do-not-leak-0123456789abcdef',
      ANTHROPIC_BASE_URL: 'https://sentinel-proxy.invalid/v1',
    };
    for (const [k, v] of Object.entries(injected)) {
      saved.set(k, process.env[k]);
      process.env[k] = v;
    }

    const workdir = registerTempCleanup(makeFreshNonExistentTmpPath('lattice-lc2-env-strip'));
    let handle: any;
    try {
      // Unit check on helper directly with synthetic env map.
      const synthEnv: Record<string, string> = { ...injected, KEEP_ME: 'untouched' };
      const unitStrip = stripInheritedClaudeAnthropicEnv(synthEnv);
      expect(unitStrip.strippedNames).toEqual([
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_BASE_URL',
        'CLAUDECODE',
        'CLAUDE_CODE_ENTRYPOINT',
      ]);
      expect(synthEnv.CLAUDECODE).toBeUndefined();
      expect(synthEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(synthEnv.KEEP_ME).toBe('untouched');
      unitStrip.restore();
      expect(synthEnv.ANTHROPIC_API_KEY).toBe(injected.ANTHROPIC_API_KEY);
      expect(synthEnv.CLAUDECODE).toBe('1');

      // Integration check on openLiveContext -> stripped while open, restored on close, zero values logged!
      handle = await openLiveContext({
        scriptRelPath: 'scripts/live-checks/check-claude.mjs',
        workdir,
        provider: 'claude',
        wiringOnly: true,
      });
      for (const k of Object.keys(injected)) {
        expect(process.env[k], `${k} must be stripped while live context is open`).toBeUndefined();
      }
      expect(handle.strippedEnvVarNames).toEqual(
        expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']),
      );
      const serializedNames = JSON.stringify({ strippedEnvVarNames: handle.strippedEnvVarNames });
      for (const v of Object.values(injected)) {
        if (v.length > 2) expect(serializedNames).not.toContain(v);
      }
      expect(findSecretPatterns(serializedNames)).toEqual([]);

      await handle.close();
      handle = undefined;
      for (const [k, v] of Object.entries(injected)) {
        expect(process.env[k], `${k} must be restored on close`).toBe(v);
      }
    } finally {
      if (handle) await handle.close().catch(() => {});
      for (const [k, prev] of saved.entries()) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  }, 20_000);
});

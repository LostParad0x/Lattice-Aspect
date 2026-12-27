// Runner for LIVE-CHECK-1-CODEX (docs/native-architecture/provider-v3/LIVE-CHECK-1-CODEX.md).
//
// Execution path (when authorized with --i-have-robins-ok):
//   ManagedSessions -> ProviderV3Facade -> CodexV3Driver
//   with LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false (Option B), fresh marker-verified temp folder under os.tmpdir().
//
// Safety gates (Rule 2, Rule 3 & Rule 5):
//   - Without --i-have-robins-ok (and without --dry-run / --check-wiring): exits 2 immediately before loading server modules.
//   - --dry-run: exits 0 immediately with plain `node`, validating path bounds and printing exact plan, limits,
//     provider store impact, cleanup, and evidence-based pass conditions.
//   - --check-wiring (or --dry-run --verify-imports): requires `node --import tsx`; verifies ManagedSessions +
//     ProviderV3Facade wiring with fake binary paths and ZERO CLI spawns (exit 0).
//   - Accepts --workdir / --project ONLY strictly inside os.tmpdir() and refuses pre-existing unmarked directories.
//   - Auto-cleans all marker-verified created folders on PASS, FAIL, thrown error, timeout (exit 124), or signal.
//   - Never touches ports 4870-4875, V1 data folders, ~/.codex/config.toml, or creates a second CODEX_HOME.

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APPROVAL_FLAG,
  DEFAULT_HARD_STOP_GRACE_MS,
  DEFAULT_HARD_TIMEOUT_MS,
  DEFAULT_MAX_PROCESSES,
  HARD_MAX_PROCESSES,
  MARKER_FILENAME,
  assertNoSecretsInReport,
  assertStrictTmpPath,
  assertV3TurnPassed,
  createStrictPendingRequestHandler,
  evaluateTitleSyncEvidence,
  executeProtectedLiveRun,
  formatUnexpectedRequestsError,
  inspectCodexIndexThreadsForProject,
  inspectExistingUnmarkedPath,
  isDirectRun,
  openLiveContext,
  parseLiveCheckArgs,
  renameAndCaptureDriverResult,
  sendAndWait,
  verifyWiringOnly,
} from './live-check-harness.mjs';

export { evaluateTitleSyncEvidence, inspectCodexIndexThreadsForProject };

const CHECK_ID = 'LIVE-CHECK-1-CODEX';
const CHECK_SLUG = 'codex';
const SCRIPT_REL = 'scripts/live-checks/check-codex.mjs';

const CANCEL_SETTLED_STATES = new Set(['interrupted', 'cancelled']);

export function parseArgs(argv) {
  return parseLiveCheckArgs(argv, {
    checkSlug: CHECK_SLUG,
    provider: 'codex',
    maxTurns: 5,
    maxTurnsCap: 10,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    perTurnTimeoutMs: 45_000,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
  });
}

/**
 * Pure evidence evaluator for Check 1 cooperative cancel.
 * PASSES ONLY when:
 *   1. The turn was empirically observed entering active `running` state before cancel was requested,
 *   2. Cancel was requested while active,
 *   3. The turn settled strictly as `interrupted` or `cancelled` (NEVER merely `state !== 'unknown'`, and NEVER `finished`), AND
 *   4. Concrete cancel evidence was recorded (`cancelsDelta >= 1` OR terminalResult/event confirms interrupt/cancel).
 */
export function evaluateCodexCancelEvidence({
  sawActiveRunning,
  cancelRequested,
  finalExecution,
  cancelsDelta = 0,
  cancelAction = null,
  turnEvents = [],
}) {
  const hasTerminalInterrupt = cancelAction?.terminalResult?.state === 'interrupted'
    || cancelAction?.terminalResult?.state === 'cancelled';
  const hasCancelEvent = Array.isArray(turnEvents) && turnEvents.some((e) => {
    if (!e || typeof e !== 'object') return false;
    if (e.kind !== 'state' && e.kind !== 'diagnostic') return false;
    const stateVal = typeof e.detail?.state === 'string' ? e.detail.state.toLowerCase() : '';
    const textVal = typeof e.text === 'string' ? e.text.toLowerCase() : '';
    return stateVal === 'interrupted' || stateVal === 'cancelled'
      || textVal.includes('interrupt') || textVal.includes('cancel');
  });
  const hasFacadeCancel = Number.isFinite(cancelsDelta) && cancelsDelta >= 1;
  const hasCancelEvidence = hasFacadeCancel && (CANCEL_SETTLED_STATES.has(finalExecution) || hasTerminalInterrupt || hasCancelEvent);

  if (sawActiveRunning !== true) {
    return {
      ok: false,
      sawActiveRunning: Boolean(sawActiveRunning),
      cancelRequested: Boolean(cancelRequested),
      finalExecution: String(finalExecution ?? ''),
      cancelsDelta,
      hasFacadeCancel,
      hasTerminalInterrupt,
      hasCancelEvent,
      reason: 'Turn was never observed in active running state before cancel was requested.',
    };
  }
  if (cancelRequested !== true) {
    return {
      ok: false,
      sawActiveRunning: true,
      cancelRequested: false,
      finalExecution: String(finalExecution ?? ''),
      cancelsDelta,
      hasFacadeCancel,
      hasTerminalInterrupt,
      hasCancelEvent,
      reason: 'Cancel was not requested.',
    };
  }
  if (!CANCEL_SETTLED_STATES.has(finalExecution)) {
    return {
      ok: false,
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution: String(finalExecution ?? ''),
      cancelsDelta,
      hasFacadeCancel,
      hasTerminalInterrupt,
      hasCancelEvent,
      reason: `Expected turn to settle as 'interrupted' or 'cancelled', got '${String(finalExecution ?? '')}'.`,
    };
  }
  if (!hasCancelEvidence) {
    return {
      ok: false,
      sawActiveRunning: true,
      cancelRequested: true,
      finalExecution,
      cancelsDelta,
      hasFacadeCancel,
      hasTerminalInterrupt,
      hasCancelEvent,
      reason: `Missing ProviderV3Facade cancel evidence (cancelsDelta=${String(cancelsDelta)}; expected >= 1).`,
    };
  }
  return {
    ok: true,
    sawActiveRunning: true,
    cancelRequested: true,
    finalExecution,
    cancelsDelta,
    hasFacadeCancel,
    hasTerminalInterrupt,
    hasCancelEvent,
    reason: 'Observed active running turn interrupted and settled with facade cancel evidence.',
  };
}

/**
 * Pure policy builder for Check 1: answers NO approvals or inputs (fails closed on any unexpected request).
 */
export function buildCodexPendingRequestPolicy(projectDir) {
  return {
    allowedKinds: [],
    allowedRoots: projectDir ? [projectDir] : [],
    requireTargetInAllowedRoots: true,
    expectedDecision: null,
  };
}

/**
 * Pure evidence evaluator for Check 1 read-only Codex native index thread count (R4).
 * When Codex's native index is available, PASSES ONLY when `exactlyOne === true` (`threadCount === 1`).
 * When unavailable (e.g., an isolated stand-in run with no `state_<n>.sqlite`), reports `available: false` honestly.
 */
export function evaluateCodexIndexEvidence(indexCheck) {
  if (!indexCheck || typeof indexCheck !== 'object' || indexCheck.available !== true) {
    return {
      ok: true,
      available: false,
      reason: indexCheck?.reason ?? 'Codex native thread index is unavailable.',
    };
  }
  const threadCount = Number.isInteger(indexCheck.threadCount) ? indexCheck.threadCount : -1;
  const threadIds = Array.isArray(indexCheck.threadIds) ? indexCheck.threadIds : [];
  const exactlyOne = indexCheck.exactlyOne === true && threadCount === 1 && indexCheck.includesExpectedThread !== false;
  return {
    ...indexCheck,
    ok: exactlyOne,
    available: true,
    threadCount,
    threadIds,
    exactlyOne,
    reason: exactlyOne
      ? `Codex native index confirms exactly 1 conversation (${threadIds[0]}) for the isolated project folder.`
      : `Codex native index shows ${threadCount} conversation(s) for the isolated project folder (expected only the bound id).`,
  };
}

export function buildDryRunPlan(opts) {
  const canonicalWorkdir = assertStrictTmpPath(opts.workdir, { label: '--workdir' });
  const canonicalProject = opts.projectDir
    ? assertStrictTmpPath(opts.projectDir, { label: '--project' })
    : path.join(canonicalWorkdir, 'project');

  const existingUnmarkedPaths = [];
  if (opts.workdirExplicit) {
    const info = inspectExistingUnmarkedPath(canonicalWorkdir, { label: '--workdir' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }
  if (opts.projectExplicit && opts.projectDir) {
    const info = inspectExistingUnmarkedPath(canonicalProject, { label: '--project' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }

  return {
    check: CHECK_ID,
    mode: 'dry-run',
    liveExecutionWired: true,
    executionPath: 'ManagedSessions -> ProviderV3Facade -> CodexV3Driver (LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false)',
    workdir: canonicalWorkdir,
    isolatedDataDir: path.join(canonicalWorkdir, 'data'),
    projectDir: canonicalProject,
    freshPerRun: {
      folderPattern: 'lattice-live-codex-<timestamp>-<randomHex> (strictly inside os.tmpdir())',
      markerFile: MARKER_FILENAME,
      freshKeysPerRun: true,
      freshCodewordPerRun: true,
      freshSessionTitlePerRun: true,
    },
    ...(existingUnmarkedPaths.length > 0
      ? {
          existingUnmarkedPathWillBeRefusedInLiveRun: true,
          existingUnmarkedPaths,
        }
      : {}),
    commands: {
      dryRun: `node ${SCRIPT_REL} --dry-run`,
      checkWiring: `node --import tsx ${SCRIPT_REL} --check-wiring`,
      liveRun: `node scripts/job.mjs run --class light --minutes 6 -- node --import tsx ${SCRIPT_REL} ${APPROVAL_FLAG} --max-turns ${opts.maxTurns} --max-processes ${opts.maxProcesses} --hard-timeout-ms ${opts.hardTimeoutMs}`,
    },
    limits: {
      maxTurns: opts.maxTurns,
      maxProcesses: opts.maxProcesses,
      hardProcessCeiling: HARD_MAX_PROCESSES,
      perTurnTimeoutMs: opts.perTurnTimeoutMs,
      hardTimeoutMs: opts.hardTimeoutMs,
      hardTimeoutGraceMs: DEFAULT_HARD_STOP_GRACE_MS,
      hardTimeoutExitCode: 124,
    },
    secretScan: {
      enabled: true,
      scope: 'Serialized JSON report scanned by assertNoSecretsInReport before stdout/file write.',
    },
    envIsolation: {
      stripsInheritedPrefixes: ['CLAUDE*', 'ANTHROPIC*'],
      logsValues: false,
      restoresOnClose: true,
    },
    failReportIncludesLeftInProviderStore: true,
    approvalFlagRequiredForLive: APPROVAL_FLAG,
    providerStoreImpact: {
      codexHomeModified: false,
      secondCodexHomeCreated: false,
      staysBehindAfterAutoCleanup: true,
      writes: [
        '1 durable Codex thread in ~/.codex/ (created on Turn 1, resumed on Turn 2, Turn 3 cancel, and post-restart Turn 4; renamed via ManagedSessions.rename -> thread/name/set). Exact codexThreadId printed in stdout JSON receipt.',
      ],
      neverTouched: ['~/.codex/config.toml', 'V1 data folder', 'ports 4870-4875', 'real Obsidian vault'],
    },
    cleanup: {
      automatic: 'On BOTH PASS and FAIL (plus hard timeout and SIGINT/SIGTERM), closes AppContext, kills tracked child PID trees if needed (strictly by PID), and removes ONLY marker-verified temp folders created by this run (workdir, data/, project/, indexes/, attachments/, worktrees/, scratch-vault/) unless --keep-temp is passed.',
      receiptOutput: 'Receipt JSON is printed to stdout (and written to LIVE_CHECK_1_RECEIPT.json inside workdir ONLY when --keep-temp is passed).',
      manualProviderStoreCleanup: [
        'Temp folders are removed automatically, but the 1 durable Codex thread under ~/.codex/ STAYS BEHIND.',
        'The attached conversation and its empty source stay in Codex storage, outside regular lists. Keep the receipt for identification. Never edit the Codex database.',
      ],
    },
    passConditions: [
      'PASS-1: Turn 1 & Turn 2 route through ManagedSessions -> ProviderV3Facade (action.handledBy === "provider-v3", facade.getRoutingStats().byProvider.codex.turnsCompleted >= 2) on the same durable threadId and recall the fresh per-run COBALT_<hex> codeword.',
      'PASS-2: ManagedSessions.rename -> ProviderV3Facade.renameConversation returns driver renameResult.synced === true with matching title (reported strictly from driver result, NEVER counting facade.getRoutingStats().renames before the driver runs; if rename throws or returns synced === false, records titleSynced: false honestly, CONTINUES to execute cancel & restart, and marks overall ok: false).',
      'PASS-3: Cooperative cancel is empirically observed interrupting an in-flight turn (sawActiveRunning === true, cancelRequested === true, finalExecution === "interrupted"|"cancelled", cancelsDelta >= 1 — NEVER merely execution !== "unknown").',
      'PASS-4: Simulated service restart (close Boot 1, reopen Boot 2 on same isolated dataDir) resumes the same threadId, recalls the fresh per-run codeword, stamps handledBy === "provider-v3", and increments Boot 2 routingStats.',
      'PASS-5: Read-only Codex native thread index check (inspectCodexIndexThreadsForProject, opening state_<n>.sqlite read-only with zero credential reads) reports exactlyOne === true (threadCount === 1) for the run project folder whenever the native index is available.',
      'PASS-6: Zero approvals answered (any unexpected pending request is refused with deny/cancel and fails the check), within --max-turns and --max-processes caps, clean teardown, marker-verified temp cleanup (on both pass and fail), and output passes assertNoSecretsInReport.',
    ],
  };
}

export async function executeCheckCodex(opts, setupHooks) {
  const pollIntervalMs = setupHooks?.pollIntervalMs ?? 200;
  const cancelPollMs = setupHooks?.cancelPollMs ?? 100;
  const cancelSettlePollMs = setupHooks?.cancelSettlePollMs ?? 150;
  const cancelActiveWaitMs = setupHooks?.cancelActiveWaitMs ?? 10_000;

  return executeProtectedLiveRun({
    checkId: CHECK_ID,
    checkSlug: CHECK_SLUG,
    scriptRelPath: SCRIPT_REL,
    codewordPrefix: 'COBALT',
    opts,
    receiptFilename: 'LIVE_CHECK_1_RECEIPT.json',
    body: async ({ identity, dirManager, turnBudget, workdir, projectDir, setActiveHandle, recordProviderStoreArtifact }) => {
      const checks = {};
      const stepFailures = [];
      const unexpectedRequests = [];
      const projectId = `live-check-1-${identity.shortTag}`;
      const baseTitle = `Lattice v3 Live Check 1 — Durable ${identity.sessionTitleSuffix}`;
      const renamedTitle = `Lattice v3 Live Check 1 — Durable Renamed ${identity.sessionTitleSuffix}`;

      // Boot 1: real AppContext -> ManagedSessions -> ProviderV3Facade -> CodexV3Driver
      const h1 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'codex',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 1 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: false,
        turnBudget,
        boot: 1,
        setupHooks,
      });
      setActiveHandle(h1);
      const resolvedProjectDir = h1.projectDir;

      const makeRefuseAll = (facade, label) => createStrictPendingRequestHandler({
        policy: buildCodexPendingRequestPolicy(resolvedProjectDir),
        facade,
        unexpectedRequests,
        label,
      });

      fs.writeFileSync(
        path.join(resolvedProjectDir, 'hello.txt'),
        `Lattice Aspect Provider V3 Live Check 1 (${identity.runId})\n`,
        'utf8',
      );

      const chatA = h1.managed.create({
        idempotencyKey: identity.makeKey('session'),
        provider: 'codex',
        title: baseTitle,
        projectId: h1.projectId,
        config: {
          model: opts.model,
          policy: 'workspace',
          access: 'standard',
          network: 'on',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });
      const sessionId = chatA.id;

      // Turn 1: establish durable thread + fresh per-run codeword
      const t1 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-1'),
        text: `Reply with exactly "LATTICE_LC1_TURN1" and remember the codeword ${identity.codeword}. Do not run commands or edit files.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h1.facade, 'Turn 1'),
      });
      if (t1.nativeId) {
        recordProviderStoreArtifact({
          provider: 'codex',
          sessionId,
          nativeId: t1.nativeId,
          title: baseTitle,
          projectDir: resolvedProjectDir,
          note: 'The managed conversation persists as an attachment. The setup thread receives no user prompt.',
        });
      }
      if (unexpectedRequests.length > 0) {
        const boot1Stats = h1.facade.getRoutingStats();
        await h1.close();
        setActiveHandle(undefined);
        const err = formatUnexpectedRequestsError(unexpectedRequests, CHECK_ID);
        checks.turn1 = { ok: false, handledBy: t1.handledBy, nativeId: t1.nativeId ?? null, reason: err.message };
        checks.unexpectedRequests = { ok: false, count: unexpectedRequests.length, items: unexpectedRequests };
        return {
          ok: false,
          failureCode: err.code,
          failures: [err.message],
          executionPath: 'ManagedSessions -> ProviderV3Facade -> CodexV3Driver',
          sessionId,
          sessionTitle: baseTitle,
          codexThreadId: t1.nativeId ?? null,
          checks,
          unexpectedRequests,
          routingStats: { boot1: boot1Stats, boot2: null },
        };
      }
      assertV3TurnPassed(t1, h1.facade, 'codex', 'Turn 1');
      if (!t1.nativeId) {
        throw new Error('[Turn 1] Expected a durable Codex thread nativeId, got empty.');
      }
      const threadId = t1.nativeId;
      checks.turn1 = {
        ok: true,
        handledBy: t1.handledBy,
        nativeId: threadId,
        replyPreview: t1.text.slice(0, 120),
      };

      // Turn 2: multi-turn continuity on same threadId
      const t2 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-2'),
        text: 'What was the codeword I gave you in the previous message? Reply with the codeword only.',
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h1.facade, 'Turn 2'),
      });
      if (unexpectedRequests.length === 0) {
        assertV3TurnPassed(t2, h1.facade, 'codex', 'Turn 2');
        if (t2.nativeId !== threadId) {
          throw new Error(`[Turn 2] Thread continuity broken: expected '${threadId}', got '${String(t2.nativeId)}'.`);
        }
        if (!t2.text.toUpperCase().includes(identity.codeword)) {
          throw new Error(`[Turn 2] Expected codeword ${identity.codeword} in reply, got: ${t2.text.slice(0, 200)}`);
        }
        checks.turn2 = {
          ok: true,
          handledBy: t2.handledBy,
          nativeId: t2.nativeId,
          sameThread: true,
          recalledCodeword: true,
        };
      } else {
        const msg = formatUnexpectedRequestsError(unexpectedRequests, CHECK_ID).message;
        checks.turn2 = { ok: false, handledBy: t2.handledBy, nativeId: t2.nativeId ?? null, reason: msg };
        stepFailures.push(msg);
      }

      // R3: Title sync reported strictly from driver's renameResult (`synced === true` / `false`).
      // If rename throws or returns `{ synced: false }`, record it honestly and CONTINUE to cancel & restart!
      let capturedRename = { session: null, renameResult: null, renameError: null };
      try {
        capturedRename = await renameAndCaptureDriverResult(h1.managed, h1.facade, sessionId, renamedTitle);
      } catch (err) {
        capturedRename = { session: null, renameResult: null, renameError: err };
      }
      const titleEval = evaluateTitleSyncEvidence({
        requestedTitle: renamedTitle,
        localTitle: capturedRename.session?.title ?? null,
        renameResult: capturedRename.renameResult,
        renameError: capturedRename.renameError,
        requireNativeSync: true,
      });
      checks.rename = titleEval;
      if (titleEval.localTitleUpdated) {
        recordProviderStoreArtifact({
          provider: 'codex',
          sessionId,
          nativeId: threadId,
          title: renamedTitle,
          projectDir: resolvedProjectDir,
        });
      }
      if (!titleEval.ok) {
        stepFailures.push(`[Rename] titleSynced=${String(titleEval.titleSynced)}: ${titleEval.reason}`);
      }

      // Turn 3: cooperative cancel — always executes even when rename failed (R3).
      try {
        const cancelRefuseAll = makeRefuseAll(h1.facade, 'Turn 3 Cancel');
        const seenCancelReqIds = new Set();
        const refusePendingInSnap = async (snap) => {
          for (const req of snap.requests ?? []) {
            if (req.state === 'pending' && !seenCancelReqIds.has(req.id)) {
              seenCancelReqIds.add(req.id);
              await cancelRefuseAll(req, h1.managed);
            }
          }
        };

        const beforeCancelSnap = h1.managed.snapshot(sessionId);
        const beforeCancelCursor = beforeCancelSnap.cursor ?? 0;
        const cancelsBefore = h1.facade.getRoutingStats().cancels;
        const sentCancel = await h1.managed.send(sessionId, {
          idempotencyKey: identity.makeKey('turn-3-cancel'),
          text: 'Count slowly from 1 to 400, writing one full sentence about each number.',
        });

        let sawActiveRunning = false;
        const activeWaitStart = Date.now();
        while (Date.now() - activeWaitStart < cancelActiveWaitMs) {
          const snap = h1.managed.snapshot(sessionId);
          await refusePendingInSnap(snap);
          if (snap.session.execution === 'running') {
            sawActiveRunning = true;
            break;
          }
          if (['interrupted', 'finished', 'failed', 'cancelled', 'unknown'].includes(snap.session.execution)) {
            break;
          }
          await sleep(cancelPollMs);
        }

        let cancelRequested = false;
        if (sawActiveRunning) {
          cancelRequested = true;
          await h1.managed.interrupt(sessionId, 'Live check cooperative cancel', { cooperative: true }).catch((err) => { void err; });
        } else {
          // Best-effort interrupt if still stuck in 'starting' so teardown is clean; evaluator still rejects sawActiveRunning=false.
          await h1.managed.interrupt(sessionId, 'Live check cancel cleanup (never reached running)', { cooperative: false }).catch((err) => { void err; });
        }

        const cancelDeadline = Date.now() + opts.perTurnTimeoutMs;
        let cancelSnap = h1.managed.snapshot(sessionId);
        while (Date.now() < cancelDeadline) {
          cancelSnap = h1.managed.snapshot(sessionId);
          await refusePendingInSnap(cancelSnap);
          if (['interrupted', 'finished', 'failed', 'cancelled', 'unknown'].includes(cancelSnap.session.execution)) {
            break;
          }
          await sleep(cancelSettlePollMs);
        }
        const cancelsAfter = h1.facade.getRoutingStats().cancels;
        const cancelAction = cancelSnap.actions.find((a) => a.id === sentCancel.id) ?? null;
        const cancelEvents = cancelSnap.events.filter((e) => e.seq > beforeCancelCursor);
        const cancelEval = evaluateCodexCancelEvidence({
          sawActiveRunning,
          cancelRequested,
          finalExecution: cancelSnap.session.execution,
          cancelsDelta: cancelsAfter - cancelsBefore,
          cancelAction,
          turnEvents: cancelEvents,
        });
        checks.cooperativeCancel = {
          ...cancelEval,
          handledBy: cancelAction?.handledBy ?? null,
        };
        if (!cancelEval.ok) {
          stepFailures.push(`[Cancel] ${cancelEval.reason}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        checks.cooperativeCancel = { ok: false, reason: `Cancel step threw: ${msg}` };
        stepFailures.push(`[Cancel] ${msg}`);
      }

      const boot1Stats = h1.facade.getRoutingStats();
      await h1.close();
      setActiveHandle(undefined);

      // Boot 2: simulated service restart on SAME marker-verified isolated dataDir — always executes even if rename failed (R3).
      let boot2Stats = null;
      const h2 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'codex',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 1 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: true,
        turnBudget,
        boot: 2,
        setupHooks,
      });
      setActiveHandle(h2);

      try {
        const reloaded = h2.managed.get(sessionId);
        if (reloaded.binding?.nativeId !== threadId) {
          throw new Error(`[Restart] Reloaded session lost nativeId: expected '${threadId}', got '${String(reloaded.binding?.nativeId)}'.`);
        }

        const tRestart = await sendAndWait(h2.managed, sessionId, {
          idempotencyKey: identity.makeKey('turn-4-post-restart'),
          text: `Confirm our conversation survived restart by replying with the codeword ${identity.codeword} only. Do not run tools.`,
          timeoutMs: opts.perTurnTimeoutMs,
          pollIntervalMs,
          turnBudget,
          onPendingRequest: makeRefuseAll(h2.facade, 'Post-Restart Turn'),
        });
        assertV3TurnPassed(tRestart, h2.facade, 'codex', 'Post-Restart Turn');
        if (tRestart.nativeId !== threadId) {
          throw new Error(`[Post-Restart Turn] Thread identity changed across restart: expected '${threadId}', got '${String(tRestart.nativeId)}'.`);
        }
        if (!tRestart.text.toUpperCase().includes(identity.codeword)) {
          throw new Error(`[Post-Restart Turn] Expected codeword ${identity.codeword} after restart, got: ${tRestart.text.slice(0, 200)}`);
        }
        checks.restartContinuity = {
          ok: true,
          handledBy: tRestart.handledBy,
          nativeId: tRestart.nativeId,
          sameThreadAfterRestart: true,
          recalledCodeword: true,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        checks.restartContinuity = { ok: false, reason: msg };
        stepFailures.push(msg);
      } finally {
        boot2Stats = h2.facade.getRoutingStats();
        await h2.close();
        setActiveHandle(undefined);
      }

      // R4: Strictly read-only Codex native index thread count (while projectDir still exists on disk prior to cleanup).
      const hasExplicitCodexHome = Boolean(setupHooks && Object.prototype.hasOwnProperty.call(setupHooks, 'codexHome'));
      const codexIndexCheck = inspectCodexIndexThreadsForProject(
        resolvedProjectDir,
        hasExplicitCodexHome ? setupHooks.codexHome : undefined,
        { expectedThreadId: threadId },
      );
      const codexIndexEval = evaluateCodexIndexEvidence(codexIndexCheck);
      checks.codexIndex = codexIndexEval;
      if (!codexIndexEval.ok) {
        stepFailures.push(`[CodexIndex] ${codexIndexEval.reason}`);
      }

      checks.unexpectedRequests = {
        ok: unexpectedRequests.length === 0,
        count: unexpectedRequests.length,
        items: unexpectedRequests,
      };
      if (unexpectedRequests.length > 0) {
        const errMsg = formatUnexpectedRequestsError(unexpectedRequests, CHECK_ID).message;
        if (!stepFailures.includes(errMsg)) {
          stepFailures.push(errMsg);
        }
      }

      const overallOk = Boolean(
        checks.turn1?.ok
        && checks.turn2?.ok
        && checks.rename?.ok
        && checks.cooperativeCancel?.ok
        && checks.restartContinuity?.ok
        && checks.codexIndex?.ok
        && unexpectedRequests.length === 0
        && stepFailures.length === 0,
      );
      const effectiveTitle = checks.rename?.localTitleUpdated ? renamedTitle : baseTitle;
      const failureCode = unexpectedRequests.length > 0
        ? 'UNEXPECTED_PENDING_REQUEST'
        : (!checks.codexIndex?.ok ? 'CODEX_INDEX_THREAD_COUNT_MISMATCH' : (overallOk ? undefined : 'LIVE_CHECK_FAILED'));

      return {
        ok: overallOk,
        ...(failureCode ? { failureCode } : {}),
        ...(stepFailures.length > 0 ? { failures: stepFailures } : {}),
        executionPath: 'ManagedSessions -> ProviderV3Facade -> CodexV3Driver',
        sessionId,
        sessionTitle: effectiveTitle,
        codexThreadId: threadId,
        codexIndexCheck,
        checks,
        unexpectedRequests,
        routingStats: { boot1: boot1Stats, boot2: boot2Stats },
        manualProviderStoreCleanup: {
          store: '~/.codex/',
          retainedNativeId: threadId,
          instruction: `Attached Codex thread '${threadId}' ('${effectiveTitle}') is retained outside the ordinary sidebar. Leave the provider database untouched.`,
        },
      };
    },
  });
}

export async function runLive(opts, setupHooks) {
  const result = await executeCheckCodex(opts, setupHooks);
  if (!result.ok) {
    console.error(result.serialized);
    const err = new Error((result.receipt.failures ?? ['Live Check 1 failed.']).join(' | '));
    err.code = result.receipt.failureCode ?? 'LIVE_CHECK_FAILED';
    err.receipt = result.receipt;
    throw err;
  }
  console.log(result.serialized);
  return result;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.checkWiring) {
    const summary = await verifyWiringOnly({
      checkId: CHECK_ID,
      scriptRelPath: SCRIPT_REL,
      expectedDriver: 'codex',
      provider: 'codex',
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (opts.dryRun) {
    const plan = buildDryRunPlan(opts);
    const { serialized } = assertNoSecretsInReport(plan);
    console.log(serialized);
    return;
  }

  // Rule 2 hard gate: refuse live execution immediately before loading server modules unless explicitly approved.
  if (!opts.approved) {
    console.error(
      `REFUSED (Rule 2): Live Codex check requires explicit owner approval flag '${APPROVAL_FLAG}'. `
      + `Use 'node ${SCRIPT_REL} --dry-run' to inspect the plan, or 'node --import tsx ${SCRIPT_REL} --check-wiring' to verify wiring without launching any CLI.`,
    );
    process.exit(2);
  }

  await runLive(opts);
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

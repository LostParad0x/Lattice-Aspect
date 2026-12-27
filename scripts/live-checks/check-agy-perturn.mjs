// Runner for LIVE-CHECK-3-AGY-PERTURN (docs/native-architecture/provider-v3/LIVE-CHECK-3-AGY-PERTURN.md).
//
// HONEST DRIVER SCOPE:
//   This check exercises the Antigravity PER-TURN driver (`AntigravityPerTurnDriver`, invoked behind
//   `AcpDriver('antigravity')` because `agyAcpLiveVerified` defaults to `false` in
//   `server/providers/v3/drivers/acp-driver.ts`).
//   ACP (`agy acp`) is NOT checked by this runner (`driverMode: 'antigravity-perturn'`, `acpChecked: false`).
//
// Execution path (when authorized with --i-have-robins-ok):
//   ManagedSessions -> ProviderV3Facade -> AcpDriver('antigravity') [agyAcpLiveVerified=false] -> AntigravityPerTurnDriver
//   with LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false (Option B), fresh marker-verified temp folder under os.tmpdir().
//
// Safety gates (Rule 2, Rule 3 & Rule 5):
//   - Without --i-have-robins-ok (and without --dry-run / --check-wiring): exits 2 immediately before loading server modules.
//   - --dry-run: exits 0 immediately with plain `node`, validating path bounds and printing exact plan, limits,
//     honest per-turn scope, provider store impact, cleanup, and pass conditions.
//   - --check-wiring (or --dry-run --verify-imports): requires `node --import tsx`; verifies ManagedSessions +
//     ProviderV3Facade wiring with fake binary paths and ZERO CLI spawns (exit 0).
//   - Accepts --workdir / --project ONLY strictly inside os.tmpdir() and refuses pre-existing unmarked directories.
//   - Auto-cleans all marker-verified created folders on PASS, FAIL, thrown error, timeout (exit 124), or signal.
//   - Never touches ports 4870-4875, V1 data folders, or mutates global ~/.gemini/antigravity-cli/settings.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  executeProtectedLiveRun,
  formatUnexpectedRequestsError,
  inspectExistingUnmarkedPath,
  isDirectRun,
  openLiveContext,
  parseLiveCheckArgs,
  sendAndWait,
  sha256FileIfExists,
  verifyWiringOnly,
} from './live-check-harness.mjs';

const CHECK_ID = 'LIVE-CHECK-3-AGY-PERTURN';
const CHECK_SLUG = 'agy-perturn';
const SCRIPT_REL = 'scripts/live-checks/check-agy-perturn.mjs';

export const DRIVER_SCOPE = Object.freeze({
  driverMode: 'antigravity-perturn',
  driverClass: 'AntigravityPerTurnDriver',
  acpChecked: false,
  agyAcpLiveVerified: false,
  note: 'Exercises AntigravityPerTurnDriver (because agyAcpLiveVerified defaults to false in acp-driver.ts). Persistent ACP (`agy acp`) is NOT checked.',
});

export function parseArgs(argv) {
  return parseLiveCheckArgs(argv, {
    checkSlug: CHECK_SLUG,
    provider: 'antigravity',
    model: 'default',
    maxTurns: 4,
    maxTurnsCap: 8,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    perTurnTimeoutMs: 45_000,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
  });
}

/**
 * Strict R1 policy for Check 3 (AntigravityPerTurnDriver): all turns are text-only and
 * `interactiveApprovals === false`, so ZERO approvals/inputs are expected. Any unexpected
 * request is refused with `'deny'` (or `'cancel'`), never `req.decisions[0]`, and fails the check.
 */
export function buildAgyPendingRequestPolicy(projectDir) {
  return {
    allowedKinds: [],
    allowedRoots: projectDir ? [projectDir] : [],
    requireTargetInAllowedRoots: true,
    expectedDecision: null,
  };
}

export function evaluateSettingsHashUnchanged({ hashBefore, hashAfter }) {
  const unchanged = hashBefore === hashAfter;
  return {
    ok: unchanged,
    existedBefore: hashBefore !== null,
    existedAfter: hashAfter !== null,
    unchanged,
    reason: unchanged
      ? 'Global ~/.gemini/antigravity-cli/settings.json SHA-256 hash is unchanged.'
      : 'Global ~/.gemini/antigravity-cli/settings.json changed during Live Check 3!',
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
    driverMode: DRIVER_SCOPE.driverMode,
    driverClass: DRIVER_SCOPE.driverClass,
    acpChecked: false,
    agyAcpLiveVerified: false,
    scopeNote: DRIVER_SCOPE.note,
    executionPath: 'ManagedSessions -> ProviderV3Facade -> AcpDriver("antigravity") [agyAcpLiveVerified=false] -> AntigravityPerTurnDriver (LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false)',
    workdir: canonicalWorkdir,
    isolatedDataDir: path.join(canonicalWorkdir, 'data'),
    projectDir: canonicalProject,
    freshPerRun: {
      folderPattern: 'lattice-live-agy-perturn-<timestamp>-<randomHex> (strictly inside os.tmpdir())',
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
      globalSettingsMutated: false,
      staysBehindAfterAutoCleanup: true,
      writes: [
        'Up to 2 Antigravity CLI session records under ~/.gemini/antigravity-cli/ (1 Standard Local session + 1 Project Restricted session, both via AntigravityPerTurnDriver — NOT agy acp). Exact native session IDs printed in stdout JSON receipt.',
      ],
      neverTouched: ['~/.gemini/antigravity-cli/settings.json (SHA-256 verified unchanged)', 'V1 data folder', 'ports 4870-4875', 'real Obsidian vault'],
    },
    cleanup: {
      automatic: 'On BOTH PASS and FAIL (plus hard timeout and SIGINT/SIGTERM), closes AppContext, kills tracked child PID trees if needed (strictly by PID), and removes ONLY marker-verified temp folders created by this run (workdir, data/, project/, indexes/, attachments/, worktrees/, scratch-vault/) unless --keep-temp is passed.',
      receiptOutput: 'Receipt JSON is printed to stdout (and written to LIVE_CHECK_3_RECEIPT.json inside workdir ONLY when --keep-temp is passed).',
      manualProviderStoreCleanup: [
        'Temp folders are removed automatically, but up to 2 Antigravity CLI conversation records under ~/.gemini/antigravity-cli/ STAY BEHIND.',
        'To remove them manually: inspect ~/.gemini/antigravity-cli/ and delete ONLY the specific conversation records matching sessions.standard.nativeId and sessions.restricted.nativeId from the JSON receipt. Never touch settings.json or unrelated conversations.',
      ],
    },
    passConditions: [
      'PASS-1: Standard Local session runs Turn 1 & Turn 2 via AntigravityPerTurnDriver through ManagedSessions -> ProviderV3Facade (action.handledBy === "provider-v3", facade.getRoutingStats().byProvider.antigravity.turnsCompleted >= 2), preserves nativeId, and recalls the fresh per-run QUARTZ_<hex> codeword.',
      'PASS-2: Project Restricted read-only session completes cleanly via AntigravityPerTurnDriver with action.handledBy === "provider-v3".',
      'PASS-3: Simulated service restart (close Boot 1, reopen Boot 2 on same isolated dataDir) resumes the Standard Local session via AntigravityPerTurnDriver with handledBy === "provider-v3" and recalls the fresh per-run codeword.',
      'PASS-4: Global ~/.gemini/antigravity-cli/settings.json SHA-256 hash before === hash after.',
      'PASS-5: Receipt explicitly records driverMode="antigravity-perturn", acpChecked=false, agyAcpLiveVerified=false (ACP is NOT checked).',
      'PASS-6: Zero unexpected pending requests answered (refuses any unexpected request with deny/cancel, NEVER falling back to req.decisions[0], and fails the check), within --max-turns and --max-processes caps, clean teardown, marker-verified temp cleanup (on both pass and fail), and output passes assertNoSecretsInReport.',
    ],
  };
}

export async function executeCheckAgyPerTurn(opts, setupHooks) {
  const pollIntervalMs = setupHooks?.pollIntervalMs ?? 200;
  const agySettingsPath = typeof setupHooks?.agySettingsPath === 'string' && setupHooks.agySettingsPath.trim()
    ? setupHooks.agySettingsPath
    : path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  const settingsHashBefore = sha256FileIfExists(agySettingsPath);

  return executeProtectedLiveRun({
    checkId: CHECK_ID,
    checkSlug: CHECK_SLUG,
    scriptRelPath: SCRIPT_REL,
    codewordPrefix: 'QUARTZ',
    opts,
    receiptFilename: 'LIVE_CHECK_3_RECEIPT.json',
    body: async ({ identity, dirManager, turnBudget, workdir, projectDir, setActiveHandle, recordProviderStoreArtifact }) => {
      const checks = {};
      const unexpectedRequests = [];
      const projectId = `live-check-3-${identity.shortTag}`;
      const stdTitle = `Lattice v3 Live Check 3 — Standard Local Per-Turn ${identity.sessionTitleSuffix}`;
      const restrictedTitle = `Lattice v3 Live Check 3 — Project Restricted Per-Turn ${identity.sessionTitleSuffix}`;

      // Boot 1: real AppContext -> ManagedSessions -> ProviderV3Facade -> AntigravityPerTurnDriver (agyAcpLiveVerified=false)
      const h1 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'antigravity',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 3 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: false,
        turnBudget,
        boot: 1,
        setupHooks,
      });
      setActiveHandle(h1);

      fs.writeFileSync(
        path.join(h1.projectDir, 'note.txt'),
        `Lattice Aspect Provider V3 Live Check 3 Per-Turn (${identity.runId})\n`,
        'utf8',
      );

      // 1. Standard Local session (routes to AntigravityPerTurnDriver because agyAcpLiveVerified defaults to false)
      const stdSess = h1.managed.create({
        idempotencyKey: identity.makeKey('session-standard'),
        provider: 'antigravity',
        title: stdTitle,
        projectId: h1.projectId,
        config: {
          model: opts.model || 'default',
          policy: 'workspace',
          access: 'standard',
          network: 'on',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });
      const stdSessionId = stdSess.id;
      let stdNativeId = '';
      let restrictedSessionId = '';
      let restrictedNativeId = '';

      const failForUnexpectedRequests = async ({ handle, boot1Stats, boot2Stats = null }) => {
        const activeStats = handle ? handle.facade.getRoutingStats() : null;
        if (handle) {
          await handle.close();
          setActiveHandle(undefined);
        }
        const err = formatUnexpectedRequestsError(unexpectedRequests, CHECK_ID);
        checks.unexpectedRequests = { ok: false, count: unexpectedRequests.length, items: unexpectedRequests };
        return {
          ok: false,
          failureCode: err.code,
          failures: [err.message],
          driverMode: DRIVER_SCOPE.driverMode,
          driverClass: DRIVER_SCOPE.driverClass,
          acpChecked: false,
          agyAcpLiveVerified: false,
          scopeNote: DRIVER_SCOPE.note,
          executionPath: 'ManagedSessions -> ProviderV3Facade -> AcpDriver("antigravity") [agyAcpLiveVerified=false] -> AntigravityPerTurnDriver',
          sessions: {
            standard: { sessionId: stdSessionId, title: stdTitle, nativeId: stdNativeId },
            restricted: { sessionId: restrictedSessionId, title: restrictedTitle, nativeId: restrictedNativeId },
          },
          checks,
          unexpectedRequests,
          routingStats: { boot1: boot1Stats ?? activeStats, boot2: boot2Stats },
        };
      };

      const makeRefuseAll = (handle, label) => createStrictPendingRequestHandler({
        policy: buildAgyPendingRequestPolicy(handle.projectDir),
        facade: handle.facade,
        unexpectedRequests,
        label,
      });

      const t1 = await sendAndWait(h1.managed, stdSessionId, {
        idempotencyKey: identity.makeKey('std-turn-1'),
        text: `Reply with exactly "LATTICE_LC3_TURN1" and remember the codeword ${identity.codeword}. Do not edit files or run commands.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h1, 'Standard Turn 1'),
      });
      if (t1.nativeId) {
        stdNativeId = t1.nativeId;
        recordProviderStoreArtifact({
          provider: 'antigravity',
          sessionId: stdSessionId,
          nativeId: stdNativeId,
          title: stdTitle,
          projectDir: h1.projectDir,
          note: 'Standard Local per-turn session record under ~/.gemini/antigravity-cli/.',
        });
      }
      if (unexpectedRequests.length > 0) {
        checks.standardTurn1 = { ok: false, handledBy: t1.handledBy, nativeId: t1.nativeId ?? '' };
        return failForUnexpectedRequests({ handle: h1 });
      }
      assertV3TurnPassed(t1, h1.facade, 'antigravity', 'Standard Turn 1');
      stdNativeId = t1.nativeId ?? '';
      checks.standardTurn1 = {
        ok: true,
        handledBy: t1.handledBy,
        nativeId: stdNativeId,
        replyPreview: t1.text.slice(0, 120),
      };

      const t2 = await sendAndWait(h1.managed, stdSessionId, {
        idempotencyKey: identity.makeKey('std-turn-2'),
        text: 'What codeword did I just give you? Reply with the codeword only.',
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h1, 'Standard Turn 2'),
      });
      if (unexpectedRequests.length > 0) {
        checks.standardTurn2 = { ok: false, handledBy: t2.handledBy, nativeId: t2.nativeId ?? stdNativeId };
        return failForUnexpectedRequests({ handle: h1 });
      }
      assertV3TurnPassed(t2, h1.facade, 'antigravity', 'Standard Turn 2');
      if (stdNativeId && t2.nativeId && t2.nativeId !== stdNativeId) {
        throw new Error(`[Standard Turn 2] Session continuity broken: expected '${stdNativeId}', got '${t2.nativeId}'.`);
      }
      if (!t2.text.toUpperCase().includes(identity.codeword)) {
        throw new Error(`[Standard Turn 2] Expected codeword ${identity.codeword} in reply, got: ${t2.text.slice(0, 200)}`);
      }
      checks.standardTurn2 = {
        ok: true,
        handledBy: t2.handledBy,
        nativeId: t2.nativeId ?? stdNativeId,
        recalledCodeword: true,
        permissionsAnswered: 0,
      };

      // 2. Project Restricted session (AntigravityPerTurnDriver)
      const restrictedSess = h1.managed.create({
        idempotencyKey: identity.makeKey('session-restricted'),
        provider: 'antigravity',
        title: restrictedTitle,
        projectId: h1.projectId,
        config: {
          model: opts.model || 'default',
          policy: 'review',
          access: 'restricted',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });
      restrictedSessionId = restrictedSess.id;

      const tRestricted = await sendAndWait(h1.managed, restrictedSessionId, {
        idempotencyKey: identity.makeKey('restricted-turn-1'),
        text: 'Reply with exactly "LATTICE_LC3_RESTRICTED_OK". Do not edit files or run commands.',
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h1, 'Project Restricted Turn 1'),
      });
      if (tRestricted.nativeId) {
        restrictedNativeId = tRestricted.nativeId;
        recordProviderStoreArtifact({
          provider: 'antigravity',
          sessionId: restrictedSessionId,
          nativeId: restrictedNativeId,
          title: restrictedTitle,
          projectDir: h1.projectDir,
          note: 'Project Restricted per-turn session record under ~/.gemini/antigravity-cli/.',
        });
      }
      if (unexpectedRequests.length > 0) {
        checks.projectRestricted = { ok: false, handledBy: tRestricted.handledBy, nativeId: tRestricted.nativeId ?? '' };
        return failForUnexpectedRequests({ handle: h1 });
      }
      assertV3TurnPassed(tRestricted, h1.facade, 'antigravity', 'Project Restricted Turn 1');
      restrictedNativeId = tRestricted.nativeId ?? '';
      checks.projectRestricted = {
        ok: true,
        handledBy: tRestricted.handledBy,
        nativeId: restrictedNativeId,
        replyPreview: tRestricted.text.slice(0, 120),
      };

      const boot1Stats = h1.facade.getRoutingStats();
      await h1.close();
      setActiveHandle(undefined);

      // Boot 2: simulated service restart on SAME marker-verified isolated dataDir
      const h2 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'antigravity',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 3 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: true,
        turnBudget,
        boot: 2,
        setupHooks,
      });
      setActiveHandle(h2);

      const tRestart = await sendAndWait(h2.managed, stdSessionId, {
        idempotencyKey: identity.makeKey('std-post-restart'),
        text: `Confirm our conversation survived restart by repeating the codeword ${identity.codeword} only.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: makeRefuseAll(h2, 'Post-Restart Turn'),
      });
      if (unexpectedRequests.length > 0) {
        checks.restartContinuity = { ok: false, handledBy: tRestart.handledBy, nativeId: tRestart.nativeId ?? stdNativeId };
        return failForUnexpectedRequests({ handle: h2, boot1Stats, boot2Stats: h2.facade.getRoutingStats() });
      }
      assertV3TurnPassed(tRestart, h2.facade, 'antigravity', 'Post-Restart Turn');
      if (!tRestart.text.toUpperCase().includes(identity.codeword)) {
        throw new Error(`[Post-Restart Turn] Expected codeword ${identity.codeword} after restart, got: ${tRestart.text.slice(0, 200)}`);
      }
      checks.restartContinuity = {
        ok: true,
        handledBy: tRestart.handledBy,
        nativeId: tRestart.nativeId ?? stdNativeId,
        recalledCodeword: true,
      };
      checks.unexpectedRequests = { ok: true, count: 0, items: [] };

      const boot2Stats = h2.facade.getRoutingStats();
      await h2.close();
      setActiveHandle(undefined);

      const settingsHashAfter = sha256FileIfExists(agySettingsPath);
      const settingsEval = evaluateSettingsHashUnchanged({ hashBefore: settingsHashBefore, hashAfter: settingsHashAfter });
      checks.globalSettingsUnchanged = settingsEval;
      if (!settingsEval.ok) {
        throw new Error(settingsEval.reason);
      }

      return {
        ok: true,
        driverMode: DRIVER_SCOPE.driverMode,
        driverClass: DRIVER_SCOPE.driverClass,
        acpChecked: false,
        agyAcpLiveVerified: false,
        scopeNote: DRIVER_SCOPE.note,
        executionPath: 'ManagedSessions -> ProviderV3Facade -> AcpDriver("antigravity") [agyAcpLiveVerified=false] -> AntigravityPerTurnDriver',
        sessions: {
          standard: { sessionId: stdSessionId, title: stdTitle, nativeId: stdNativeId },
          restricted: { sessionId: restrictedSessionId, title: restrictedTitle, nativeId: restrictedNativeId },
        },
        checks,
        unexpectedRequests: [],
        routingStats: { boot1: boot1Stats, boot2: boot2Stats },
        manualProviderStoreCleanup: {
          store: '~/.gemini/antigravity-cli/',
          retainedNativeIds: [stdNativeId, restrictedNativeId].filter(Boolean),
          instruction: 'Delete ONLY the specific conversation records matching the retainedNativeIds listed above under ~/.gemini/antigravity-cli/. Never touch settings.json or unrelated conversations.',
        },
      };
    },
  });
}

export async function runLive(opts, setupHooks) {
  const result = await executeCheckAgyPerTurn(opts, setupHooks);
  if (!result.ok) {
    console.error(result.serialized);
    const err = new Error((result.receipt.failures ?? ['Live Check 3 failed.']).join(' | '));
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
      expectedDriver: 'antigravity',
      provider: 'antigravity',
      extraFields: {
        driverMode: DRIVER_SCOPE.driverMode,
        driverClass: DRIVER_SCOPE.driverClass,
        acpChecked: false,
        agyAcpLiveVerified: false,
      },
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
      `REFUSED (Rule 2): Live Check 3 (Antigravity per-turn driver; ACP is NOT checked) launches real 'agy' processes using the owner's existing sign-in.\n`
      + `Pass '${APPROVAL_FLAG}' ONLY after obtaining explicit owner approval.\n`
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

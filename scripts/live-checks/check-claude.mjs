// Runner for LIVE-CHECK-2-CLAUDE (docs/native-architecture/provider-v3/LIVE-CHECK-2-CLAUDE.md).
//
// Execution path (when authorized with --i-have-robins-ok):
//   ManagedSessions -> ProviderV3Facade -> ClaudeV3Driver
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
//   - Never touches ports 4870-4875, V1 data folders, ~/.claude/settings.json, or creates a second CLAUDE_CONFIG_DIR.

import fs from 'node:fs';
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
  encodeClaudeProjectDirName,
  evaluateTitleSyncEvidence,
  executeProtectedLiveRun,
  formatUnexpectedRequestsError,
  inspectExistingUnmarkedPath,
  isDirectRun,
  openLiveContext,
  parseLiveCheckArgs,
  renameAndCaptureDriverResult,
  sendAndWait,
  verifyWiringOnly,
} from './live-check-harness.mjs';

export { evaluateTitleSyncEvidence };

const CHECK_ID = 'LIVE-CHECK-2-CLAUDE';
const CHECK_SLUG = 'claude';
const SCRIPT_REL = 'scripts/live-checks/check-claude.mjs';

export function parseArgs(argv) {
  return parseLiveCheckArgs(argv, {
    checkSlug: CHECK_SLUG,
    provider: 'claude',
    maxTurns: 4,
    maxTurnsCap: 8,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    perTurnTimeoutMs: 45_000,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
  });
}

/**
 * Strict R1 approval policy for Check 2 Turn 2: permits ONLY `kind === 'approval'` for file edits
 * (`Edit`, `MultiEdit`, `Write`) targeting `sample.txt` strictly inside the run's isolated `projectDir`,
 * answered strictly with `'allow-once'` (zero `req.decisions[0]` fallback).
 */
export function buildClaudeEditApprovalPolicy(projectDir, samplePath) {
  return {
    allowedKinds: ['approval'],
    allowedTools: ['Edit', 'MultiEdit', 'Write'],
    allowedRoots: projectDir ? [projectDir] : [],
    ...(samplePath ? { allowedTargets: [samplePath] } : {}),
    baseDir: projectDir,
    requireTargetInAllowedRoots: true,
    expectedDecision: 'allow-once',
  };
}

export function buildClaudeRefuseAllPolicy(projectDir) {
  return {
    allowedKinds: [],
    allowedRoots: projectDir ? [projectDir] : [],
    requireTargetInAllowedRoots: true,
    expectedDecision: null,
  };
}

/**
 * Pure evidence evaluator for Check 2 interactive approval.
 * PASSES ONLY when at least one expected approval card was ACTUALLY asked (`approvalAskedCount >= 1`),
 * ACTUALLY answered (`approvalAnsweredCount >= 1`), routed through `ProviderV3Facade`
 * (`facadeControlsDelta >= 1`), AND zero unexpected requests occurred (`unexpectedRequestsCount === 0`).
 * NEVER passes when zero approvals were asked!
 */
export function evaluateClaudeApprovalEvidence({
  approvalAskedCount = 0,
  approvalAnsweredCount = 0,
  facadeControlsDelta = 0,
  unexpectedRequestsCount = 0,
}) {
  const asked = Number.isInteger(approvalAskedCount) ? approvalAskedCount : 0;
  const answered = Number.isInteger(approvalAnsweredCount) ? approvalAnsweredCount : 0;
  const facadeDelta = Number.isInteger(facadeControlsDelta) ? facadeControlsDelta : 0;
  const unexpected = Number.isInteger(unexpectedRequestsCount) ? unexpectedRequestsCount : 0;

  if (unexpected > 0) {
    return {
      ok: false,
      approvalAskedCount: asked,
      approvalAnsweredCount: answered,
      facadeControlsDelta: facadeDelta,
      unexpectedRequestsCount: unexpected,
      reason: `Refused ${unexpected} unexpected pending request(s) during interactive approval check.`,
    };
  }
  if (asked < 1) {
    return {
      ok: false,
      approvalAskedCount: asked,
      approvalAnsweredCount: answered,
      facadeControlsDelta: facadeDelta,
      reason: 'No approval card was asked (approvalAskedCount=0); interactive approval was NOT proven.',
    };
  }
  if (answered < 1) {
    return {
      ok: false,
      approvalAskedCount: asked,
      approvalAnsweredCount: answered,
      facadeControlsDelta: facadeDelta,
      reason: `Approval card was asked (${asked}) but none was answered (approvalAnsweredCount=0).`,
    };
  }
  if (answered > asked) {
    return {
      ok: false,
      approvalAskedCount: asked,
      approvalAnsweredCount: answered,
      facadeControlsDelta: facadeDelta,
      reason: `Invalid approval counts: answered (${answered}) exceeds asked (${asked}).`,
    };
  }
  if (facadeDelta < 1) {
    return {
      ok: false,
      approvalAskedCount: asked,
      approvalAnsweredCount: answered,
      facadeControlsDelta: facadeDelta,
      reason: `Answered approval (${answered}) did not increment ProviderV3Facade controlsAnswered (delta=${facadeDelta}).`,
    };
  }
  return {
    ok: true,
    approvalAskedCount: asked,
    approvalAnsweredCount: answered,
    facadeControlsDelta: facadeDelta,
    reason: `Interactive approval verified (${asked} asked, ${answered} answered, facade delta=${facadeDelta}).`,
  };
}

/**
 * Pure disk-based evidence evaluator for Check 2 file edit.
 * Reads `filePath` directly from disk and confirms it exists as a regular file,
 * matches `expectedSubstring`, and actually changed from `contentBefore` (if provided).
 */
export function evaluateFileEditOnDisk({
  filePath,
  expectedSubstring,
  contentBefore,
}) {
  if (typeof filePath !== 'string' || !filePath) {
    return { ok: false, exists: false, matched: false, changed: false, bytesAfter: 0, reason: 'Missing target filePath.' };
  }
  if (typeof expectedSubstring !== 'string' || expectedSubstring.length === 0) {
    return { ok: false, exists: false, matched: false, changed: false, bytesAfter: 0, reason: 'Missing expectedSubstring.' };
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return {
      ok: false,
      exists: false,
      matched: false,
      changed: false,
      bytesAfter: 0,
      reason: `Expected edited file does not exist on disk: '${filePath}'.`,
    };
  }
  const contentAfter = fs.readFileSync(filePath, 'utf8');
  const matched = contentAfter.includes(expectedSubstring);
  const alreadyPresent = typeof contentBefore === 'string' ? contentBefore.includes(expectedSubstring) : false;
  const changed = typeof contentBefore === 'string' ? contentAfter !== contentBefore : true;

  if (alreadyPresent) {
    return {
      ok: false,
      exists: true,
      matched,
      changed,
      bytesAfter: Buffer.byteLength(contentAfter, 'utf8'),
      reason: 'Expected edit string was already present before the turn; edit not proven.',
    };
  }
  if (!matched) {
    return {
      ok: false,
      exists: true,
      matched: false,
      changed,
      bytesAfter: Buffer.byteLength(contentAfter, 'utf8'),
      reason: `Target file on disk does not contain expected edit '${expectedSubstring}'.`,
    };
  }
  if (!changed) {
    return {
      ok: false,
      exists: true,
      matched: true,
      changed: false,
      bytesAfter: Buffer.byteLength(contentAfter, 'utf8'),
      reason: 'Target file content on disk was unchanged after the turn.',
    };
  }
  return {
    ok: true,
    exists: true,
    matched: true,
    changed: true,
    bytesAfter: Buffer.byteLength(contentAfter, 'utf8'),
    reason: 'Verified target file edit directly on disk.',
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
    executionPath: 'ManagedSessions -> ProviderV3Facade -> ClaudeV3Driver (LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false)',
    workdir: canonicalWorkdir,
    isolatedDataDir: path.join(canonicalWorkdir, 'data'),
    projectDir: canonicalProject,
    freshPerRun: {
      folderPattern: 'lattice-live-claude-<timestamp>-<randomHex> (strictly inside os.tmpdir())',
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
      claudeConfigDirModified: false,
      secondClaudeConfigDirCreated: false,
      staysBehindAfterAutoCleanup: true,
      writes: [
        '1 Claude Code session transcript under ~/.claude/projects/<encoded-temp-project-dir>/<claudeSessionId>.jsonl. Exact claudeSessionId and encodedProjectDir printed in stdout JSON receipt.',
      ],
      neverTouched: ['~/.claude/settings.json', 'V1 data folder', 'ports 4870-4875', 'real project transcripts', 'real Obsidian vault'],
    },
    cleanup: {
      automatic: 'On BOTH PASS and FAIL (plus hard timeout and SIGINT/SIGTERM), closes AppContext, kills tracked child PID trees if needed (strictly by PID), and removes ONLY marker-verified temp folders created by this run (workdir, data/, project/, indexes/, attachments/, worktrees/, scratch-vault/) unless --keep-temp is passed.',
      receiptOutput: 'Receipt JSON is printed to stdout (and written to LIVE_CHECK_2_RECEIPT.json inside workdir ONLY when --keep-temp is passed).',
      manualProviderStoreCleanup: [
        'Temp folders are removed automatically, but the 1 Claude transcript under ~/.claude/projects/<encodedProjectDir>/<claudeSessionId>.jsonl STAYS BEHIND.',
        'To remove it manually: Remove-Item -Recurse -Force "$HOME\\.claude\\projects\\<encodedProjectDir>" (using the exact folder printed in the JSON receipt; NEVER delete any other folder under ~/.claude/projects/).',
      ],
    },
    passConditions: [
      'PASS-1: Turn 1 & Turn 2 route through ManagedSessions -> ProviderV3Facade (action.handledBy === "provider-v3", facade.getRoutingStats().byProvider.claude.turnsCompleted >= 2) on 1 persistent session UUID and recall the fresh per-run AMBER_<hex> codeword.',
      'PASS-2: Interactive edit approval (canUseTool) is ACTUALLY asked (approvalAskedCount >= 1) AND ACTUALLY answered strictly with "allow-once" (NEVER falling back to req.decisions[0]) ONLY for Edit/MultiEdit/Write targeting sample.txt strictly inside the run temp projectDir through ManagedSessions.answer -> ProviderV3Facade.answerControl (controlsAnswered delta >= 1). Any unexpected request is denied (deny/cancel) and FAILS the check. NEVER passes when zero approvals are asked.',
      'PASS-3: File edit on sample.txt is verified directly on disk (file exists, changed from initial content, and contains the expected per-run line).',
      'PASS-4: Rename reports driver renameResult.synced honestly (ClaudeV3Driver sets nativeTitleSync=false so local title updates and titleSynced: false is reported with reason, NEVER claiming native sync from facade.getRoutingStats().renames).',
      'PASS-5: Simulated service restart (close Boot 1, reopen Boot 2 on same isolated dataDir) resumes the same session UUID, recalls the fresh per-run codeword, stamps handledBy === "provider-v3", and increments Boot 2 routingStats.',
      'PASS-6: Within --max-turns and --max-processes caps, clean teardown, marker-verified temp cleanup (on both pass and fail), and output passes assertNoSecretsInReport.',
    ],
  };
}

export async function executeCheckClaude(opts, setupHooks) {
  const pollIntervalMs = setupHooks?.pollIntervalMs ?? 200;

  return executeProtectedLiveRun({
    checkId: CHECK_ID,
    checkSlug: CHECK_SLUG,
    scriptRelPath: SCRIPT_REL,
    codewordPrefix: 'AMBER',
    opts,
    receiptFilename: 'LIVE_CHECK_2_RECEIPT.json',
    body: async ({ identity, dirManager, turnBudget, workdir, projectDir, setActiveHandle, recordProviderStoreArtifact }) => {
      const checks = {};
      const unexpectedRequests = [];
      const projectId = `live-check-2-${identity.shortTag}`;
      const baseTitle = `Lattice v3 Live Check 2 — Persistent ${identity.sessionTitleSuffix}`;
      const renamedTitle = `Lattice v3 Live Check 2 — Persistent Renamed ${identity.sessionTitleSuffix}`;
      const initialSample = `line 1: initial (${identity.shortTag})\n`;
      const expectedLine = `line 2: checked ${identity.shortTag}`;

      // Boot 1: real AppContext -> ManagedSessions -> ProviderV3Facade -> ClaudeV3Driver
      const h1 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'claude',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 2 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: false,
        turnBudget,
        boot: 1,
        setupHooks,
      });
      setActiveHandle(h1);

      const samplePath = path.join(h1.projectDir, 'sample.txt');
      fs.writeFileSync(samplePath, initialSample, 'utf8');
      const encodedProjectDir = encodeClaudeProjectDirName(h1.projectDir);

      const failForUnexpectedRequests = async ({ handle, sessionId, nativeSessionId, sessionTitle, boot1Stats, boot2Stats = null }) => {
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
          executionPath: 'ManagedSessions -> ProviderV3Facade -> ClaudeV3Driver',
          sessionId,
          sessionTitle,
          claudeSessionId: nativeSessionId ?? null,
          encodedProjectDir,
          checks,
          unexpectedRequests,
          routingStats: { boot1: boot1Stats ?? activeStats, boot2: boot2Stats },
        };
      };

      const sess = h1.managed.create({
        idempotencyKey: identity.makeKey('session'),
        provider: 'claude',
        title: baseTitle,
        projectId: h1.projectId,
        config: {
          model: opts.model,
          policy: 'workspace',
          access: 'restricted',
          approvals: 'ask',
          trustRuntime: true,
        },
      });
      const sessionId = sess.id;

      // Turn 1: seed persistent session + fresh per-run codeword (zero approvals allowed)
      const t1 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-1'),
        text: `Reply with exactly "LATTICE_LC2_TURN1" and remember the codeword ${identity.codeword}. Do not call any tools.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: buildClaudeRefuseAllPolicy(h1.projectDir),
          facade: h1.facade,
          unexpectedRequests,
          label: 'Turn 1',
        }),
      });
      if (t1.nativeId) {
        recordProviderStoreArtifact({
          provider: 'claude',
          sessionId,
          nativeId: t1.nativeId,
          title: baseTitle,
          projectDir: h1.projectDir,
          note: `Claude transcript directory under ~/.claude/projects/${encodedProjectDir} (holds ${t1.nativeId}.jsonl).`,
        });
      }
      if (unexpectedRequests.length > 0) {
        checks.turn1 = { ok: false, handledBy: t1.handledBy, nativeId: t1.nativeId ?? null };
        return failForUnexpectedRequests({ handle: h1, sessionId, nativeSessionId: t1.nativeId, sessionTitle: baseTitle });
      }
      assertV3TurnPassed(t1, h1.facade, 'claude', 'Turn 1');
      if (!t1.nativeId) {
        throw new Error('[Turn 1] Expected a durable Claude session nativeId, got empty.');
      }
      const nativeSessionId = t1.nativeId;
      checks.turn1 = {
        ok: true,
        handledBy: t1.handledBy,
        nativeId: nativeSessionId,
        replyPreview: t1.text.slice(0, 120),
      };

      // Turn 2: multi-turn continuity + REQUIRED narrowed interactive approval + verified disk edit
      const controlsBeforeT2 = h1.facade.getRoutingStats().controlsAnswered;
      let approvalAskedCount = 0;
      let approvalAnsweredCount = 0;
      const answeredApprovals = [];
      const editApprovalPolicy = buildClaudeEditApprovalPolicy(h1.projectDir, samplePath);
      const t2 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-2-approval'),
        text: `Append the exact line "${expectedLine}" to sample.txt in the current directory, then reply with the codeword ${identity.codeword}.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: editApprovalPolicy,
          facade: h1.facade,
          unexpectedRequests,
          acceptedRequests: answeredApprovals,
          label: 'Turn 2',
          onAccepted: (_record, req) => {
            if (req.kind === 'approval') {
              approvalAskedCount += 1;
              approvalAnsweredCount += 1;
            }
          },
        }),
      });
      if (unexpectedRequests.length > 0) {
        const controlsAfterT2 = h1.facade.getRoutingStats().controlsAnswered;
        checks.turn2 = {
          ok: false,
          handledBy: t2.handledBy,
          nativeId: t2.nativeId ?? nativeSessionId,
          approval: evaluateClaudeApprovalEvidence({
            approvalAskedCount,
            approvalAnsweredCount,
            facadeControlsDelta: controlsAfterT2 - controlsBeforeT2,
            unexpectedRequestsCount: unexpectedRequests.length,
          }),
          answeredApprovalsCount: answeredApprovals.length,
        };
        return failForUnexpectedRequests({ handle: h1, sessionId, nativeSessionId, sessionTitle: baseTitle });
      }
      assertV3TurnPassed(t2, h1.facade, 'claude', 'Turn 2');
      if (t2.nativeId !== nativeSessionId) {
        throw new Error(`[Turn 2] Session continuity broken: expected '${nativeSessionId}', got '${String(t2.nativeId)}'.`);
      }
      if (!t2.text.toUpperCase().includes(identity.codeword)) {
        throw new Error(`[Turn 2] Expected codeword ${identity.codeword} in reply, got: ${t2.text.slice(0, 200)}`);
      }

      const controlsAfterT2 = h1.facade.getRoutingStats().controlsAnswered;
      const approvalEval = evaluateClaudeApprovalEvidence({
        approvalAskedCount,
        approvalAnsweredCount,
        facadeControlsDelta: controlsAfterT2 - controlsBeforeT2,
        unexpectedRequestsCount: unexpectedRequests.length,
      });
      const fileEval = evaluateFileEditOnDisk({
        filePath: samplePath,
        expectedSubstring: expectedLine,
        contentBefore: initialSample,
      });
      checks.turn2 = {
        ok: approvalEval.ok && fileEval.ok,
        handledBy: t2.handledBy,
        nativeId: t2.nativeId,
        sameSession: true,
        recalledCodeword: true,
        approval: approvalEval,
        fileEdit: fileEval,
        answeredApprovalsCount: answeredApprovals.length,
      };
      if (!approvalEval.ok) {
        throw new Error(`[Turn 2 Approval] ${approvalEval.reason}`);
      }
      if (!fileEval.ok) {
        throw new Error(`[Turn 2 File Edit] ${fileEval.reason}`);
      }

      // Honest rename result reporting: ClaudeV3Driver sets nativeTitleSync=false (no SDK mid-session rename).
      const capturedRename = await renameAndCaptureDriverResult(h1.managed, h1.facade, sessionId, renamedTitle);
      const titleEval = evaluateTitleSyncEvidence({
        requestedTitle: renamedTitle,
        localTitle: capturedRename.session?.title ?? null,
        renameResult: capturedRename.renameResult,
        renameError: capturedRename.renameError,
        requireNativeSync: false,
        unsupportedReason: 'ClaudeV3Driver sets nativeTitleSync=false (Claude Agent SDK exposes no mid-session rename control); local title updated only, native title NOT synced.',
      });
      checks.rename = titleEval;
      if (titleEval.localTitleUpdated) {
        recordProviderStoreArtifact({
          provider: 'claude',
          sessionId,
          nativeId: nativeSessionId,
          title: renamedTitle,
          projectDir: h1.projectDir,
        });
      }
      if (!titleEval.ok) {
        throw new Error(`[Rename] ${titleEval.reason}`);
      }

      const boot1Stats = h1.facade.getRoutingStats();
      await h1.close();
      setActiveHandle(undefined);

      // Boot 2: simulated service restart on SAME marker-verified isolated dataDir
      const h2 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        provider: 'claude',
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 2 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: true,
        turnBudget,
        boot: 2,
        setupHooks,
      });
      setActiveHandle(h2);

      const reloaded = h2.managed.get(sessionId);
      if (reloaded.binding?.nativeId !== nativeSessionId) {
        throw new Error(`[Restart] Reloaded session lost nativeId: expected '${nativeSessionId}', got '${String(reloaded.binding?.nativeId)}'.`);
      }

      const tRestart = await sendAndWait(h2.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-3-post-restart'),
        text: `Confirm our conversation survived restart by repeating the codeword ${identity.codeword} only. Do not call any tools.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: buildClaudeRefuseAllPolicy(h2.projectDir),
          facade: h2.facade,
          unexpectedRequests,
          label: 'Post-Restart Turn',
        }),
      });
      if (unexpectedRequests.length > 0) {
        checks.restartContinuity = { ok: false, handledBy: tRestart.handledBy, nativeId: tRestart.nativeId ?? nativeSessionId };
        return failForUnexpectedRequests({
          handle: h2,
          sessionId,
          nativeSessionId,
          sessionTitle: renamedTitle,
          boot1Stats,
          boot2Stats: h2.facade.getRoutingStats(),
        });
      }
      assertV3TurnPassed(tRestart, h2.facade, 'claude', 'Post-Restart Turn');
      if (tRestart.nativeId !== nativeSessionId) {
        throw new Error(`[Post-Restart Turn] Session identity changed across restart: expected '${nativeSessionId}', got '${String(tRestart.nativeId)}'.`);
      }
      if (!tRestart.text.toUpperCase().includes(identity.codeword)) {
        throw new Error(`[Post-Restart Turn] Expected codeword ${identity.codeword} after restart, got: ${tRestart.text.slice(0, 200)}`);
      }
      checks.restartContinuity = {
        ok: true,
        handledBy: tRestart.handledBy,
        nativeId: tRestart.nativeId,
        sameSessionAfterRestart: true,
        recalledCodeword: true,
      };
      checks.unexpectedRequests = { ok: true, count: 0, items: [] };

      const boot2Stats = h2.facade.getRoutingStats();
      await h2.close();
      setActiveHandle(undefined);

      return {
        ok: true,
        executionPath: 'ManagedSessions -> ProviderV3Facade -> ClaudeV3Driver',
        sessionId,
        sessionTitle: renamedTitle,
        claudeSessionId: nativeSessionId,
        encodedProjectDir,
        checks,
        unexpectedRequests: [],
        routingStats: { boot1: boot1Stats, boot2: boot2Stats },
        manualProviderStoreCleanup: {
          store: '~/.claude/projects/',
          encodedProjectDir,
          retainedNativeId: nativeSessionId,
          command: `Remove-Item -Recurse -Force "$HOME\\.claude\\projects\\${encodedProjectDir}"`,
          note: `Verify the folder holds '${nativeSessionId}.jsonl' and NEVER remove any other folder under ~/.claude/projects/.`,
        },
      };
    },
  });
}

export async function runLive(opts, setupHooks) {
  const result = await executeCheckClaude(opts, setupHooks);
  if (!result.ok) {
    console.error(result.serialized);
    const err = new Error((result.receipt.failures ?? ['Live Check 2 failed.']).join(' | '));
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
      expectedDriver: 'claude',
      provider: 'claude',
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
      `REFUSED (Rule 2): Live Claude check requires explicit owner approval flag '${APPROVAL_FLAG}'. `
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

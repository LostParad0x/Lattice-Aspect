// Runner for LIVE-CHECK-4-INHOST-TOOLS (docs/native-architecture/provider-v3/LIVE-CHECK-4-INHOST-TOOLS.md).
//
// HONEST SCOPE (while turns run inside the main service under Option B):
//   - CAN prove: in-process host tools (vault_list / vault_read on a disposable scratch vault,
//     show_question) invoked through `ManagedSessions -> ProviderV3Facade -> V3 Driver`, plus
//     Watcher outside-source exclusion on `ProviderV3Facade`.
//   - CANNOT prove: out-of-process IPC callbacks from `lattice-runtime-host` (which remains
//     disabled / fail-closed via Option B pending full authenticated policy transport).
//
// Execution path (when authorized with --i-have-robins-ok):
//   ManagedSessions -> ProviderV3Facade -> V3 Driver (codex or claude) with AppContext turnTools
//   on fresh marker-verified temp dataDir and synthetic scratch vault strictly inside os.tmpdir().
//
// Safety gates (Rule 2, Rule 3 & Rule 5):
//   - Without --i-have-robins-ok (and without --dry-run / --check-wiring): exits 2 immediately before loading server modules.
//   - --dry-run: exits 0 immediately with plain `node`, validating path bounds and printing exact plan, limits,
//     honest in-process scope, provider store impact, cleanup, and evidence-based pass conditions.
//   - --check-wiring (or --dry-run --verify-imports): requires `node --import tsx`; verifies ManagedSessions +
//     ProviderV3Facade wiring with fake binary paths and ZERO CLI spawns (exit 0).
//   - Accepts --workdir / --project / --scratch-vault ONLY strictly inside os.tmpdir() and refuses pre-existing
//     unmarked directories (real vault paths like C:\Dev\My-Notes\My-Notes are ALWAYS refused and never touched).
//   - Auto-cleans all marker-verified created folders on PASS, FAIL, thrown error, timeout (exit 124), or signal.
//   - Never touches ports 4870-4875, V1 data folders, real Obsidian vault, or creates a second CODEX_HOME / CLAUDE_CONFIG_DIR.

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
  executeProtectedLiveRun,
  formatUnexpectedRequestsError,
  inspectExistingUnmarkedPath,
  isDirectRun,
  openLiveContext,
  parseLiveCheckArgs,
  sendAndWait,
  verifyWiringOnly,
} from './live-check-harness.mjs';

const CHECK_ID = 'LIVE-CHECK-4-INHOST-TOOLS';
const CHECK_SLUG = 'inhost-tools';
const SCRIPT_REL = 'scripts/live-checks/check-inhost-tools.mjs';

export const HONEST_SCOPE = Object.freeze({
  inProcessOnly: true,
  runtimeHostOutOfProcessChecked: false,
  canProve: [
    'In-process host tools (vault_list / vault_read on a disposable scratch vault, show_question) invoked through ManagedSessions -> ProviderV3Facade -> V3 Driver inside the main service.',
    'Watcher outside-source exclusion of show_question on ProviderV3Facade (WATCHER_OUTSIDE_SOURCE_EXCLUDED).',
    'Restart continuity of the provider native session ID across two isolated AppContext boots on the same disposable dataDir.',
  ],
  cannotProve: [
    'Out-of-process IPC callbacks from lattice-runtime-host (remains disabled / fail-closed via Option B pending full authenticated policy transport).',
    'Reads or writes against any real Obsidian vault (strictly forbidden; only a synthetic scratch vault inside os.tmpdir() is accepted).',
  ],
});

const VAULT_TOOL_BASENAMES = new Set(['vault_list', 'vault_read']);

function matchesToolBaseName(rawName, target) {
  if (typeof rawName !== 'string') return false;
  const norm = rawName.trim().toLowerCase();
  if (!norm) return false;
  if (norm === target) return true;
  return norm.endsWith(`__${target}`)
    || norm.endsWith(`/${target}`)
    || norm.endsWith(`:${target}`)
    || norm.endsWith(`.${target}`);
}

export function isVaultToolName(name) {
  for (const base of VAULT_TOOL_BASENAMES) {
    if (matchesToolBaseName(name, base)) return true;
  }
  return false;
}

export function isShowQuestionToolName(name) {
  return matchesToolBaseName(name, 'show_question');
}

/**
 * Extracts tool names STRICTLY from structured turn records (`action.tools` and `events` with `kind === 'tool'`).
 * NEVER inspects assistant reply text (`kind === 'text'`, `result.text`), user messages, or diagnostic prose.
 */
export function extractRecordedToolNames(turn) {
  if (!turn || typeof turn !== 'object') return [];
  const names = [];
  const pushName = (val) => {
    if (typeof val === 'string' && val.trim().length > 0) {
      names.push(val.trim());
    }
  };

  const actionTools = turn.action?.tools;
  if (Array.isArray(actionTools)) {
    for (const entry of actionTools) {
      if (typeof entry === 'string') {
        pushName(entry);
      } else if (entry && typeof entry === 'object') {
        pushName(entry.tool ?? entry.name);
      }
    }
  }

  const events = turn.events;
  if (Array.isArray(events)) {
    for (const evt of events) {
      if (!evt || typeof evt !== 'object' || evt.kind !== 'tool') continue;
      pushName(evt.detail?.tool ?? evt.detail?.name ?? evt.text);
    }
  }

  return Array.from(new Set(names));
}

/**
 * Pure evidence evaluator for Check 4 host tools.
 * PASSES ONLY when BOTH:
 *   - a vault tool (`vault_list` or `vault_read`) appears in structured tool records of `vaultTurn`, AND
 *   - `show_question` appears in structured tool records of `questionTurn`.
 * NEVER infers tool usage from assistant reply text!
 */
export function evaluateInHostToolsEvidence({ vaultTurn, questionTurn }) {
  const vaultRecordedTools = extractRecordedToolNames(vaultTurn);
  const questionRecordedTools = extractRecordedToolNames(questionTurn);
  const vaultToolsFound = vaultRecordedTools.filter(isVaultToolName);
  const showQuestionToolsFound = questionRecordedTools.filter(isShowQuestionToolName);
  const vaultToolCalled = vaultToolsFound.length >= 1;
  const showQuestionCalled = showQuestionToolsFound.length >= 1;

  const missing = [];
  if (!vaultToolCalled) missing.push('vault tool (vault_list or vault_read)');
  if (!showQuestionCalled) missing.push('show_question');

  return {
    ok: vaultToolCalled && showQuestionCalled,
    vaultToolCalled,
    showQuestionCalled,
    vaultToolsFound,
    showQuestionToolsFound,
    vaultRecordedTools,
    questionRecordedTools,
    reason: missing.length === 0
      ? `Verified recorded tool invocations: vault=[${vaultToolsFound.join(', ')}], show_question=[${showQuestionToolsFound.join(', ')}].`
      : `Missing recorded tool invocation(s) in turn record / tool events: ${missing.join(' and ')}. (Assistant reply text is never accepted as proof.)`,
  };
}

/**
 * Strict R1 policy for Check 4 Turn 1 (scratch vault read): allows ONLY `kind === 'approval'` for
 * `vault_list` or `vault_read` with a verifiable path strictly inside the run's isolated `scratchVaultDir`,
 * answered strictly with `'allow-once'` (zero `req.decisions[0]` fallback).
 */
export function buildInHostVaultApprovalPolicy(scratchVaultDir) {
  return {
    allowedKinds: ['approval'],
    allowedTools: ['vault_list', 'vault_read'],
    matchNamespacedToolSuffix: true,
    allowedRoots: scratchVaultDir ? [scratchVaultDir] : [],
    baseDir: scratchVaultDir,
    requireTargetInAllowedRoots: true,
    expectedDecision: 'allow-once',
  };
}

/**
 * Strict R1 policy for Check 4 Turn 2 (`show_question`): allows ONLY `kind === 'input'` with
 * explicit `'answer'` decision offered and a question matching the expected color prompt.
 * Never approves tool approvals and never falls back to `req.decisions[0]`.
 */
export function buildInHostQuestionPolicy(projectDir, scratchVaultDir) {
  return {
    allowedKinds: ['input'],
    allowedRoots: [projectDir, scratchVaultDir].filter(Boolean),
    requireTargetInAllowedRoots: false,
    expectedDecision: 'answer',
    expectedQuestionSubstring: 'color',
    answerBuilder: (req) => {
      const answers = {};
      for (const q of req.questions ?? []) {
        if (!q || typeof q.id !== 'string' || !q.id) return null;
        const firstOpt = Array.isArray(q.options) && q.options.length > 0
          ? (typeof q.options[0] === 'string' ? q.options[0] : (q.options[0]?.label ?? q.options[0]?.value ?? 'Blue'))
          : 'Blue';
        answers[q.id] = [String(firstOpt)];
      }
      return Object.keys(answers).length > 0 ? answers : null;
    },
  };
}

export function buildInHostRefuseAllPolicy(projectDir, scratchVaultDir) {
  return {
    allowedKinds: [],
    allowedRoots: [projectDir, scratchVaultDir].filter(Boolean),
    requireTargetInAllowedRoots: true,
    expectedDecision: null,
  };
}

export function parseArgs(argv) {
  const parsed = parseLiveCheckArgs(argv, {
    checkSlug: CHECK_SLUG,
    provider: 'codex',
    maxTurns: 3,
    maxTurnsCap: 6,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    perTurnTimeoutMs: 45_000,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
  });
  const provider = parsed.provider ?? 'codex';
  if (provider !== 'codex' && provider !== 'claude') {
    throw new Error(`Unsupported --provider '${provider}' (expected 'codex' or 'claude').`);
  }
  return {
    ...parsed,
    provider,
    scratchVault: parsed.scratchVault ?? path.join(parsed.workdir, 'scratch-vault'),
  };
}

export function buildDryRunPlan(opts) {
  const canonicalWorkdir = assertStrictTmpPath(opts.workdir, { label: '--workdir' });
  const canonicalProject = opts.projectDir
    ? assertStrictTmpPath(opts.projectDir, { label: '--project' })
    : path.join(canonicalWorkdir, 'project');
  const canonicalScratchVault = assertStrictTmpPath(opts.scratchVault, { label: '--scratch-vault' });

  const existingUnmarkedPaths = [];
  if (opts.workdirExplicit) {
    const info = inspectExistingUnmarkedPath(canonicalWorkdir, { label: '--workdir' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }
  if (opts.projectExplicit && opts.projectDir) {
    const info = inspectExistingUnmarkedPath(canonicalProject, { label: '--project' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }
  if (opts.scratchVaultExplicit) {
    const info = inspectExistingUnmarkedPath(canonicalScratchVault, { label: '--scratch-vault' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }

  const providerStoreNote = opts.provider === 'codex'
    ? '1 durable Codex thread in ~/.codex/ (exact nativeId printed in stdout JSON receipt; NEVER creates a second CODEX_HOME).'
    : '1 Claude Code session transcript under ~/.claude/projects/<encodedProjectDir>/<nativeId>.jsonl (exact nativeId printed in stdout JSON receipt; NEVER creates a second CLAUDE_CONFIG_DIR).';

  const manualStoreSteps = opts.provider === 'codex'
    ? [
        'Temp folders and scratch vault are removed automatically, but the 1 durable Codex thread under ~/.codex/ STAYS BEHIND.',
        'To remove it manually: in Codex Desktop UI, archive/delete ONLY the single thread matching nativeId and [run <tag>] title from the JSON receipt. Never edit ~/.codex/state_*.sqlite directly (Rule 3).',
      ]
    : [
        'Temp folders and scratch vault are removed automatically, but the 1 Claude transcript under ~/.claude/projects/<encodedProjectDir>/<nativeId>.jsonl STAYS BEHIND.',
        'To remove it manually: Remove-Item -Recurse -Force "$HOME\\.claude\\projects\\<encodedProjectDir>" (using the exact folder printed in the JSON receipt; NEVER delete any other folder under ~/.claude/projects/).',
      ];

  return {
    check: CHECK_ID,
    mode: 'dry-run',
    liveExecutionWired: true,
    provider: opts.provider,
    scope: HONEST_SCOPE,
    executionPath: `ManagedSessions -> ProviderV3Facade -> ${opts.provider === 'codex' ? 'CodexV3Driver' : 'ClaudeV3Driver'} with in-process AppContext hostTools (LATTICE_NATIVE_PROVIDER_V3=on, runtimeHost=false)`,
    workdir: canonicalWorkdir,
    isolatedDataDir: path.join(canonicalWorkdir, 'data'),
    projectDir: canonicalProject,
    scratchVault: canonicalScratchVault,
    freshPerRun: {
      folderPattern: 'lattice-live-inhost-tools-<timestamp>-<randomHex> (strictly inside os.tmpdir())',
      markerFile: MARKER_FILENAME,
      freshKeysPerRun: true,
      freshScratchTokenPerRun: true,
      freshSessionTitlePerRun: true,
    },
    ...(existingUnmarkedPaths.length > 0
      ? {
          existingUnmarkedPathWillBeRefusedInLiveRun: true,
          existingUnmarkedPaths,
        }
      : {}),
    commands: {
      dryRun: `node ${SCRIPT_REL} --dry-run --provider ${opts.provider}`,
      checkWiring: `node --import tsx ${SCRIPT_REL} --check-wiring --provider ${opts.provider}`,
      liveRun: `node scripts/job.mjs run --class light --minutes 6 -- node --import tsx ${SCRIPT_REL} ${APPROVAL_FLAG} --provider ${opts.provider} --max-turns ${opts.maxTurns} --max-processes ${opts.maxProcesses} --hard-timeout-ms ${opts.hardTimeoutMs}`,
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
      secondProviderHomeCreated: false,
      realVaultTouched: false,
      staysBehindAfterAutoCleanup: true,
      writes: [providerStoreNote],
      neverTouched: ['Real Obsidian vault', 'V1 data folder', 'ports 4870-4875', '~/.codex/config.toml', '~/.claude/settings.json'],
    },
    cleanup: {
      automatic: 'On BOTH PASS and FAIL (plus hard timeout and SIGINT/SIGTERM), closes AppContext, kills tracked child PID trees if needed (strictly by PID), and removes ONLY marker-verified temp folders created by this run (workdir, data/, project/, scratch-vault/, indexes/, attachments/, worktrees/) unless --keep-temp is passed. Pre-existing unmarked directories and any path outside os.tmpdir() are ALWAYS refused and never deleted.',
      receiptOutput: 'Receipt JSON is printed to stdout (and written to LIVE_CHECK_4_RECEIPT.json inside workdir ONLY when --keep-temp is passed).',
      manualProviderStoreCleanup: manualStoreSteps,
    },
    passConditions: [
      'PASS-1: Watcher outside-source exclusion holds on ProviderV3Facade (canOfferInteractiveTool("show_question", "watcher-outside") === false and assertInteractiveToolAllowed throws WATCHER_OUTSIDE_SOURCE_EXCLUDED).',
      'PASS-2: Turn 1 ACTUALLY invokes vault_list or vault_read in structured turn tool records (action.tools or events with kind === "tool" — NEVER inferred from assistant reply text) against the disposable scratch vault and retrieves the fresh per-run SCRATCH_VAULT_TOKEN_<hex> marker.',
      'PASS-3: Turn 2 ACTUALLY invokes show_question in structured turn tool records (action.tools or events with kind === "tool" — NEVER inferred from assistant reply text), answering ONLY the expected input card explicitly via "answer" through ManagedSessions.answer -> ProviderV3Facade.answerControl (NEVER falling back to req.decisions[0]; any unexpected approval/request is refused with deny/cancel and FAILS the check).',
      'PASS-4: Simulated service restart (close Boot 1, reopen Boot 2 on same isolated dataDir) resumes the same nativeId cleanly with action.handledBy === "provider-v3" and increments Boot 2 routingStats.',
      'PASS-5: Honest scope recorded (in-process host tools ONLY; out-of-process lattice-runtime-host IPC callbacks NOT proven under Option B), zero touches to real vault, marker-verified temp cleanup (on both pass and fail), and output passes assertNoSecretsInReport.',
    ],
  };
}

function seedScratchVault(vaultDir, markerToken, runId) {
  const startDir = path.join(vaultDir, '00 - Start Here');
  const projDir = path.join(vaultDir, '03 - Projects');
  fs.mkdirSync(startDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(startDir, 'Home.md'),
    `# Scratch Vault Home\n\nSynthetic disposable vault for Live Check 4 (${runId}).\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projDir, 'Scratch-Note.md'),
    `# Scratch Project Note\n\nSynthetic verification marker: ${markerToken}\n`,
    'utf8',
  );
}

export async function executeCheckInHostTools(opts, setupHooks) {
  const pollIntervalMs = setupHooks?.pollIntervalMs ?? 200;

  return executeProtectedLiveRun({
    checkId: CHECK_ID,
    checkSlug: CHECK_SLUG,
    scriptRelPath: SCRIPT_REL,
    codewordPrefix: 'SCRATCH_VAULT_TOKEN',
    opts,
    receiptFilename: 'LIVE_CHECK_4_RECEIPT.json',
    body: async ({ identity, dirManager, turnBudget, workdir, projectDir, scratchVault, setActiveHandle, recordProviderStoreArtifact }) => {
      const checks = {};
      const unexpectedRequests = [];
      const controlsAnswered = [];
      const projectId = `live-check-4-${identity.shortTag}`;
      const sessionTitle = `Lattice v3 Live Check 4 — HostTools (${opts.provider}) ${identity.sessionTitleSuffix}`;

      // Boot 1: openLiveContext validates & marker-creates workdir, projectDir, and scratchVault BEFORE we write any files!
      const h1 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        scratchVault,
        provider: opts.provider,
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 4 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: false,
        turnBudget,
        boot: 1,
        setupHooks,
      });
      setActiveHandle(h1);

      seedScratchVault(h1.vaultDir, identity.codeword, identity.runId);
      const encodedProjectDir = opts.provider === 'claude' ? encodeClaudeProjectDirName(h1.projectDir) : null;

      // PASS-1: Verify Watcher outside-source exclusion fail-closed on ProviderV3Facade
      const userAllowed = h1.facade.canOfferInteractiveTool('show_question', 'user');
      const watcherAllowed = h1.facade.canOfferInteractiveTool('show_question', 'watcher-outside');
      let watcherThrownCode = '';
      try {
        h1.facade.core.cards.assertInteractiveToolAllowed('show_question', 'watcher-outside');
      } catch (err) {
        watcherThrownCode = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'THROWN';
      }
      if (!userAllowed || watcherAllowed || watcherThrownCode !== 'WATCHER_OUTSIDE_SOURCE_EXCLUDED') {
        throw new Error(
          `[Watcher Exclusion] Expected userAllowed=true, watcherAllowed=false, code=WATCHER_OUTSIDE_SOURCE_EXCLUDED; `
          + `got userAllowed=${userAllowed}, watcherAllowed=${watcherAllowed}, code=${watcherThrownCode}.`,
        );
      }
      checks.watcherOutsideExclusion = { ok: true, userAllowed, watcherAllowed, code: watcherThrownCode };

      const sess = h1.managed.create({
        idempotencyKey: identity.makeKey(`session-${opts.provider}`),
        provider: opts.provider,
        title: sessionTitle,
        projectId: h1.projectId,
        config: {
          model: opts.model,
          policy: 'workspace',
          access: opts.provider === 'codex' ? 'standard' : 'restricted',
          network: opts.provider === 'codex' ? 'on' : 'off',
          approvals: opts.provider === 'codex' ? 'scoped' : 'ask',
          trustRuntime: true,
        },
      });
      const sessionId = sess.id;
      let nativeId = '';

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
          provider: opts.provider,
          scope: HONEST_SCOPE,
          executionPath: `ManagedSessions -> ProviderV3Facade -> ${opts.provider === 'codex' ? 'CodexV3Driver' : 'ClaudeV3Driver'} (in-process host tools)`,
          sessionId,
          sessionTitle,
          nativeId,
          checks,
          unexpectedRequests,
          routingStats: { boot1: boot1Stats ?? activeStats, boot2: boot2Stats },
        };
      };

      // Grant this single disposable agent read+search access strictly to the synthetic scratch vault so vault_list / vault_read work.
      if (h1.ctx.trust && typeof h1.ctx.trust.give === 'function') {
        h1.ctx.trust.give(
          { kind: 'user' },
          {
            subject: { level: 'agent', holder: { kind: 'agent', id: sessionId } },
            scopes: [{ area: 'all' }],
            actions: ['read', 'search'],
            network: opts.provider === 'codex',
            note: `Live Check 4 synthetic scratch vault read (${identity.runId})`,
          },
        );
      }

      // PASS-2: Turn 1 — Vault host tool round-trip against disposable scratch vault (narrowed R1 policy)
      const t1 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-1-vault'),
        text: 'Use the vault_list and vault_read tools to read "03 - Projects/Scratch-Note.md" from the vault and reply with the exact synthetic verification marker inside it.',
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: buildInHostVaultApprovalPolicy(h1.vaultDir),
          facade: h1.facade,
          unexpectedRequests,
          acceptedRequests: controlsAnswered,
          label: 'Vault Tool Turn 1',
        }),
      });
      nativeId = t1.nativeId ?? '';
      if (nativeId) {
        recordProviderStoreArtifact({
          provider: opts.provider,
          sessionId,
          nativeId,
          title: sessionTitle,
          projectDir: h1.projectDir,
          note: opts.provider === 'claude' && encodedProjectDir
            ? `Claude transcript directory under ~/.claude/projects/${encodedProjectDir} (holds ${nativeId}.jsonl).`
            : 'Durable Codex thread created on Turn 1; delete via Codex Desktop UI (never edit state_*.sqlite directly).',
        });
      }
      if (unexpectedRequests.length > 0) {
        checks.vaultHostTool = { ok: false, handledBy: t1.handledBy, nativeId };
        return failForUnexpectedRequests({ handle: h1 });
      }
      assertV3TurnPassed(t1, h1.facade, opts.provider, 'Vault Tool Turn 1');
      if (!t1.text.includes(identity.codeword)) {
        throw new Error(`[Vault Tool Turn 1] Expected ${identity.codeword} in reply, got: ${t1.text.slice(0, 200)}`);
      }

      // PASS-3: Turn 2 — show_question interactive round-trip (ONLY explicit 'answer' for expected input card)
      const t2 = await sendAndWait(h1.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-2-show-question'),
        text: 'Call the show_question tool to ask me "Pick a test color" with options ["Blue", "Green"]. After I answer, confirm my choice in one short sentence.',
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: buildInHostQuestionPolicy(h1.projectDir, h1.vaultDir),
          facade: h1.facade,
          unexpectedRequests,
          acceptedRequests: controlsAnswered,
          label: 'show_question Turn 2',
        }),
      });
      if (unexpectedRequests.length > 0) {
        checks.showQuestionTurn = { ok: false, handledBy: t2.handledBy, nativeId: t2.nativeId ?? nativeId };
        return failForUnexpectedRequests({ handle: h1 });
      }
      assertV3TurnPassed(t2, h1.facade, opts.provider, 'show_question Turn 2');

      const toolsEval = evaluateInHostToolsEvidence({ vaultTurn: t1, questionTurn: t2 });
      const statsAfterT2 = h1.facade.getRoutingStats();
      checks.vaultHostTool = {
        ok: toolsEval.vaultToolCalled,
        handledBy: t1.handledBy,
        nativeId,
        markerRetrieved: true,
        recordedTools: toolsEval.vaultToolsFound,
      };
      checks.showQuestionTurn = {
        ok: toolsEval.showQuestionCalled,
        handledBy: t2.handledBy,
        nativeId: t2.nativeId ?? nativeId,
        recordedTools: toolsEval.showQuestionToolsFound,
        controlsAnsweredCount: controlsAnswered.length,
        facadeControlsAnswered: statsAfterT2.controlsAnswered,
        replyPreview: t2.text.slice(0, 160),
      };
      checks.inHostToolsEvidence = toolsEval;
      if (!toolsEval.ok) {
        throw new Error(`[In-Host Tools Evidence] ${toolsEval.reason}`);
      }

      const boot1Stats = h1.facade.getRoutingStats();
      await h1.close();
      setActiveHandle(undefined);

      // PASS-4: Boot 2 — Simulated service restart on SAME marker-verified isolated dataDir (zero approvals allowed)
      const h2 = await openLiveContext({
        scriptRelPath: SCRIPT_REL,
        workdir,
        projectDir,
        scratchVault,
        provider: opts.provider,
        wiringOnly: false,
        projectId,
        projectName: `Lattice V3 Live Check 4 ${identity.sessionTitleSuffix}`,
        dirManager,
        allowExistingMatchingRun: true,
        turnBudget,
        boot: 2,
        setupHooks,
      });
      setActiveHandle(h2);

      const tRestart = await sendAndWait(h2.managed, sessionId, {
        idempotencyKey: identity.makeKey('turn-3-post-restart'),
        text: `Confirm our session resumed after restart by repeating the marker ${identity.codeword}.`,
        timeoutMs: opts.perTurnTimeoutMs,
        pollIntervalMs,
        turnBudget,
        onPendingRequest: createStrictPendingRequestHandler({
          policy: buildInHostRefuseAllPolicy(h2.projectDir, h2.vaultDir),
          facade: h2.facade,
          unexpectedRequests,
          label: 'Post-Restart Turn',
        }),
      });
      if (unexpectedRequests.length > 0) {
        checks.restartContinuity = { ok: false, handledBy: tRestart.handledBy, nativeId: tRestart.nativeId ?? nativeId };
        return failForUnexpectedRequests({ handle: h2, boot1Stats, boot2Stats: h2.facade.getRoutingStats() });
      }
      assertV3TurnPassed(tRestart, h2.facade, opts.provider, 'Post-Restart Turn');
      if (nativeId && tRestart.nativeId && tRestart.nativeId !== nativeId) {
        throw new Error(`[Post-Restart Turn] Expected preserved nativeId '${nativeId}', got '${tRestart.nativeId}'.`);
      }
      checks.restartContinuity = {
        ok: true,
        handledBy: tRestart.handledBy,
        nativeId: tRestart.nativeId ?? nativeId,
        preservedNativeId: !nativeId || tRestart.nativeId === nativeId,
      };
      checks.unexpectedRequests = { ok: true, count: 0, items: [] };

      const boot2Stats = h2.facade.getRoutingStats();
      await h2.close();
      setActiveHandle(undefined);

      const manualProviderStoreCleanup = opts.provider === 'codex'
        ? {
            store: '~/.codex/',
            retainedNativeId: nativeId,
            instruction: `Archive or delete ONLY thread '${nativeId}' ('${sessionTitle}') inside Codex Desktop UI. Never edit ~/.codex/state_*.sqlite directly.`,
          }
        : {
            store: '~/.claude/projects/',
            encodedProjectDir,
            retainedNativeId: nativeId,
            command: `Remove-Item -Recurse -Force "$HOME\\.claude\\projects\\${encodedProjectDir}"`,
            note: `Verify the folder holds '${nativeId}.jsonl' and NEVER remove any other folder under ~/.claude/projects/.`,
          };

      return {
        ok: true,
        provider: opts.provider,
        scope: HONEST_SCOPE,
        executionPath: `ManagedSessions -> ProviderV3Facade -> ${opts.provider === 'codex' ? 'CodexV3Driver' : 'ClaudeV3Driver'} (in-process host tools)`,
        sessionId,
        sessionTitle,
        nativeId,
        checks,
        unexpectedRequests: [],
        routingStats: { boot1: boot1Stats, boot2: boot2Stats },
        manualProviderStoreCleanup,
      };
    },
  });
}

export async function runLive(opts, setupHooks) {
  const result = await executeCheckInHostTools(opts, setupHooks);
  if (!result.ok) {
    console.error(result.serialized);
    const err = new Error((result.receipt.failures ?? ['Live Check 4 failed.']).join(' | '));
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
      expectedDriver: opts.provider,
      provider: opts.provider,
      extraFields: {
        provider: opts.provider,
        scope: HONEST_SCOPE,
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
      `REFUSED (Rule 2): Live Check 4 executes real provider turns using the owner's existing CLI sign-in.\n`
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

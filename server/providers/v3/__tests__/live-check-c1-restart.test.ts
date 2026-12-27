import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeV3Driver } from '../drivers/claude-driver.js';
import { CodexV3Driver } from '../drivers/codex-driver.js';
import { resolveHostProviderDriverOptions } from '../../../runtime-host/host-process.js';
import { V2_ISOLATED_PATH_ENV_VARS, v2ChannelEnvDefaults } from '../../../../shared/install-channel.js';
// @ts-expect-error plain ESM live-check script outside server tsconfig
import {
  CHECK_ID,
  REQUIRED_ISOLATED_ENV_VARS,
  SCRIPT_REL,
  STATE_FILENAME,
  TASKKILL_EXE,
  assertTrialEnvIsolated,
  buildClaudeEditApprovalPolicy,
  buildCodexRefuseAllPolicy,
  buildDryRunPlan,
  buildTrialIsolatedEnv,
  computeOverallTrialStatus,
  computeSelfAncestorPids,
  evaluateAbortRunnerGuard,
  evaluateApprovalReopenEvidence,
  evaluateBoot1ReadyStatus,
  evaluateCleanQuitEvidence,
  evaluateFileEditOnDisk,
  evaluatePostRestartStopEvidence,
  evaluateSingleDeliveryEvidence,
  parseArgs,
  runPsAsync,
  runWiringCheck,
  selectAndValidateProviderModel,
  selectTrialProcesses,
  shouldAnswerReopenedApproval,
  shouldKillVerifiedProcess,
  verifyStandinProviderChild,
  writeLauncherCmd,
} from '../../../../scripts/live-checks/check-c1-runtime-host-restart.mjs';
// @ts-expect-error plain ESM live-check helper outside server tsconfig
import { MARKER_FILENAME, decideExpectedPendingRequest, buildProviderConfig } from '../../../../scripts/live-checks/live-check-harness.mjs';
// @ts-expect-error plain ESM stand-in helper outside server tsconfig
import { writeStandinC1Providers } from '../../../../scripts/live-checks/standin-c1-providers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live-checks', 'check-c1-runtime-host-restart.mjs');

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LIVE-CHECK-C1-RUNTIME-HOST-RESTART scripted runner & policies', () => {
  it('refuses live execution without --i-have-robins-ok (exit 2), supports --dry-run and --check-wiring (exit 0), and enforces port/path/flag guards', () => {
    const refused = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('--i-have-robins-ok');

    const dry = spawnSync(process.execPath, [SCRIPT_PATH, '--dry-run'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    expect(dry.status, dry.stderr).toBe(0);
    const plan = JSON.parse(dry.stdout) as {
      check: string;
      mode: string;
      seededProviderRoutes: Record<string, unknown>;
      sessionConfigs: { codex: Record<string, unknown>; claude: Record<string, unknown> };
    };
    expect(plan.check).toBe('LIVE-CHECK-C1-RUNTIME-HOST-RESTART');
    expect(plan.mode).toBe('dry-run');
    expect(plan.seededProviderRoutes).toMatchObject({
      allowManagedSessions: true,
      claudeManagedAuth: 'provider-approved',
      claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' },
      codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' },
    });
    expect(plan.sessionConfigs.codex).toMatchObject({
      policy: 'workspace',
      access: 'standard',
      network: 'on',
      approvals: 'scoped',
      trustRuntime: true,
    });

    const wiring = spawnSync(process.execPath, [SCRIPT_PATH, '--check-wiring'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    expect(wiring.status, wiring.stdout + wiring.stderr).toBe(0);
    const wiringJson = JSON.parse(wiring.stdout) as { ok: boolean; zeroCliSpawns: boolean; zeroAppLaunches: boolean };
    expect(wiringJson.ok).toBe(true);
    expect(wiringJson.zeroCliSpawns).toBe(true);
    expect(wiringJson.zeroAppLaunches).toBe(true);

    // Forbidden standing ports & conflicting flags are refused fail-closed.
    for (const forbidden of [4870, 4871, 4875, 4891, 4892, 4894, 4920, 4921, 4923, 4925]) {
      expect(() => parseArgs(['--port', String(forbidden)])).toThrow(/Refusing --port/);
    }
    expect(() => parseArgs(['--stand-in', '--i-have-robins-ok'])).toThrow(/Cannot combine/);

    // Outside-tmpdir --workdir is refused in buildDryRunPlan.
    expect(() => buildDryRunPlan(parseArgs(['--dry-run', '--workdir', REPO_ROOT]))).toThrow();
    expect(runWiringCheck(parseArgs(['--check-wiring'])).ok).toBe(true);
  });

  it('approval policy accepts ONLY Edit/MultiEdit/Write on sample.txt inside projectDir with allow-once and refuses everything else', () => {
    const projectDir = mkTemp('lattice-c1-policy-');
    const samplePath = path.join(projectDir, 'sample.txt');
    const otherPath = path.join(projectDir, 'other.txt');
    fs.writeFileSync(samplePath, 'line 1: initial\n', 'utf8');
    fs.writeFileSync(otherPath, 'other\n', 'utf8');

    const editPolicy = buildClaudeEditApprovalPolicy(projectDir, samplePath);
    const codexRefuseAll = buildCodexRefuseAllPolicy(projectDir);

    const okEdit = decideExpectedPendingRequest({
      id: 'req-ok',
      kind: 'approval',
      tool: 'Edit',
      input: { file_path: samplePath },
      decisions: ['allow-once', 'deny'],
    }, editPolicy);
    expect(okEdit.accepted).toBe(true);
    expect(okEdit.decision).toBe('allow-once');

    const badCases = [
      { id: 'req-bash', kind: 'approval', tool: 'Bash', input: { command: 'dir' }, decisions: ['allow-once', 'deny'] },
      { id: 'req-other', kind: 'approval', tool: 'Edit', input: { file_path: otherPath }, decisions: ['allow-once', 'deny'] },
      { id: 'req-trav', kind: 'approval', tool: 'Write', input: { file_path: path.join(projectDir, '..', 'escape.txt') }, decisions: ['allow-once', 'deny'] },
      { id: 'req-notarget', kind: 'approval', tool: 'Edit', input: {}, decisions: ['allow-once', 'deny'] },
      { id: 'req-noallow', kind: 'approval', tool: 'Edit', input: { file_path: samplePath }, decisions: ['allow-agent', 'deny'] },
    ];
    for (const req of badCases) {
      const verdict = decideExpectedPendingRequest(req, editPolicy);
      expect(verdict.accepted, req.id).toBe(false);
      expect(verdict.decision, req.id).toBe('deny');
    }

    const codexVerdict = decideExpectedPendingRequest({
      id: 'req-codex',
      kind: 'approval',
      tool: 'Edit',
      input: { file_path: samplePath },
      decisions: ['allow-once', 'deny'],
    }, codexRefuseAll);
    expect(codexVerdict.accepted).toBe(false);
    expect(codexVerdict.decision).toBe('deny');
  });

  it('pure evidence evaluators require hard proof for approval re-open, single delivery, disk edit, post-restart Stop, and clean Full Quit', () => {
    expect(evaluateApprovalReopenEvidence({
      preDetachRequestId: 'r1',
      preDetachBinding: 'a'.repeat(64),
      postReattachRequestId: 'r1',
      postReattachBinding: 'b'.repeat(64),
      postReattachState: 'pending',
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      answeredDecision: 'allow-once',
    }).ok).toBe(true);

    // Reject expired, unchanged binding, auto-answered, or missing verdict conflict.
    expect(evaluateApprovalReopenEvidence({
      preDetachRequestId: 'r1',
      preDetachBinding: 'a'.repeat(64),
      postReattachRequestId: 'r1',
      postReattachBinding: 'a'.repeat(64),
      postReattachState: 'pending',
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      answeredDecision: 'allow-once',
    }).ok).toBe(false);
    expect(evaluateApprovalReopenEvidence({
      preDetachRequestId: 'r1',
      preDetachBinding: 'a'.repeat(64),
      postReattachRequestId: 'r1',
      postReattachBinding: 'b'.repeat(64),
      postReattachState: 'pending',
      stillPendingAfterWait: false,
      fileUnchangedBeforeAnswer: false,
      verdictRefusedConflict: true,
      answeredDecision: 'allow-once',
    }).ok).toBe(false);

    expect(evaluateSingleDeliveryEvidence({ text: 'M_1\n1. one\n2. two\n', marker: 'M_1', checkNumberedLines: true }).ok).toBe(true);
    expect(evaluateSingleDeliveryEvidence({ text: 'M_1\nM_1\n', marker: 'M_1' }).ok).toBe(false);
    expect(evaluateSingleDeliveryEvidence({ text: 'M_1\n1. one\n1. one\n', marker: 'M_1', checkNumberedLines: true }).ok).toBe(false);

    const tmp = mkTemp('lattice-c1-disk-');
    const file = path.join(tmp, 'sample.txt');
    fs.writeFileSync(file, 'line 1: initial\nline 2: trial abc\n', 'utf8');
    expect(evaluateFileEditOnDisk({ filePath: file, expectedSubstring: 'line 2: trial abc', contentBefore: 'line 1: initial\n' }).ok).toBe(true);
    expect(evaluateFileEditOnDisk({ filePath: file, expectedSubstring: 'line 2: trial xyz', contentBefore: 'line 1: initial\n' }).ok).toBe(false);

    expect(evaluatePostRestartStopEvidence({
      sawRunningAfterReattach: true,
      stopRequested: true,
      finalExecution: 'interrupted',
      textLengthAtSettle: 100,
      textLengthAfterWait: 100,
      actionCount: 1,
    }).ok).toBe(true);
    expect(evaluatePostRestartStopEvidence({
      sawRunningAfterReattach: true,
      stopRequested: true,
      finalExecution: 'interrupted',
      textLengthAtSettle: 100,
      textLengthAfterWait: 150,
      actionCount: 1,
    }).ok).toBe(false);
    expect(evaluatePostRestartStopEvidence({
      sawRunningAfterReattach: true,
      stopRequested: true,
      finalExecution: 'finished',
      textLengthAtSettle: 100,
      textLengthAfterWait: 100,
      actionCount: 1,
    }).ok).toBe(false);

    expect(evaluateCleanQuitEvidence({ quitExitCode: 0, quitResult: 'exited', orphanPids: [], leftoverKeyFiles: [] }).ok).toBe(true);
    expect(evaluateCleanQuitEvidence({ quitExitCode: 0, quitResult: 'exited', orphanPids: [], leftoverKeyFiles: ['runtime-host.key'] }).ok).toBe(false);

    // Boot 1 (0 sessions/turns routed) must report ready-out-of-process-host (active: false, track 'ready') — never premature 'live'.
    expect(evaluateBoot1ReadyStatus({
      status: {
        runtimeHost: {
          routing: 'ready-out-of-process-host',
          active: false,
          standbyReady: true,
          survivesServiceRestart: true,
          activeTurnCount: 0,
        },
        tracks: [{ id: 'A2-runtime-host', state: 'ready' }],
      },
      rtOnOwnExe: true,
      termOnOwnExe: true,
    }).ok).toBe(true);
    expect(evaluateBoot1ReadyStatus({
      status: {
        runtimeHost: {
          routing: 'live-out-of-process-host',
          active: true,
          standbyReady: true,
          survivesServiceRestart: true,
          activeTurnCount: 0,
        },
        tracks: [{ id: 'A2-runtime-host', state: 'live-behind-switch' }],
      },
      rtOnOwnExe: true,
      termOnOwnExe: true,
    }).ok).toBe(false);
  });

  it('resolveHostProviderDriverOptions loads seeded Claude subscription-oauth + profile and Codex chatgpt route (plus unwrapped stand-in shims) from config.json', async () => {
    const root = mkTemp('lattice-c1-host-opts-');
    const dataDir = path.join(root, 'data');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(dataDir, { recursive: true });
    const standins = writeStandinC1Providers(binDir);
    const providers = buildProviderConfig({ provider: 'all', wiringOnly: false });
    providers.claudeBinary = standins.claudeCmd;
    providers.codexBinary = standins.codexCmd;
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers }, null, 2), 'utf8');

    const resolved = await resolveHostProviderDriverOptions(dataDir);
    expect(resolved.claude?.route).toEqual({
      apiProvider: 'firstParty',
      credential: 'subscription-oauth',
      selection: 'claude.ai',
    });
    expect(resolved.claude?.profile).toBeTruthy();
    expect(resolved.claude?.installedBinary?.prefixArgs?.[0]?.toLowerCase()).toBe(standins.claudeEntry.toLowerCase());
    expect(resolved.codex?.route).toEqual({ account: 'chatgpt', modelProvider: 'openai' });
    expect(resolved.codex?.binary?.prefixArgs?.[0]?.toLowerCase()).toBe(standins.codexEntry.toLowerCase());
  });

  it.each([false, true])('Claude stand-in distinguishes SDK servers from a supplied context bridge (%s)', attached => {
    const dir = mkTemp('lattice-c1-claude-status-');
    const { claudeEntry } = writeStandinC1Providers(dir);
    const mcpServers = { unrelated: { command: 'never-executed' }, ...(attached ? { agentic_context: { type: 'http', url: 'http://127.0.0.1:1/test' } } : {}) };
    const input = [{ subtype: 'initialize', sdkMcpServers: ['fixture-host', 'second-host'] }, { subtype: 'mcp_status' }]
      .map((request, i) => JSON.stringify({ type: 'control_request', request_id: String(i), request })).join('\n') + '\n';
    const result = spawnSync(process.execPath, [claudeEntry, '--mcp-config', JSON.stringify({ mcpServers })],
      { cwd: dir, input, encoding: 'utf8', timeout: 5000, windowsHide: true });
    expect(result.status).toBe(0);
    const status = JSON.parse(result.stdout.trim().split('\n')[1]!).response.response;
    expect(status.mcpServers.map((s: { name: string }) => s.name)).toEqual(['fixture-host', 'second-host', ...(attached ? ['agentic_context'] : [])]);
    expect(result.stdout).not.toContain('127.0.0.1');
  });

  it.skipIf(process.platform !== 'win32')('stand-in Claude & Codex shims speak real ClaudeV3Driver and CodexV3Driver protocols (approval -> sample.txt edit, Standard Local streaming -> Stop)', async () => {
    const root = mkTemp('lattice-c1-standin-proto-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const samplePath = path.join(projectDir, 'sample.txt');
    const initialSample = 'line 1: initial (proto)\n';
    fs.writeFileSync(samplePath, initialSample, 'utf8');

    const standins = writeStandinC1Providers(binDir);
    const providers = buildProviderConfig({ provider: 'all', wiringOnly: false });
    providers.claudeBinary = standins.claudeCmd;
    providers.codexBinary = standins.codexCmd;
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers }, null, 2), 'utf8');

    const hostOpts = await resolveHostProviderDriverOptions(dataDir);

    // 1. Verify standin-claude through real ClaudeV3Driver (subscription-oauth, auth status --json, --version, initialize, can_use_tool, sample.txt edit).
    const claudeDriver = new ClaudeV3Driver(hostOpts.claude);
    const claudeSession = await claudeDriver.openSession({
      sessionId: 'proto-claude-1',
      provider: 'claude',
      cwd: projectDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      title: 'Proto Claude',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });
    let claudeText = '';
    let claudeApproved = 0;
    try {
      const claudeRes = await claudeSession.dispatchTurn(
        {
          operationId: 'op-proto-claude',
          orderingScope: 'scope-proto-claude',
          fencingEpoch: 1,
          text: 'Print C1_CLAUDE_PRE_proto and edit sample.txt to add line 2: trial proto',
        },
        {
          emit: (evt) => {
            if (evt.kind === 'text' && typeof evt.text === 'string') claudeText += evt.text;
          },
          requestControl: (req, resolve) => {
            if (req.kind === 'approval' && req.title.includes('Edit')) {
              claudeApproved += 1;
              expect(req.decisions).toContain('allow-once');
              void resolve({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
            }
          },
        },
      );
      expect(claudeRes.state).toBe('finished');
      expect(claudeApproved).toBe(1);
      expect(evaluateSingleDeliveryEvidence({ text: claudeText, marker: 'C1_CLAUDE_PRE_proto' }).ok).toBe(true);
      expect(evaluateFileEditOnDisk({ filePath: samplePath, expectedSubstring: 'line 2: trial proto', contentBefore: initialSample }).ok).toBe(true);
    } finally {
      await claudeSession.close('proto test done');
    }

    // 2. Verify standin-codex through real CodexV3Driver (Standard Local, network on, scoped approvals, streaming -> cancelTurn).
    const codexDriver = new CodexV3Driver(hostOpts.codex);
    const codexSession = await codexDriver.openSession({
      sessionId: 'proto-codex-1',
      provider: 'codex',
      cwd: projectDir,
      visibility: 'durable',
      confinement: 'standard-local',
      title: 'Proto Codex',
      config: {
        model: 'gpt-5.4',
        policy: 'workspace',
        access: 'standard',
        network: 'on',
        approvals: 'scoped',
        trustRuntime: true,
      },
    });
    let codexText = '';
    let cancelSent = false;
    try {
      const codexRes = await codexSession.dispatchTurn(
        {
          operationId: 'op-proto-codex',
          orderingScope: 'scope-proto-codex',
          fencingEpoch: 1,
          text: 'Print C1_CODEX_PRE_proto and numbered lines 1 to 200.',
        },
        {
          emit: (evt) => {
            if (evt.kind === 'text' && typeof evt.text === 'string') {
              codexText += evt.text;
              if (!cancelSent && codexText.includes('C1_CODEX_PRE_proto') && codexText.includes('2.')) {
                cancelSent = true;
                void codexSession.cancelTurn('op-proto-codex', { cooperative: true, reason: 'proto stop' });
              }
            }
          },
        },
      );
      expect(['interrupted', 'cancelled']).toContain(codexRes.state);
      expect(cancelSent).toBe(true);
      expect(evaluateSingleDeliveryEvidence({ text: codexText, marker: 'C1_CODEX_PRE_proto', checkNumberedLines: true }).ok).toBe(true);
    } finally {
      await codexSession.close('proto test done');
      await codexDriver.dispose?.();
    }
  }, 45_000);

  it('Items #1-#8 review guards: isolated v2 env vars, PID+creationTime System32 kill, stand-in child proof, fail-closed explicit binaries, approval pre-answer gate, FAIL-never-INCONCLUSIVE, --abort, and non-blocking abortable PS', async () => {
    // Item 2: REQUIRED_ISOLATED_ENV_VARS stays in lockstep with V2_ISOLATED_PATH_ENV_VARS and v2ChannelEnvDefaults().
    expect([...REQUIRED_ISOLATED_ENV_VARS].sort()).toEqual([...V2_ISOLATED_PATH_ENV_VARS].sort());
    const v2Defaults = v2ChannelEnvDefaults({});
    const safeRoot = mkTemp('lattice-c1-iso-env-');
    const trialEnv = buildTrialIsolatedEnv({ safeRoot, port: 4894, orphanGraceMs: 120_000 });
    for (const key of Object.keys(v2Defaults)) {
      expect(typeof trialEnv[key], `missing v2ChannelEnvDefaults key ${key}`).toBe('string');
      expect(trialEnv[key].length, `empty v2ChannelEnvDefaults key ${key}`).toBeGreaterThan(0);
    }
    expect(assertTrialEnvIsolated(trialEnv, safeRoot).ok).toBe(true);
    // Rejects missing AOS_ISSUES_INBOX or pointing into real ~/.agentic-os/v2.
    const missingInbox = { ...trialEnv };
    delete missingInbox.AOS_ISSUES_INBOX;
    expect(() => assertTrialEnvIsolated(missingInbox, safeRoot)).toThrow(/AOS_ISSUES_INBOX/);
    const leakedV2 = { ...trialEnv, AOS_ISSUES_INBOX: path.join(os.homedir(), '.agentic-os', 'v2', 'issues-inbox') };
    expect(() => assertTrialEnvIsolated(leakedV2, safeRoot)).toThrow(/AOS_ISSUES_INBOX/);

    // Item 1: absolute System32 taskkill.exe and PID+creationTime verification.
    expect(path.isAbsolute(TASKKILL_EXE)).toBe(true);
    expect(TASKKILL_EXE.toLowerCase()).toMatch(/\\system32\\taskkill\.exe$/);
    expect(shouldKillVerifiedProcess({
      expectedPid: 4242,
      expectedCreationTime: '134000000000000000',
      liveProcess: { pid: 4242, creationTime: '134000000000000000' },
      selfPid: 9999,
    })).toEqual({ kill: true, reason: 'verified-match' });
    expect(shouldKillVerifiedProcess({
      expectedPid: 4242,
      expectedCreationTime: '134000000000000000',
      liveProcess: { pid: 4242, creationTime: '134000000000999999' },
      selfPid: 9999,
    }).kill).toBe(false);
    expect(shouldKillVerifiedProcess({
      expectedPid: 4242,
      expectedCreationTime: '134000000000000000',
      liveProcess: null,
      selfPid: 9999,
    }).reason).toBe('already-gone');
    expect(shouldKillVerifiedProcess({
      expectedPid: 4242,
      expectedCreationTime: '',
      liveProcess: { pid: 4242, creationTime: '134000000000000000' },
      selfPid: 9999,
    }).kill).toBe(false);
    expect(shouldKillVerifiedProcess({
      expectedPid: 9999,
      expectedCreationTime: '134000000000000000',
      liveProcess: { pid: 9999, creationTime: '134000000000000000' },
      selfPid: 9999,
    }).kill).toBe(false);

    // Item 6a: verifyStandinProviderChild requires active descendant inside standin-bin and rejects real CLI or non-descendants.
    const standinDir = path.join(safeRoot, 'standin-bin');
    fs.mkdirSync(standinDir, { recursive: true });
    const claudeEntry = path.join(standinDir, 'standin-claude.mjs');
    expect(verifyStandinProviderChild({
      runtimeHostPid: 100,
      standinDir,
      expectedEntryBasename: 'standin-claude.mjs',
      processes: [
        { pid: 100, parentPid: 50, executablePath: 'C:\\App\\Lattice Aspect v2.exe', commandLine: 'host-process.js' },
        { pid: 200, parentPid: 100, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: `"node.exe" "${claudeEntry}" --print` },
      ],
    }).ok).toBe(true);
    expect(verifyStandinProviderChild({
      runtimeHostPid: 100,
      standinDir,
      expectedEntryBasename: 'standin-claude.mjs',
      processes: [
        { pid: 100, parentPid: 50, executablePath: 'C:\\App\\Lattice Aspect v2.exe', commandLine: 'host-process.js' },
        { pid: 201, parentPid: 999, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: `"node.exe" "${claudeEntry}"` },
      ],
    }).ok).toBe(false);
    expect(verifyStandinProviderChild({
      runtimeHostPid: 100,
      standinDir,
      expectedEntryBasename: 'standin-claude.mjs',
      processes: [
        { pid: 100, parentPid: 50, executablePath: 'C:\\App\\Lattice Aspect v2.exe', commandLine: 'host-process.js' },
        { pid: 202, parentPid: 100, executablePath: 'C:\\Users\\someone\\claude.exe', commandLine: 'claude.exe --print' },
      ],
    }).ok).toBe(false);

    // Item 6b: resolveHostProviderDriverOptions fails closed when explicit claudeBinary/codexBinary does NOT exist (no PATH/bundled fallback).
    const brokenDataAbs = path.join(mkTemp('lattice-c1-broken-bin-abs-'), 'data');
    fs.mkdirSync(brokenDataAbs, { recursive: true });
    const missingClaudeAbs = path.join(brokenDataAbs, 'does-not-exist-claude.cmd');
    const missingCodexAbs = path.join(brokenDataAbs, 'does-not-exist-codex.cmd');
    fs.writeFileSync(path.join(brokenDataAbs, 'config.json'), JSON.stringify({
      providers: { claudeBinary: missingClaudeAbs, codexBinary: missingCodexAbs },
    }), 'utf8');
    const resolvedAbs = await resolveHostProviderDriverOptions(brokenDataAbs);
    expect(resolvedAbs.claude?.installedBinary?.path.toLowerCase()).toBe(path.resolve(missingClaudeAbs).toLowerCase());
    expect(resolvedAbs.claude?.bundledBinary).toBeUndefined();
    expect(resolvedAbs.codex?.binary?.path.toLowerCase()).toBe(path.resolve(missingCodexAbs).toLowerCase());
    expect(resolvedAbs.codex?.binary?.unavailableReason).toContain('could not be resolved');

    const brokenDataBare = path.join(mkTemp('lattice-c1-broken-bin-bare-'), 'data');
    fs.mkdirSync(brokenDataBare, { recursive: true });
    fs.writeFileSync(path.join(brokenDataBare, 'config.json'), JSON.stringify({
      providers: { claudeBinary: 'nonexistent-standin-claude-xyz', codexBinary: 'nonexistent-standin-codex-xyz' },
    }), 'utf8');
    const resolvedBare = await resolveHostProviderDriverOptions(brokenDataBare);
    expect(path.isAbsolute(resolvedBare.claude?.installedBinary?.path ?? '')).toBe(true);
    expect(resolvedBare.claude?.installedBinary?.path).toContain('__unresolved_claude_binary__');
    expect(resolvedBare.claude?.bundledBinary).toBeUndefined();
    expect(path.isAbsolute(resolvedBare.codex?.binary?.path ?? '')).toBe(true);
    expect(resolvedBare.codex?.binary?.path).toContain('__unresolved_codex_binary__');

    // Item 8: strict approval pre-answer gate + mismatched request id rejection.
    const fakeProj = path.join(safeRoot, 'proj');
    const fakeSample = path.join(fakeProj, 'sample.txt');
    const allowVerdict = { accepted: true, decision: 'allow-once', reason: 'matched' };
    expect(shouldAnswerReopenedApproval({
      preDetachReq: { id: 'req-1', binding: 'a'.repeat(64) },
      reopenedReq: { id: 'req-1', binding: 'b'.repeat(64), state: 'pending' },
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      policyCheck: allowVerdict,
      unexpectedRequestsCount: 0,
    }).allow).toBe(true);
    expect(shouldAnswerReopenedApproval({
      preDetachReq: { id: 'req-1', binding: 'a'.repeat(64) },
      reopenedReq: { id: 'req-OTHER', binding: 'b'.repeat(64), state: 'pending' },
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      policyCheck: allowVerdict,
    }).allow).toBe(false);
    expect(shouldAnswerReopenedApproval({
      preDetachReq: { id: 'req-1', binding: 'a'.repeat(64) },
      reopenedReq: { id: 'req-1', binding: 'b'.repeat(64), state: 'pending' },
      stillPendingAfterWait: false,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      policyCheck: allowVerdict,
    }).allow).toBe(false);
    expect(shouldAnswerReopenedApproval({
      preDetachReq: { id: 'req-1', binding: 'a'.repeat(64) },
      reopenedReq: { id: 'req-1', binding: 'b'.repeat(64), state: 'pending' },
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: false,
      verdictRefusedConflict: true,
      policyCheck: allowVerdict,
    }).allow).toBe(false);
    expect(evaluateApprovalReopenEvidence({
      preDetachRequestId: 'req-1',
      preDetachBinding: 'a'.repeat(64),
      postReattachRequestId: 'req-2',
      postReattachBinding: 'b'.repeat(64),
      postReattachState: 'pending',
      stillPendingAfterWait: true,
      fileUnchangedBeforeAnswer: true,
      verdictRefusedConflict: true,
      answeredDecision: 'allow-once',
    }).ok).toBe(false);
    void fakeSample;

    // Item 5: FAIL never INCONCLUSIVE on Claude failure, plus numbered lines above 200.
    expect(computeOverallTrialStatus({ ok: true, claudeProofPassed: true, codexInconclusive: false })).toBe('PASS');
    expect(computeOverallTrialStatus({ ok: false, claudeProofPassed: false, codexInconclusive: true })).toBe('FAIL');
    expect(computeOverallTrialStatus({ ok: false, claudeProofPassed: true, codexInconclusive: true, otherNonCodexFailures: true })).toBe('FAIL');
    expect(computeOverallTrialStatus({ ok: false, claudeProofPassed: true, codexInconclusive: true, otherNonCodexFailures: false })).toBe('INCONCLUSIVE');
    expect(evaluateSingleDeliveryEvidence({ text: 'M1\n250. line\n250. line\n', marker: 'M1', checkNumberedLines: true }).ok).toBe(false);

    // Item 3: --abort argument parsing + marked state file cleanup with dead/reused PID skipped safely.
    expect(parseArgs(['--abort'])).toMatchObject({ abort: true, abortTarget: '' });
    expect(parseArgs(['--abort', safeRoot])).toMatchObject({ abort: true, abortTarget: safeRoot });
    expect(parseArgs([`--abort=${safeRoot}`])).toMatchObject({ abort: true, abortTarget: safeRoot });
    expect(() => parseArgs(['--abort', '--stand-in'])).toThrow(/Cannot combine/);
    expect(() => parseArgs(['--abort', '--i-have-robins-ok'])).toThrow(/Cannot combine/);

    const abortDir = mkTemp('lattice-c1-restart-aborttest-');
    const runId = 'c1-restart-abort-test-1';
    fs.writeFileSync(path.join(abortDir, MARKER_FILENAME), JSON.stringify({ runId, script: SCRIPT_REL }), 'utf8');
    fs.writeFileSync(path.join(abortDir, STATE_FILENAME), JSON.stringify({
      check: CHECK_ID,
      script: SCRIPT_REL,
      runId,
      runner: { pid: 4_000_001, creationTime: '134000000000000000' },
      appExe: 'C:\\App\\Lattice Aspect v2.exe',
      workdir: abortDir,
      dataDir: path.join(abortDir, 'data'),
      processes: [
        // Impossible creationTime against current runner PID (must be skipped, never killed!) + nonexistent PID
        { pid: process.pid, creationTime: '1', role: 'self-guard-test' },
        { pid: 4_000_000, creationTime: '134000000000000000', role: 'dead-test' },
      ],
    }), 'utf8');
    const abortOut = spawnSync(process.execPath, [SCRIPT_PATH, '--abort', abortDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
    });
    expect(abortOut.status, abortOut.stdout + abortOut.stderr).toBe(0);
    const abortJson = JSON.parse(abortOut.stdout) as { ok: boolean; mode: string; runsFound: number; remaining: unknown[]; secretScan: { passed: boolean } };
    expect(abortJson.ok).toBe(true);
    expect(abortJson.mode).toBe('abort');
    expect(abortJson.runsFound).toBe(1);
    expect(abortJson.remaining).toEqual([]);
    expect(abortJson.secretScan.passed).toBe(true);
    expect(fs.existsSync(abortDir)).toBe(false);

    // Item 3: non-blocking runPsAsync aborts promptly (< 3s) instead of blocking 30s.
    if (process.platform === 'win32') {
      const ac = new AbortController();
      const started = Date.now();
      const t = setTimeout(() => ac.abort(), 400);
      await expect(runPsAsync('Start-Sleep -Seconds 30', { timeoutMs: 25_000, signal: ac.signal })).rejects.toThrow(/aborted/i);
      clearTimeout(t);
      expect(Date.now() - started).toBeLessThan(4_000);
    }
  }, 45_000);

  it('Final script-only pass guards (Items 1-4): parent-before-child tree walk, no /T kills, strict appExe/descendant cmdline & parent-chain exclusion, --abort live-runner guard + --force, and live model catalog validation', async () => {
    const scriptText = fs.readFileSync(SCRIPT_PATH, 'utf8');
    // Item 1: never pass '/T' to taskkill.exe.
    expect(scriptText).not.toMatch(/['"]\/T['"]/i);

    const appExe = 'C:\\Programs\\Lattice Aspect v2\\Lattice Aspect v2.exe';
    const safeRoot = 'C:\\Temp\\lattice-c1-restart-abc';
    const dataDir = `${safeRoot}\\data`;
    const allProcs = [
      // Runner parent chain (PID 10 -> 20 -> 30=self): even if a parent's commandLine mentions safeRoot or exe matches appExe, NEVER match!
      { pid: 10, parentPid: 1, name: 'explorer.exe', executablePath: 'C:\\Windows\\explorer.exe', commandLine: 'explorer.exe', creationTime: '100' },
      { pid: 20, parentPid: 10, name: 'pwsh.exe', executablePath: 'C:\\Windows\\pwsh.exe', commandLine: `pwsh -c "node runner --abort ${safeRoot}"`, creationTime: '200' },
      { pid: 30, parentPid: 20, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: `node check.mjs --abort ${safeRoot}`, creationTime: '300' },
      // Verified trial root (PID 500, ct=500) + valid child (501, ct=510) + older recycled-PPID process (502, ct=400 < 500 -> MUST BE EXCLUDED!)
      { pid: 500, parentPid: 10, name: 'Lattice Aspect v2.exe', executablePath: appExe, commandLine: `"${appExe}" --data "${dataDir}"`, creationTime: '500' },
      { pid: 501, parentPid: 500, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: `node standin-claude.mjs --data "${dataDir}"`, creationTime: '510' },
      { pid: 502, parentPid: 500, name: 'unrelated-old.exe', executablePath: 'C:\\other\\old.exe', commandLine: 'unrelated-old.exe', creationTime: '400' },
      // Detached trial app executable matching cmdline (PID 600, ct=600) + its valid child (601, ct=610)
      { pid: 600, parentPid: 9999, name: 'Lattice Aspect v2.exe', executablePath: appExe, commandLine: `"${appExe}" host-process.js "${dataDir}"`, creationTime: '600' },
      { pid: 601, parentPid: 600, name: 'broker.exe', executablePath: 'C:\\App\\broker.exe', commandLine: 'broker.exe', creationTime: '610' },
      // Unrelated user tool whose cmdline mentions safeRoot (PID 700 -> MUST BE EXCLUDED!)
      { pid: 700, parentPid: 10, name: 'notepad.exe', executablePath: 'C:\\Windows\\notepad.exe', commandLine: `notepad.exe "${safeRoot}\\notes.txt"`, creationTime: '700' },
    ];

    const ancestors = computeSelfAncestorPids(allProcs, 30);
    expect([...ancestors].sort((a, b) => a - b)).toEqual([10, 20, 30]);

    const selected = selectTrialProcesses({
      allProcesses: allProcs,
      roots: [{ pid: 500, creationTime: '500' }],
      appExe,
      dataDir,
      safeRoot,
      selfPid: 30,
    });
    const byPid = new Map(selected.map((p) => [p.pid, p]));
    expect([...byPid.keys()].sort((a, b) => a - b)).toEqual([500, 501, 600, 601]);
    expect(byPid.get(500)?.matchedBy).toBe('tree+cmdline');
    expect(byPid.get(501)?.matchedBy).toBe('tree+cmdline');
    expect(byPid.get(501)?.depth).toBe(1);
    expect(byPid.get(600)?.matchedBy).toBe('cmdline');
    expect(byPid.get(601)?.matchedBy).toBe('tree');
    expect(byPid.get(601)?.depth).toBe(1);
    // Excluded: older child (502), unrelated notepad (700), self & parent chain (10, 20, 30).
    expect(byPid.has(502)).toBe(false);
    expect(byPid.has(700)).toBe(false);
    expect(byPid.has(20)).toBe(false);
    expect(byPid.has(30)).toBe(false);

    // Item 3: parseArgs --force + evaluateAbortRunnerGuard.
    const tmpTarget = mkTemp('lattice-c1-restart-force-');
    expect(parseArgs(['--abort', tmpTarget, '--force'])).toMatchObject({ abort: true, abortTarget: tmpTarget, force: true });
    expect(() => parseArgs(['--force'])).toThrow(/only be used with --abort/);
    expect(evaluateAbortRunnerGuard({
      stateRunner: { pid: 1234, creationTime: '500' },
      liveRunnerProcess: null,
      hasExplicitTarget: false,
      force: false,
    }).action).toBe('proceed');
    expect(evaluateAbortRunnerGuard({
      stateRunner: { pid: 1234, creationTime: '500' },
      liveRunnerProcess: { pid: 1234, creationTime: '500' },
      hasExplicitTarget: false,
      force: false,
    }).action).toBe('skip-live-runner');
    expect(evaluateAbortRunnerGuard({
      stateRunner: { pid: 1234, creationTime: '500' },
      liveRunnerProcess: { pid: 1234, creationTime: '500' },
      hasExplicitTarget: true,
      force: false,
    }).action).toBe('skip-live-runner');
    expect(evaluateAbortRunnerGuard({
      stateRunner: { pid: 1234, creationTime: '500' },
      liveRunnerProcess: { pid: 1234, creationTime: '500' },
      hasExplicitTarget: true,
      force: true,
    }).action).toBe('proceed');

    // Item 3 end-to-end CLI test on Windows: live runner is skipped by bare --abort and refused by --abort <dir>,
    // then terminated cleanly by --abort <dir> --force.
    if (process.platform === 'win32') {
      const dummyRunner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        const dummyPid = dummyRunner.pid!;
        const ctRaw = await runPsAsync(
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${dummyPid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString() }`,
          { timeoutMs: 10_000 },
        );
        expect(ctRaw).toMatch(/^\d+$/);
        const liveAbortDir = mkTemp('lattice-c1-restart-liveabort-');
        const liveRunId = 'c1-restart-live-runner-test';
        fs.writeFileSync(path.join(liveAbortDir, MARKER_FILENAME), JSON.stringify({ runId: liveRunId, script: SCRIPT_REL }), 'utf8');
        fs.writeFileSync(path.join(liveAbortDir, STATE_FILENAME), JSON.stringify({
          check: CHECK_ID,
          script: SCRIPT_REL,
          runId: liveRunId,
          runner: { pid: dummyPid, creationTime: ctRaw },
          appExe,
          workdir: liveAbortDir,
          dataDir: path.join(liveAbortDir, 'data'),
          processes: [],
        }), 'utf8');

        // 1. Bare --abort skips the live run without touching it.
        const bareAbort = spawnSync(process.execPath, [SCRIPT_PATH, '--abort'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 20_000,
        });
        expect(bareAbort.status, bareAbort.stdout + bareAbort.stderr).toBe(0);
        const bareJson = JSON.parse(bareAbort.stdout) as { skippedLiveRuns: Array<{ runId: string }> };
        expect(bareJson.skippedLiveRuns.some((r) => r.runId === liveRunId)).toBe(true);
        expect(fs.existsSync(liveAbortDir)).toBe(true);

        // 2. Explicit --abort <dir> without --force refuses (exit 1) and leaves runner alive.
        const noForceAbort = spawnSync(process.execPath, [SCRIPT_PATH, '--abort', liveAbortDir], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 20_000,
        });
        expect(noForceAbort.status).toBe(1);
        const noForceJson = JSON.parse(noForceAbort.stdout) as { ok: boolean; skippedLiveRuns: Array<{ runId: string }> };
        expect(noForceJson.ok).toBe(false);
        expect(noForceJson.skippedLiveRuns.some((r) => r.runId === liveRunId)).toBe(true);
        expect(fs.existsSync(liveAbortDir)).toBe(true);

        // 3. Explicit --abort <dir> --force kills the live runner individually (no /T) and cleans up.
        const forceAbort = spawnSync(process.execPath, [SCRIPT_PATH, '--abort', liveAbortDir, '--force'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 20_000,
        });
        expect(forceAbort.status, forceAbort.stdout + forceAbort.stderr).toBe(0);
        const forceJson = JSON.parse(forceAbort.stdout) as { ok: boolean; killed: number[]; remaining: unknown[] };
        expect(forceJson.ok).toBe(true);
        expect(forceJson.killed).toContain(dummyPid);
        expect(forceJson.remaining).toEqual([]);
        expect(fs.existsSync(liveAbortDir)).toBe(false);
      } finally {
        try { dummyRunner.kill('SIGKILL'); } catch { /* already terminated */ }
      }
    }

    // Item 4: live model catalog validation & unpinned liveRun command.
    expect(selectAndValidateProviderModel({
      provider: 'claude',
      override: '',
      catalogModels: [],
      standIn: false,
      fallback: 'claude-sonnet-4-5',
    })).toMatchObject({ ok: false, code: 'CATALOG_UNAVAILABLE' });
    expect(selectAndValidateProviderModel({
      provider: 'claude',
      override: 'claude-sonnet-4-5',
      catalogModels: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-6' }],
      standIn: false,
    })).toMatchObject({ ok: false, code: 'UNKNOWN_MODEL' });
    expect(selectAndValidateProviderModel({
      provider: 'codex',
      override: 'gpt-5.4',
      catalogModels: [{ id: 'gpt-5.4-codex' }],
      standIn: false,
    })).toMatchObject({ ok: false, code: 'UNKNOWN_MODEL' });
    expect(selectAndValidateProviderModel({
      provider: 'claude',
      override: '',
      catalogModels: [{ id: 'claude-opus-4-6' }, { id: 'claude-sonnet-4-6', isDefault: true }],
      standIn: false,
    })).toMatchObject({ ok: true, model: 'claude-sonnet-4-6', source: 'catalog-default' });
    expect(selectAndValidateProviderModel({
      provider: 'codex',
      override: 'gpt-5.4',
      catalogModels: [{ id: 'gpt-5.4' }],
      standIn: false,
    })).toMatchObject({ ok: true, model: 'gpt-5.4', source: 'override-verified' });
    expect(selectAndValidateProviderModel({
      provider: 'claude',
      override: '',
      catalogModels: [],
      standIn: true,
      fallback: 'claude-sonnet-4-5',
    })).toMatchObject({ ok: true, model: 'claude-sonnet-4-5', source: 'standin-fallback' });

    const plan = buildDryRunPlan(parseArgs(['--dry-run']));
    expect(plan.commands.liveRun).not.toContain('--claude-model');
    expect(plan.commands.liveRun).not.toContain('--codex-model');
  }, 45_000);

  it('Stage 1 C2: buildTrialIsolatedEnv omits LATTICE_NATIVE_RUNTIME_HOST* overrides and writeLauncherCmd strips inherited LATTICE_NATIVE_RUNTIME_HOST* vars', () => {
    const safeRoot = mkTemp('lattice-c1-default-on-env-');
    const trialEnv = buildTrialIsolatedEnv({ safeRoot, port: 4894, orphanGraceMs: 120_000 });
    expect(trialEnv.LATTICE_INSTALL_CHANNEL).toBe('v2');
    expect('LATTICE_NATIVE_RUNTIME_HOST' in trialEnv).toBe(false);
    expect('LATTICE_NATIVE_RUNTIME_HOST_ROUTE' in trialEnv).toBe(false);
    expect(Object.keys(trialEnv).filter((k) => k.startsWith('LATTICE_NATIVE_RUNTIME_HOST'))).toEqual([]);

    const saved = {
      LATTICE_NATIVE_RUNTIME_HOST: process.env.LATTICE_NATIVE_RUNTIME_HOST,
      LATTICE_NATIVE_RUNTIME_HOST_ROUTE: process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE,
      LATTICE_NATIVE_RUNTIME_HOST_EXTRA: process.env.LATTICE_NATIVE_RUNTIME_HOST_EXTRA,
    };
    process.env.LATTICE_NATIVE_RUNTIME_HOST = 'off';
    process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE = 'off';
    process.env.LATTICE_NATIVE_RUNTIME_HOST_EXTRA = '1';
    try {
      const launcherPath = path.join(safeRoot, 'launch-trial.cmd');
      const info = writeLauncherCmd({
        launcherPath,
        safeRoot,
        appExe: 'C:\\Programs\\Lattice Aspect v2\\Lattice Aspect v2.exe',
        port: 4894,
        dataDir: path.join(safeRoot, 'data'),
        profileDir: path.join(safeRoot, 'profile'),
        localDir: path.join(safeRoot, 'local'),
        backupsDir: path.join(safeRoot, 'backups'),
        orphanGraceMs: 120_000,
      });
      expect(info.strippedEnvVarNames).toContain('LATTICE_NATIVE_RUNTIME_HOST');
      expect(info.strippedEnvVarNames).toContain('LATTICE_NATIVE_RUNTIME_HOST_ROUTE');
      expect(info.strippedEnvVarNames).toContain('LATTICE_NATIVE_RUNTIME_HOST_EXTRA');
      const cmdText = fs.readFileSync(launcherPath, 'ascii');
      expect(cmdText).toContain('set LATTICE_NATIVE_RUNTIME_HOST=\r\n');
      expect(cmdText).toContain('set LATTICE_NATIVE_RUNTIME_HOST_ROUTE=\r\n');
      expect(cmdText).toContain('set LATTICE_NATIVE_RUNTIME_HOST_EXTRA=\r\n');
      expect(cmdText).not.toMatch(/set "LATTICE_NATIVE_RUNTIME_HOST/i);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

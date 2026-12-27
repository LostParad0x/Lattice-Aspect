import { describe, expect, it } from 'vitest';
import {
  BROKER_RECOVERY_POLICY,
  BROKER_TIMEOUTS,
  DEFAULT_WORKLOAD_POLICIES,
  ENV_ALLOWLIST_KEYS,
  POSIX_CUSTODY_CONTRACT,
  POWERSHELL_LEGACY_ADAPTER_SPEC,
  PosixCustodyContractSchema,
  SPAWN_REFUSALS,
  SPAWN_REFUSAL_SET,
  WIN32_BROKER_ERROR_CODES,
  WIN32_BROKER_MAX_BUFFER_BYTES,
  WIN32_BROKER_MAX_FRAME_BYTES,
  WIN32_BROKER_MAX_REQUEST_ID,
  WIN32_BROKER_PROTOCOL_VERSION,
  WIN32_JOB_CUSTODY_PROFILES,
  WIN32_JOB_LIMIT_FLAGS,
  WIN32_PROBE_JOB_PREFIX,
  Win32BrokerRequestSchemasByOpV1,
  Win32BrokerResponseSchemasByOpV1,
  assertValidTerminationTarget,
  isAbsoluteExecutablePath,
  isValidVerifiedProcessIdentity,
  parseWin32BrokerFrameV1,
  parseWin32BrokerResponseForOpV1,
  sanitizeSpawnEnv,
  serializeWin32BrokerFrameV1,
  takeServiceHandlesOnce,
  type ServiceHandleHolder,
  type VerifiedProcessIdentity,
  type Win32BrokerProtocolV1,
  type Win32BrokerRequestOpV1,
} from './contract.js';

const SAMPLE_ID: VerifiedProcessIdentity = {
  pid: 777,
  createdAtNs: '133770012345678900',
  executablePath: 'C:\\Users\\you\\tools\\claude.exe',
};
const SAMPLE_NONCE = '0123456789abcdef0123456789abcdef';
const SAMPLE_UUID_V4 = '11111111-1111-4111-8111-111111111111';

describe('server/process/contract', () => {
  describe('Workload matrix, Win32 job custody & broker recovery policy (A1)', () => {
    it('defines all seven workload kinds with explicit onBrokerExit and onServiceExit dispositions', () => {
      expect(Object.keys(DEFAULT_WORKLOAD_POLICIES).sort()).toEqual([
        'command_bounded',
        'daemon_long_lived',
        'detached_leave_running',
        'local_mcp',
        'probe_oneshot',
        'terminal_interactive',
        'turn_managed',
      ]);
      expect(DEFAULT_WORKLOAD_POLICIES.turn_managed).toEqual({
        kind: 'turn_managed',
        onBrokerExit: 'survive_and_reclaim',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 7000,
        holdChildrenAfterNormalExit: true,
        maxOutputBytes: 4 * 1024 * 1024,
        allowBreakaway: true,
        brokerReplaceable: true,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.terminal_interactive).toEqual({
        kind: 'terminal_interactive',
        onBrokerExit: 'terminate_tree',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 3000,
        holdChildrenAfterNormalExit: false,
        maxOutputBytes: 4 * 1024 * 1024,
        allowBreakaway: true,
        brokerReplaceable: false,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.command_bounded).toEqual({
        kind: 'command_bounded',
        onBrokerExit: 'terminate_tree',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 3000,
        holdChildrenAfterNormalExit: true,
        maxOutputBytes: 4 * 1024 * 1024,
        allowBreakaway: true,
        brokerReplaceable: false,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.local_mcp).toEqual({
        kind: 'local_mcp',
        onBrokerExit: 'terminate_tree',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 5000,
        holdChildrenAfterNormalExit: false,
        maxOutputBytes: 4 * 1024 * 1024,
        allowBreakaway: true,
        brokerReplaceable: false,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.daemon_long_lived).toEqual({
        kind: 'daemon_long_lived',
        onBrokerExit: 'unaffected',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 5000,
        holdChildrenAfterNormalExit: false,
        maxOutputBytes: 4 * 1024 * 1024,
        allowBreakaway: true,
        brokerReplaceable: true,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.probe_oneshot).toEqual({
        kind: 'probe_oneshot',
        onBrokerExit: 'survive_and_reclaim',
        onServiceExit: 'terminate_tree',
        cooperativeGraceMs: 0,
        holdChildrenAfterNormalExit: false,
        maxOutputBytes: 1 * 1024 * 1024,
        allowBreakaway: false,
        brokerReplaceable: true,
        activeProcessLimit: 12,
      });
      expect(DEFAULT_WORKLOAD_POLICIES.detached_leave_running).toEqual({
        kind: 'detached_leave_running',
        onBrokerExit: 'unaffected',
        onServiceExit: 'survive_detached',
        cooperativeGraceMs: 0,
        holdChildrenAfterNormalExit: false,
        maxOutputBytes: 0,
        allowBreakaway: true,
        brokerReplaceable: true,
      });
    });

    it('locks exact Win32 Job Object flags and handle ownership matching runtime-job.ts', () => {
      expect(WIN32_JOB_LIMIT_FLAGS).toEqual({
        ACTIVE_PROCESS: 0x0008,
        DIE_ON_UNHANDLED_EXCEPTION: 0x0400,
        BREAKAWAY_OK: 0x0800,
        SILENT_BREAKAWAY_OK: 0x1000,
        KILL_ON_JOB_CLOSE: 0x2000,
      });
      expect(WIN32_JOB_CUSTODY_PROFILES.lifetimeJob).toEqual({
        preResumeFlags: 0x0800 | 0x1000 | 0x0400 | 0x2000,
        postResumeFlags: 0x0800 | 0x1000 | 0x0400 | 0x2000,
        heldByBroker: true,
        heldByServiceCopy: true,
      });
      expect(WIN32_JOB_CUSTODY_PROFILES.turn_managed).toEqual({
        preResumeFlags: 0x2000 | 0x0800,
        postResumeFlags: 0x0800,
        heldByBroker: true,
        heldByServiceCopy: true,
        clearedFalseBrokerExit: 'survive_and_reclaim',
      });
      expect(WIN32_JOB_CUSTODY_PROFILES.turn_managed_node_spawn_own).toEqual({
        preResumeFlags: 0x0800,
        postResumeFlags: 0x0800,
        heldByBroker: true,
        heldByServiceCopy: false,
      });
      expect(WIN32_JOB_CUSTODY_PROFILES.probe_oneshot).toEqual({
        preResumeFlags: 0x2000 | 0x0008,
        postResumeFlags: 0x2000 | 0x0008,
        heldByBroker: true,
        heldByServiceCopy: true,
        clearedFalseBrokerExit: 'survive_and_reclaim',
        activeProcessLimit: 12,
        namedJobPrefix: WIN32_PROBE_JOB_PREFIX,
      });
      expect(WIN32_JOB_CUSTODY_PROFILES.terminal_interactive.heldByServiceCopy).toBe(false);
      expect(WIN32_JOB_CUSTODY_PROFILES.terminal_interactive.clearKillOnCloseOnSelfExit).toBe(true);
      expect(WIN32_JOB_CUSTODY_PROFILES.command_bounded.preResumeFlags).toBe(0x2000 | 0x0800 | 0x0008);
      expect(WIN32_JOB_CUSTODY_PROFILES.command_bounded.iocpCompletionPort).toBe(true);
      expect(WIN32_JOB_CUSTODY_PROFILES.detached_leave_running).toEqual({
        preResumeFlags: 0,
        postResumeFlags: 0,
        heldByBroker: false,
        heldByServiceCopy: false,
      });
    });

    it('locks broker recovery policy, timeouts, and SPAWN_REFUSALS', () => {
      expect(BROKER_RECOVERY_POLICY).toEqual({
        reclaimBeforeNewRequests: true,
        maxReclaimTries: 3,
        replaceableCheckRequired: true,
        wedgedFallbackToPlainSpawn: true,
        startFailureBackoffMs: 60_000,
      });
      expect(BROKER_TIMEOUTS).toEqual({
        readyTimeoutMs: 30_000,
        requestTimeoutMs: 15_000,
        startTimeoutMs: 60_000,
        keyWaitMs: 5_000,
        goneWaitMs: 5_000,
        heldAfterExitMs: 60_000,
      });
      expect([...SPAWN_REFUSALS]).toEqual([2, 3, 193, 206, 267]);
      for (const code of [2, 3, 193, 206, 267]) expect(SPAWN_REFUSAL_SET.has(code)).toBe(true);
      expect(SPAWN_REFUSAL_SET.has(5)).toBe(false);
    });
  });

  describe('ENV_ALLOWLIST_KEYS & sanitizeSpawnEnv', () => {
    it('strips secrets, tokens, proxies, and preload hooks while preserving allowlisted platform keys', () => {
      const source = {
        Path: 'C:\\Windows\\System32',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Users\\you\\AppData\\Local\\Temp',
        USERPROFILE: 'C:\\Users\\you',
        LANG: 'en_US.UTF-8',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        AGENTIC_OS_CURSOR_API_KEY: 'cursor-secret',
        HF_TOKEN: 'hf_secret_token',
        GITHUB_TOKEN: 'ghp_secret',
        AWS_SECRET_ACCESS_KEY: 'aws_secret',
        NODE_OPTIONS: '--require ./inject.js',
        LD_PRELOAD: '/tmp/evil.so',
        BASH_ENV: '/tmp/hook.sh',
        HTTP_PROXY: 'http://127.0.0.1:9999',
        UNRELATED_UNDEFINED: undefined,
      };
      const sanitized = sanitizeSpawnEnv(source);
      expect(sanitized).toEqual({
        Path: 'C:\\Windows\\System32',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Users\\you\\AppData\\Local\\Temp',
        USERPROFILE: 'C:\\Users\\you',
        LANG: 'en_US.UTF-8',
      });
      for (const secretKey of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'AGENTIC_OS_CURSOR_API_KEY', 'HF_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'LD_PRELOAD', 'BASH_ENV', 'HTTP_PROXY']) {
        expect(ENV_ALLOWLIST_KEYS.has(secretKey)).toBe(false);
        expect(sanitized).not.toHaveProperty(secretKey);
      }
    });

    it('permits explicitly allowlisted keys and applies explicitOverrides case-insensitively', () => {
      const source = {
        PATH: '/usr/bin',
        CLAUDE_CONFIG_DIR: '/tmp/standin-claude',
        OPENAI_API_KEY: 'must-stay-stripped',
        CUSTOM_TOKEN: 'explicit-ok',
      };
      const sanitized = sanitizeSpawnEnv(source, {
        extraAllowlist: ['claude_config_dir', 'CUSTOM_TOKEN'],
        explicitOverrides: { path: '/opt/bin', LATTICE_MODE: 'worker', CLAUDE_CONFIG_DIR: undefined },
      });
      expect(sanitized).toEqual({
        CUSTOM_TOKEN: 'explicit-ok',
        path: '/opt/bin',
        LATTICE_MODE: 'worker',
      });
    });

    it('deduplicates mixed-case keys and rejects NUL bytes', () => {
      expect(Object.keys(sanitizeSpawnEnv({ Path: 'C:\\A', PATH: 'C:\\B' }))).toEqual(['Path']);
      expect(() => sanitizeSpawnEnv({ PATH: 'C:\\A\0B' })).toThrow(/null bytes/i);
      expect(() => sanitizeSpawnEnv({ PATH: 'C:\\A' }, { explicitOverrides: { TERM: 'xterm\0' } })).toThrow(/null bytes/i);
    });
  });

  describe('VerifiedProcessIdentity, path hardening (P2) & assertValidTerminationTarget', () => {
    it('accepts local Windows drive-rooted and POSIX single-slash executable paths', () => {
      expect(isValidVerifiedProcessIdentity({ pid: 4242, createdAtNs: '133770000000000000', executablePath: 'C:\\Program Files\\nodejs\\node.exe', jobHandleId: 'turn:gen-1' })).toBe(true);
      expect(isValidVerifiedProcessIdentity({ pid: 99, createdAtNs: '987654321', executablePath: '/usr/local/bin/node' })).toBe(true);
      expect(() => assertValidTerminationTarget(SAMPLE_ID)).not.toThrow();
    });

    it('rejects UNC, Win32 device paths, bare PIDs, zero/non-numeric createdAtNs, and relative paths', () => {
      expect(isAbsoluteExecutablePath('\\\\server\\share\\bin\\tool.exe')).toBe(false);
      expect(isAbsoluteExecutablePath('//server/share/bin/tool')).toBe(false);
      expect(isAbsoluteExecutablePath('\\\\?\\C:\\Windows\\System32\\cmd.exe')).toBe(false);
      expect(isAbsoluteExecutablePath('\\\\.\\pipe\\test')).toBe(false);
      expect(isAbsoluteExecutablePath('/')).toBe(false);

      expect(() => assertValidTerminationTarget(4242)).toThrow(/bare-PID/i);
      expect(() => assertValidTerminationTarget(null)).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 0, createdAtNs: '123', executablePath: 'C:\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 0x1_0000_0000, createdAtNs: '123', executablePath: 'C:\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '0', executablePath: 'C:\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123abc', executablePath: 'C:\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123', executablePath: 'node.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123', executablePath: '\\\\server\\share\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123', executablePath: '\\\\?\\C:\\app.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123', executablePath: 'C:node.exe' })).toThrow();
      expect(() => assertValidTerminationTarget({ pid: 100, createdAtNs: '123', executablePath: '\\Windows\\cmd.exe' })).toThrow();
    });
  });

  describe('Win32BrokerProtocolV1 all 20 ops, events, error registry & Zod schemas (A2, A6, A7, P2, P3)', () => {
    const validRequests: Record<Win32BrokerRequestOpV1, Win32BrokerProtocolV1> = {
      ping: { protocolVersion: 1, id: 1, op: 'ping' },
      spawn: {
        protocolVersion: 1, id: 2, op: 'spawn', key: 'turn:1', app: 'C:\\Users\\you\\tools\\claude.exe',
        expectedExecutable: 'C:\\Users\\you\\tools\\claude.exe', commandLine: '"C:\\Users\\you\\tools\\claude.exe" --version',
        envBlock: ['PATH=C:\\Windows\\System32'], cwd: 'C:\\Users\\you\\project', pipeName: '\\\\.\\pipe\\lattice-start-1', nonce: SAMPLE_NONCE, hide: true,
      },
      'spawn-probe': {
        protocolVersion: 1, id: 3, op: 'spawn-probe', key: SAMPLE_UUID_V4, app: 'C:\\Users\\you\\tools\\opencode.exe',
        expectedExecutable: 'C:\\Users\\you\\tools\\opencode.exe', commandLine: '"C:\\Users\\you\\tools\\opencode.exe" acp',
        envBlock: ['PATH=C:\\Windows\\System32'], cwd: 'C:\\Users\\you\\probe', pipeName: '\\\\.\\pipe\\lattice-probe-1', nonce: SAMPLE_NONCE, hide: true,
        probeDeadlineTicks: 900_000, activeProcessLimit: 12,
      },
      reclaim: { protocolVersion: 1, id: 4, op: 'reclaim', key: 'turn:1', nonce: SAMPLE_NONCE, identity: SAMPLE_ID, serviceProcessHandle: 4096, serviceJobHandle: 4100 },
      terminate: { protocolVersion: 1, id: 5, op: 'terminate', key: 'turn:1' },
      'exit-of': { protocolVersion: 1, id: 6, op: 'exit-of', key: 'turn:1' },
      own: { protocolVersion: 1, id: 7, op: 'own', key: 'daemon:1', pid: 501, executablePath: 'C:\\Program Files\\nodejs\\node.exe', ownerPid: 100 },
      'own-terminal': { protocolVersion: 1, id: 8, op: 'own-terminal', key: 'terminal:1', pid: 502, executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ownerPid: 100 },
      'own-command': { protocolVersion: 1, id: 9, op: 'own-command', key: 'cmd:1', pid: 503, executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ownerPid: 100, activeProcessLimit: 12 },
      'limit-hit': { protocolVersion: 1, id: 10, op: 'limit-hit', key: 'cmd:1' },
      release: { protocolVersion: 1, id: 11, op: 'release', key: 'terminal:1' },
      members: { protocolVersion: 1, id: 12, op: 'members', key: 'turn:1' },
      describe: { protocolVersion: 1, id: 13, op: 'describe', pid: 777 },
      adopt: { protocolVersion: 1, id: 14, op: 'adopt', key: 'turn:1' },
      'adopt-members': { protocolVersion: 1, id: 15, op: 'adopt-members', key: 'turn:1' },
      detach: { protocolVersion: 1, id: 16, op: 'detach', key: 'turn:1', serviceProcessHandle: 4096, serviceJobHandle: 4100 },
      unhold: { protocolVersion: 1, id: 17, op: 'unhold', serviceProcessHandle: 4096, serviceJobHandle: 0 },
      'end-member': { protocolVersion: 1, id: 18, op: 'end-member', key: 'turn:1', target: SAMPLE_ID, requireHelper: true },
      'end-job': { protocolVersion: 1, id: 19, op: 'end-job', key: 'turn:1', adopt: true },
      inspect: { protocolVersion: 1, id: 20, op: 'inspect', pid: 777, expected: SAMPLE_ID, end: true },
    };

    const validResponses: Record<Win32BrokerRequestOpV1, unknown[]> = {
      ping: [{ pong: true }],
      spawn: [
        { result: 'started', identity: SAMPLE_ID, serviceHandles: [4096, 4100], cleared: true },
        { result: 'started', identity: SAMPLE_ID, serviceHandles: [4096, 0], cleared: false },
        { result: 'cancelled' },
        { result: 'exists' },
        { result: 'failed', stage: 'create', code: 2, created: false },
        { result: 'failed', stage: 'mismatch', code: -3, created: true, pid: 777, gone: true },
      ],
      'spawn-probe': [
        { result: 'started', identity: SAMPLE_ID, serviceHandles: [4096, 4100], cleared: false },
        { result: 'cancelled' },
        { result: 'exists' },
        { result: 'failed', stage: 'probe-deadline', code: -1 },
      ],
      reclaim: [
        { result: 'reclaimed', job: true, ended: false },
        { result: 'failed', stage: 'identity', code: -3 },
      ],
      terminate: [{ result: 'cancelled' }, { result: 'detached' }, { result: 'gone' }, { result: 'ended' }, { result: 'refused', code: 5 }],
      'exit-of': [{ result: 'detached' }, { result: 'running' }, { result: 'unknown' }, { result: 'exited', code: 0 }],
      own: [{ result: 'attached', identity: SAMPLE_ID, adopted: 1, missed: 0 }, { result: 'exists' }, { result: 'inaccessible' }, { result: 'mismatch' }, { result: 'gone' }, { result: 'failed', code: 5 }],
      'own-terminal': [{ result: 'attached', identity: SAMPLE_ID, adopted: 0, missed: 0 }, { result: 'mismatch' }],
      'own-command': [{ result: 'attached', identity: SAMPLE_ID, adopted: 0, missed: 0 }, { result: 'failed', code: -2 }],
      'limit-hit': [{ result: 'detached' }, { result: 'hit' }, { result: 'no' }],
      release: [{ result: 'detached' }, { result: 'released' }, { result: 'kept', code: 5 }],
      members: [{ attached: true, runtimeAlive: true, members: [{ pid: 777, createdAtNs: '133770012345678900', executablePath: 'C:\\Users\\you\\tools\\claude.exe', parentPid: 100, parentAlive: true, cpuTicks: '42', role: 'runtime', appContainer: false, state: 'running' }] }],
      describe: [{ member: null }, { member: { pid: 777, createdAtNs: '0', role: 'other', state: 'inaccessible' } }],
      adopt: [{ result: 'detached' }, { result: 'gone' }, { result: 'adopted', adopted: 2, missed: 0 }],
      'adopt-members': [{ result: 'detached' }, { result: 'adopted', adopted: 1, missed: 1 }],
      detach: [{ result: 'detached' }],
      unhold: [{ result: 'released' }],
      'end-member': [
        { result: 'gone' }, { result: 'same' }, { result: 'not-member' }, { result: 'reused' },
        { result: 'inaccessible' }, { result: 'detached' }, { result: 'refused' }, { result: 'not-helper' },
      ],
      'end-job': [
        { result: 'detached' },
        { result: 'refused', code: 5 },
        {
          result: 'ended', remaining: 0, adopted: 1,
          measurement: { rootPid: 777, limit: 12, peakActive: 3, rootAtPeak: true, descendantsAtPeak: 2, consoleHostsAtPeak: 0, kernelPeakActive: 3, total: 3, finalActive: 0, limitTerminated: 0, samples: 4, failedSamples: 0, incompletePidSamples: 0 },
        },
      ],
      inspect: [{ state: 'same', identity: SAMPLE_ID }, { state: 'gone' }, { state: 'reused', identity: SAMPLE_ID }, { state: 'inaccessible', detail: 'denied' }],
    };

    it('validates all 20 request ops and all 20 response op value schemas', () => {
      const requestOps = Object.keys(Win32BrokerRequestSchemasByOpV1) as Win32BrokerRequestOpV1[];
      const responseOps = Object.keys(Win32BrokerResponseSchemasByOpV1) as Win32BrokerRequestOpV1[];
      expect(requestOps).toHaveLength(20);
      expect(responseOps).toHaveLength(20);
      expect(requestOps.sort()).toEqual(responseOps.sort());

      for (const op of requestOps) {
        const line = serializeWin32BrokerFrameV1(validRequests[op]);
        expect(parseWin32BrokerFrameV1(line)).toEqual(validRequests[op]);
        for (const value of validResponses[op]) {
          const respFrame = JSON.stringify({ protocolVersion: 1, id: 1, ok: true, value });
          const parsed = parseWin32BrokerResponseForOpV1(op, respFrame);
          expect(parsed.ok).toBe(true);
          if (parsed.ok) expect(parsed.value).toEqual(value);
        }
      }
      // Cross-op mismatch must fail per-op validation
      expect(() => parseWin32BrokerResponseForOpV1('ping', JSON.stringify({ protocolVersion: 1, id: 1, ok: true, value: { result: 'detached' } }))).toThrow(/Invalid Win32BrokerProtocolV1 response value/);
    });

    it('validates all 4 broker events including ready.serviceVerified', () => {
      const events: Win32BrokerProtocolV1[] = [
        { protocolVersion: 1, event: 'ready', brokerPid: 1200, createdAtNs: '133770000000000001', serviceVerified: true, capabilities: ['job-custody', 'suspended-spawn'] },
        { protocolVersion: 1, event: 'made', key: 'turn:1', nonce: SAMPLE_NONCE, identity: SAMPLE_ID, serviceProcessHandle: 4096 },
        { protocolVersion: 1, event: 'job-held', key: 'turn:1', nonce: SAMPLE_NONCE, serviceJobHandle: 4100 },
        { protocolVersion: 1, event: 'exit', key: 'turn:1', nonce: SAMPLE_NONCE, code: 0 },
      ];
      for (const evt of events) {
        expect(parseWin32BrokerFrameV1(serializeWin32BrokerFrameV1(evt))).toEqual(evt);
      }
      // ready without serviceVerified must fail
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, event: 'ready', brokerPid: 1200, createdAtNs: '133770000000000001', capabilities: [] }))).toThrow();
    });

    it('enforces id bounds (1..2_147_483_647) and restricts id: 0 strictly to MALFORMED_JSON / INVALID_REQUEST', () => {
      expect(WIN32_BROKER_ERROR_CODES).toHaveLength(19);
      expect(WIN32_BROKER_MAX_BUFFER_BYTES).toBe(4_000_000);
      expect(WIN32_BROKER_MAX_FRAME_BYTES).toBe(4_000_000);
      expect(WIN32_BROKER_MAX_REQUEST_ID).toBe(2_147_483_647);

      const errMalformed = parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 0, ok: false, error: { code: 'MALFORMED_JSON', message: 'bad json' } }));
      expect('ok' in errMalformed && errMalformed.ok === false && errMalformed.id === 0).toBe(true);
      const errZero = parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 0, ok: false, error: { code: 'INVALID_REQUEST', message: 'bad id' } }));
      expect('ok' in errZero && errZero.ok === false && errZero.id === 0).toBe(true);

      // id: 0 rejected on other error codes, ok: true, and requests
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 0, ok: false, error: { code: 'TIMEOUT', message: 'timed out' } }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 0, ok: true, value: { pong: true } }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 0, op: 'ping' }))).toThrow();

      // id > 2_147_483_647 rejected everywhere
      const overMax = WIN32_BROKER_MAX_REQUEST_ID + 1;
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: overMax, op: 'ping' }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: overMax, ok: true, value: { pong: true } }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: overMax, ok: false, error: { code: 'TIMEOUT', message: 'late' } }))).toThrow();
    });

    it('enforces spawn-probe deadline & UUID-v4 D key, envBlock NUL safety, and strict unknown-field rejection', () => {
      // Missing probeDeadlineTicks or non-UUIDv4 key rejected
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests['spawn-probe'], probeDeadlineTicks: undefined }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests['spawn-probe'], probeDeadlineTicks: 0 }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests['spawn-probe'], key: 'turn:not-a-uuid' }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests['spawn-probe'], key: '11111111-1111-1111-8111-111111111111' }))).toThrow();

      // envBlock NUL byte and missing '=' rejected
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests.spawn, envBlock: ['PATH=C:\\Windows\0bad'] }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ ...validRequests.spawn, envBlock: ['INVALID_NO_EQUALS'] }))).toThrow();

      // Unknown extra fields rejected (.strict())
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 1, op: 'ping', extraField: true }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, id: 1, ok: true, value: { pong: true, extra: 1 } }))).toThrow();
      expect(() => parseWin32BrokerFrameV1(JSON.stringify({ protocolVersion: 1, event: 'exit', key: 'turn:1', nonce: SAMPLE_NONCE, code: 0, extra: 1 }))).toThrow();

      // Oversized frame rejected
      const huge = 'x'.repeat(WIN32_BROKER_MAX_FRAME_BYTES + 1);
      expect(() => parseWin32BrokerFrameV1(huge)).toThrow();
      expect(() => serializeWin32BrokerFrameV1({ protocolVersion: 1, id: 1, ok: false, error: { code: 'INTERNAL_ERROR', message: huge } })).toThrow(/maximum byte bound/i);
    });

    it('implements at-most-once service handle claim and covers all 20 ops in PowerShellLegacyAdapterSpec', () => {
      const holder: ServiceHandleHolder = { handles: [4096, 4100] };
      const first = takeServiceHandlesOnce(holder);
      const second = takeServiceHandlesOnce(holder);
      expect(first).toEqual({ serviceProcessHandle: 4096, serviceJobHandle: 4100 });
      expect(second).toBeUndefined();
      expect(holder.handles).toBeUndefined();

      const adapterOps = Object.keys(POWERSHELL_LEGACY_ADAPTER_SPEC.ops).sort();
      expect(adapterOps).toEqual(Object.keys(Win32BrokerRequestSchemasByOpV1).sort());
    });
  });

  describe('POSIX custody contract & structural schema lock (A3, A7)', () => {
    it('validates POSIX_CUSTODY_CONTRACT and explicit unenforceable guarantees', () => {
      expect(PosixCustodyContractSchema.parse(POSIX_CUSTODY_CONTRACT)).toEqual(POSIX_CUSTODY_CONTRACT);
      expect(POSIX_CUSTODY_CONTRACT.unenforceableGuarantees.descendantSessionEscape).toMatch(/setsid|setpgid/i);
      expect(POSIX_CUSTODY_CONTRACT.unenforceableGuarantees.portableKillOnClose).toMatch(/PR_SET_PDEATHSIG/);
      expect(POSIX_CUSTODY_CONTRACT.unenforceableGuarantees.portableActiveProcessLimit).toMatch(/RLIMIT_NPROC|cgroups v2/i);
    });

    it('locks the exported WP-0 structural schema surface', () => {
      expect({
        protocolVersion: WIN32_BROKER_PROTOCOL_VERSION,
        maxFrameBytes: WIN32_BROKER_MAX_FRAME_BYTES,
        maxBufferBytes: WIN32_BROKER_MAX_BUFFER_BYTES,
        maxRequestId: WIN32_BROKER_MAX_REQUEST_ID,
        probeJobPrefix: WIN32_PROBE_JOB_PREFIX,
        workloadKinds: Object.keys(DEFAULT_WORKLOAD_POLICIES).sort(),
        requestOps: Object.keys(Win32BrokerRequestSchemasByOpV1).sort(),
        responseOps: Object.keys(Win32BrokerResponseSchemasByOpV1).sort(),
        errorCodes: [...WIN32_BROKER_ERROR_CODES],
        spawnRefusals: [...SPAWN_REFUSALS],
      }).toEqual({
        protocolVersion: 1,
        maxFrameBytes: 4_000_000,
        maxBufferBytes: 4_000_000,
        maxRequestId: 2_147_483_647,
        probeJobPrefix: 'Global\\LatticeAspect.OpenCodeProbe.',
        workloadKinds: ['command_bounded', 'daemon_long_lived', 'detached_leave_running', 'local_mcp', 'probe_oneshot', 'terminal_interactive', 'turn_managed'],
        requestOps: [
          'adopt', 'adopt-members', 'describe', 'detach', 'end-job', 'end-member', 'exit-of', 'inspect',
          'limit-hit', 'members', 'own', 'own-command', 'own-terminal', 'ping', 'reclaim', 'release',
          'spawn', 'spawn-probe', 'terminate', 'unhold',
        ],
        responseOps: [
          'adopt', 'adopt-members', 'describe', 'detach', 'end-job', 'end-member', 'exit-of', 'inspect',
          'limit-hit', 'members', 'own', 'own-command', 'own-terminal', 'ping', 'reclaim', 'release',
          'spawn', 'spawn-probe', 'terminate', 'unhold',
        ],
        errorCodes: [
          'MALFORMED_JSON', 'INVALID_REQUEST', 'UNSUPPORTED_VERSION', 'UNKNOWN_OP', 'MISSING_CAPABILITY',
          'EXISTS', 'SERVICE_UNAVAILABLE', 'PIPE_ERROR', 'PIPE_OWNER_MISMATCH', 'IMAGE_MISMATCH',
          'JOB_ATTACH_FAILED', 'PROBE_DEADLINE_EXPIRED', 'PROBE_GENERATION_INVALID', 'HANDLE_DUP_FAILED',
          'IDENTITY_MISMATCH', 'ACCESS_DENIED', 'TERMINATE_REFUSED', 'TIMEOUT', 'INTERNAL_ERROR',
        ],
        spawnRefusals: [2, 3, 193, 206, 267],
      });
    });

    it('accepts optional verified orphan re-custody fields on own-terminal while rejecting unknown keys', () => {
      const valid = Win32BrokerRequestSchemasByOpV1['own-terminal'].safeParse({
        protocolVersion: 1,
        id: 88,
        op: 'own-terminal',
        key: 'terminal-host-reown',
        pid: 4242,
        executablePath: 'C:\\Program Files\\nodejs\\node.exe',
        ownerPid: 9001,
        allowOrphaned: true,
        expectedCreatedAtNs: '1796432100000000000',
        previousOwnerPid: 1234,
      });
      expect(valid.success).toBe(true);

      const unknownField = Win32BrokerRequestSchemasByOpV1['own-terminal'].safeParse({
        protocolVersion: 1,
        id: 89,
        op: 'own-terminal',
        key: 'terminal-host-reown',
        pid: 4242,
        executablePath: 'C:\\Program Files\\nodejs\\node.exe',
        ownerPid: 9001,
        allowOrphaned: true,
        extra: 'nope',
      });
      expect(unknownField.success).toBe(false);
    });
  });
});

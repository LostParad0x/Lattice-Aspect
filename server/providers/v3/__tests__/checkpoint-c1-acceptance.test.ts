import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FS_WATCH_SECRET_BASENAME_RE } from '../../../fs-watch/service.js';
import { RuntimeHostClient } from '../../../runtime-host/client.js';
import {
  filetimeTicksToUnixNs,
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  isHostProcessAlive,
  readAndVerifyHostDescriptor,
  resolveCurrentHostBuildId,
  runtimeHostDescriptorPath,
  terminalHostDescriptorPath,
  waitForPidExit,
  writeHostDescriptor,
} from '../../../runtime-host/host-descriptor.js';
import { RUNTIME_HOST_PROTOCOL_VERSION } from '../../../runtime-host/protocol.js';
import {
  spawnRuntimeHostProcess,
  type SpawnedRuntimeHostHandle,
} from '../../../runtime-host/host-process.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import {
  resolveRuntimeHostNodeExecutable,
  SupervisedRuntimeHostClient,
} from '../../../runtime-host/supervised-client.js';
import type { ProviderCapabilities, ProviderControlRequest, ProviderDriver, ProviderSession, ProviderTurnEvent } from '../contract.js';
import { ProviderV3Facade } from '../facade.js';
import {
  buildRuntimeHostPolicyEnvelope,
  verifyPolicyEnvelopeComplete,
  type RuntimeHostPolicyEnvelopeInput,
} from '../host-policy-transport.js';
import { SendLedger } from '../ledger.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..');
const HOST_PROCESS_URL = pathToFileURL(path.join(REPO_ROOT, 'server', 'runtime-host', 'host-process.ts')).href;
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function makeBasePolicyInput(
  workDir: string,
  overrides: Partial<RuntimeHostPolicyEnvelopeInput> = {},
): RuntimeHostPolicyEnvelopeInput {
  return {
    provider: 'claude',
    confinement: 'project-restricted',
    cwd: workDir,
    allowedRoots: [workDir],
    protectedRoots: [path.join(workDir, '.protected')],
    attachmentRoots: [path.join(workDir, 'attachments')],
    hostTools: ['vault_read'],
    vaultReadRoots: [path.join(workDir, 'vault-read')],
    vaultWriteRoots: [],
    searchProtected: true,
    visibility: 'durable',
    watcherOutsideSource: false,
    accountIdentity: 'acct-c1',
    title: 'Checkpoint C1 Session',
    approvalMode: 'scoped',
    networkGrant: { mode: 'allowlist', destinations: ['api.anthropic.com'] },
    ...overrides,
  };
}

function makeLocalCaps(): ProviderCapabilities {
  return {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
    interactiveQuestions: true,
    hostTools: true,
    mcpGating: true,
    mcpReadOnly: true,
    attachments: true,
    directImages: false,
    toolPictures: false,
    nativeTitleSync: true,
    ephemeralHelperMode: true,
    backgroundTasks: false,
    subagents: false,
    fork: false,
    rewind: false,
    compact: false,
    confinementModes: ['read-only', 'project-restricted', 'standard-local'],
  };
}

function makeSimpleLocalDriver(tag: string): ProviderDriver {
  const caps = makeLocalCaps();
  return {
    id: 'claude',
    lifecycle: 'persistent',
    capabilities: caps,
    async respondControl() {
      return { accepted: true, state: 'resolved' };
    },
    async renameTitle(_sid, title) {
      return { synced: true, title };
    },
    async openSession(spec): Promise<ProviderSession> {
      return {
        sessionId: spec.sessionId,
        provider: 'claude',
        lifecycle: 'persistent',
        visibility: spec.visibility,
        nativeId: spec.nativeId ?? `local-${spec.sessionId}`,
        capabilities: caps,
        async respondControl() {
          return { accepted: true, state: 'resolved' };
        },
        async renameTitle(title) {
          return { synced: true, title };
        },
        async dispatchTurn(input, sink) {
          sink.emit({ kind: 'text', text: `${tag}:${input.text}` });
          return {
            operationId: input.operationId,
            state: 'finished',
            text: `${tag}:${input.text}`,
            executionEnded: true,
            resourceState: 'resources_released',
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() { /* noop */ },
      };
    },
  };
}

interface OutOfProcessStandInHost {
  readonly child: ChildProcess;
  readonly endpoint: string;
  readonly authToken: string;
  readonly traceFile: string;
  readTrace(): {
    openCalls: number;
    turnCalls: number;
    closeCalls: number;
    cancelCalls: number;
    lastOpenSpec: Record<string, unknown> | null;
    lastTurnMetadata: Record<string, unknown> | null;
    lastApprovalDecision: string;
    lastQuestionAnswer: string;
    allowedToolText: string;
    deniedToolSuccess: boolean | null;
  };
}

async function spawnStandInRuntimeHostChild(
  rootDir: string,
  journalDir: string,
  tag: string,
): Promise<OutOfProcessStandInHost> {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\lattice-c1-${tag}-${process.pid}-${Date.now()}`
    : path.join(rootDir, `c1-${tag}.sock`);
  const authToken = 'e'.repeat(64);
  const traceFile = path.join(rootDir, `trace-${tag}.json`);
  const scriptFile = path.join(rootDir, `standin-c1-${tag}.mts`);

  fs.writeFileSync(
    scriptFile,
    `
import fs from 'node:fs';
import { RuntimeHostServer } from ${JSON.stringify(HOST_PROCESS_URL)};

const trace = {
  openCalls: 0,
  turnCalls: 0,
  closeCalls: 0,
  cancelCalls: 0,
  lastOpenSpec: null as Record<string, unknown> | null,
  lastTurnMetadata: null as Record<string, unknown> | null,
  lastApprovalDecision: '',
  lastQuestionAnswer: '',
  allowedToolText: '',
  deniedToolSuccess: null as boolean | null,
};
const writeTrace = () => fs.writeFileSync(${JSON.stringify(traceFile)}, JSON.stringify(trace), 'utf8');
writeTrace();

const capabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: true,
  interactiveQuestions: true,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: false,
  toolPictures: false,
  nativeTitleSync: true,
  ephemeralHelperMode: true,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local'] as const,
};

const standInDriver = {
  id: 'claude' as const,
  lifecycle: 'persistent' as const,
  capabilities,
  async respondControl() { return { accepted: true, state: 'resolved' as const }; },
  async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
  async openSession(spec: Record<string, unknown>) {
    trace.openCalls += 1;
    const netGrant = spec.networkGrant as { granted?: boolean; covered?: (r: { host?: string; tool: string }) => boolean } | undefined;
    trace.lastOpenSpec = {
      cwd: spec.cwd,
      confinement: spec.confinement,
      allowedRoots: spec.allowedRoots,
      protectedRoots: spec.protectedRoots,
      hostTools: spec.hostTools,
      networkGranted: Boolean(netGrant?.granted),
      networkCoversAnthropic: Boolean(netGrant?.covered?.({ host: 'api.anthropic.com', tool: 'fetch' })),
      networkCoversOther: Boolean(netGrant?.covered?.({ host: 'evil.example.com', tool: 'fetch' })),
    };
    writeTrace();

    const activeCancelResolvers = new Map<string, () => void>();

    return {
      sessionId: String(spec.sessionId),
      provider: 'claude' as const,
      lifecycle: 'persistent' as const,
      visibility: spec.visibility as 'durable' | 'ephemeral-helper',
      nativeId: (spec.nativeId as string | undefined) ?? ('native-' + String(spec.sessionId)),
      capabilities,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(title: string) { return { synced: true, title }; },
      async dispatchTurn(
        input: { operationId: string; text: string; metadata?: Record<string, unknown> },
        sink: {
          emit: (e: { kind: 'text'; text: string } | { kind: 'control_request'; request: Record<string, unknown> } | { kind: 'control_resolved'; requestId: string; decision: string; receipt: string }) => void;
          acknowledged?: (nativeTurnId: string) => void;
          identified?: (nativeId: string) => void;
          requestControl?: (
            req: Record<string, unknown>,
            resolve: (resp: { requestId: string; decision: string; answers?: Record<string, readonly string[]> }) => Promise<{ accepted: boolean; state: 'sent' | 'resolved' }>,
          ) => void;
          invokeHostTool?: (call: { callId: string; toolName: string; input: unknown }) => Promise<{ success: boolean; text: string }>;
        },
      ) {
        trace.turnCalls += 1;
        trace.lastTurnMetadata = input.metadata ?? null;
        writeTrace();

        sink.identified?.('native-' + String(spec.sessionId));
        sink.acknowledged?.('nturn-' + input.operationId);

        if (input.text === '__NETWORK__') return { operationId: input.operationId, state: 'finished' as const, executionEnded: true, resourceState: 'resources_released' as const };
        if (input.text === '__HANG_FOR_CRASH__') {
          sink.emit({ kind: 'text', text: 'CRASH_TURN_STARTED:' });
          await new Promise<void>(() => { /* intentionally hangs until host process is SIGKILLed */ });
        }

        if (input.text === '__WAIT_FOR_CANCEL__') {
          sink.emit({ kind: 'text', text: 'CANCEL_TURN_RUNNING:' });
          await new Promise<void>((resolve) => {
            activeCancelResolvers.set(input.operationId, resolve);
          });
          activeCancelResolvers.delete(input.operationId);
          return {
            operationId: input.operationId,
            state: 'interrupted' as const,
            text: 'CANCEL_TURN_RUNNING:COOPERATIVELY_CANCELLED',
            executionEnded: true,
            resourceState: 'resources_released' as const,
          };
        }

        // Full interactive + host-tool + multi-delta streaming round-trip
        sink.emit({ kind: 'text', text: 'DELTA_1:' });

        const okTool = await sink.invokeHostTool!({
          callId: 'c1-tool-ok',
          toolName: 'vault_read',
          input: { note: 'vision.md' },
        });
        const deniedTool = await sink.invokeHostTool!({
          callId: 'c1-tool-denied',
          toolName: 'unlisted_secret_tool',
          input: {},
        });
        trace.allowedToolText = okTool.text;
        trace.deniedToolSuccess = deniedTool.success;
        writeTrace();

        let approvalDecision = '';
        await new Promise<void>((resolve) => {
          const approval = {
            requestId: 'c1-apr-1',
            sessionId: String(spec.sessionId),
            operationId: input.operationId,
            kind: 'approval',
            title: 'Approve build step',
            detail: 'Run verification command',
            scope: 'workspace',
            decisions: ['allow-once', 'deny'],
            createdAt: new Date().toISOString(),
          };
          // The ACP driver both registers the resolver and streams these events. The host also journals them.
          sink.requestControl!(approval, async (resp) => {
            approvalDecision = resp.decision;
            trace.lastApprovalDecision = approvalDecision;
            writeTrace();
            sink.emit({ kind: 'control_resolved', requestId: resp.requestId, decision: resp.decision, receipt: 'sent:' + resp.decision });
            resolve();
            return { accepted: true, state: 'sent' as const };
          });
          sink.emit({ kind: 'control_request', request: approval });
        });

        let branchAnswer = '';
        await new Promise<void>((resolve) => {
          sink.requestControl!(
            {
              requestId: 'c1-q-1',
              sessionId: String(spec.sessionId),
              operationId: input.operationId,
              kind: 'question',
              title: 'Select release lane',
              detail: 'Choose lane',
              scope: 'workspace',
              decisions: ['answer'],
              questions: [{ id: 'lane', question: 'Which lane?', options: ['stable', 'canary'] }],
              createdAt: new Date().toISOString(),
            },
            async (resp) => {
              branchAnswer = resp.answers?.lane?.[0] ?? '';
              trace.lastQuestionAnswer = branchAnswer;
              writeTrace();
              resolve();
              return { accepted: true, state: 'resolved' as const };
            },
          );
        });

        const digest = typeof input.metadata?.policyEnvelopeDigest === 'string' ? input.metadata.policyEnvelopeDigest : 'missing';
        const approvalMode = typeof input.metadata?.policyApprovalMode === 'string' ? input.metadata.policyApprovalMode : 'none';
        sink.emit({
          kind: 'text',
          text: 'DELTA_2:' + digest + ':' + approvalMode + ':' + approvalDecision + ':' + branchAnswer + ':' + okTool.text + ':denied=' + String(deniedTool.success),
        });
        return {
          operationId: input.operationId,
          state: 'finished' as const,
          nativeTurnId: 'nturn-' + input.operationId,
          text: 'DELTA_1:DELTA_2:' + digest + ':' + approvalMode + ':' + approvalDecision + ':' + branchAnswer + ':' + okTool.text + ':denied=' + String(deniedTool.success),
          executionEnded: true,
          resourceState: 'resources_released' as const,
        };
      },
      async cancelTurn(operationId: string, opts?: { cooperative?: boolean }) {
        trace.cancelCalls += 1;
        writeTrace();
        const resolver = activeCancelResolvers.get(operationId);
        if (resolver) resolver();
        return {
          cancelled: true,
          cooperative: Boolean(opts?.cooperative),
          executionEnded: true,
          resourcesReleased: true,
        };
      },
      async close() {
        trace.closeCalls += 1;
        writeTrace();
      },
    };
  },
};

async function main() {
  const server = new RuntimeHostServer({
    journalDir: ${JSON.stringify(journalDir)},
    endpoint: ${JSON.stringify(endpoint)},
    authToken: ${JSON.stringify(authToken)},
    defaultDriversFailClosed: true,
    drivers: [standInDriver],
  });
  await server.start();
  process.stdout.write(JSON.stringify({ ready: true, endpoint: server.endpoint }) + '\\n');
  process.on('SIGTERM', () => { void server.close().finally(() => process.exit(0)); });
}
main().catch((err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(1);
});
`,
    'utf8',
  );

  const child = spawn(process.execPath, ['--import', TSX_IMPORT_URL, scriptFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  await new Promise<void>((resolve, reject) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => reject(new Error(`Stand-in C1 host child timed out. stderr=${errBuf}`)), 15_000);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      if (outBuf.includes('"ready":true')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => { errBuf += chunk.toString('utf8'); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Stand-in C1 host child exited early (${String(code)}): ${errBuf}`));
    });
  });

  return {
    child,
    endpoint,
    authToken,
    traceFile,
    readTrace: () => JSON.parse(fs.readFileSync(traceFile, 'utf8')),
  };
}

describe('Track C — Checkpoint C1 Runtime-Host Integration & Acceptance Suite', () => {
  const tempDirs: string[] = [];
  const supervisedClients: SupervisedRuntimeHostClient[] = [];
  const adapters: ManagedRuntimeHostAdapter[] = [];
  const facades: ProviderV3Facade[] = [];
  const rawClients: RuntimeHostClient[] = [];
  const spawnedHosts: SpawnedRuntimeHostHandle[] = [];
  const rawChildren: ChildProcess[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (facades.length > 0) {
      await facades.pop()?.dispose().catch(() => undefined);
    }
    while (adapters.length > 0) {
      adapters.pop()?.dispose();
    }
    while (supervisedClients.length > 0) {
      await supervisedClients.pop()?.shutdown().catch(() => undefined);
    }
    while (rawClients.length > 0) {
      rawClients.pop()?.disconnect();
    }
    while (spawnedHosts.length > 0) {
      spawnedHosts.pop()?.kill();
    }
    while (rawChildren.length > 0) {
      const child = rawChildren.pop();
      try { child?.kill('SIGKILL'); } catch { /* already dead */ }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('OR-1 carries a real grant through the runtime host only for its named operation and resumes offline', async () => {
    const root = mkTemp('lattice-c1-network-');
    const workDir = path.join(root, 'workspace');
    const protectedDir = path.join(workDir, '.protected');
    const journalDir = path.join(root, 'journal');
    const facadeDataDir = path.join(root, 'facade-data');
    fs.mkdirSync(protectedDir, { recursive: true });

    const oop = await spawnStandInRuntimeHostChild(root, journalDir, 'roundtrip');
    rawChildren.push(oop.child);

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir: facadeDataDir,
      attachExisting: { endpoint: oop.endpoint, authToken: oop.authToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({
      host: sup,
      dataDir: path.join(root, 'adapter-data'),
      allowedRoots: [workDir],
      protectedRoots: [protectedDir],
    });
    adapters.push(adapter);

    const facade = new ProviderV3Facade({
      dataDir: facadeDataDir,
      runtimeHostAdapter: adapter,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(facade);

    const sessionId = 'researcher';
    const base = { sessionId, provider: 'claude', cwd: workDir, visibility: 'durable', confinement: 'project-restricted',
      config: { policy: 'review', model: 'fixture', network: 'ask', trustRuntime: true } } as const;
    const networkGrant = { granted: true, grantId: 'ng1234567890', operationId: 'approved', covered: () => true,
      grant: () => undefined, scopes: ['action', 'agent'] as const };
    const send = (operationId: string, fencingEpoch: number) => facade.sendTurn({
      sessionId, orderingScope: sessionId, operationId, fencingEpoch, text: '__NETWORK__',
    });
    const first = await facade.openOrResume({ ...base, networkGrant });
    expect(first.route).toBe('runtime-host');
    expect(oop.readTrace().lastOpenSpec).toMatchObject({ networkGranted: true, networkCoversAnthropic: true, networkCoversOther: true });
    expect((await send('approved', 1)).result.state).toBe('finished');
    expect(oop.readTrace().turnCalls).toBe(1);
    // The live session cannot reuse the previous grant, even if a caller forgets to reopen.
    const stale = await send('unapproved', 2).catch((e: Error) => e);
    expect(stale instanceof Error ? stale.message : stale.result.error).toMatch(/network|grant/i);
    expect(oop.readTrace().turnCalls).toBe(1);
    // A reattached host already has the session, but the new service has no earlier input fingerprint.
    const resumed = await facade.openOrResume({ ...base, nativeId: first.nativeId });
    expect(resumed.nativeId).toBe(first.nativeId);
    expect(oop.readTrace().lastOpenSpec).toMatchObject({ networkGranted: false, networkCoversAnthropic: false, networkCoversOther: false });
    expect((await send('after', 3)).result.state).toBe('finished');
    expect(oop.readTrace().turnCalls).toBe(2);
    await facade.openOrResume({ ...base, networkGrant: { ...networkGrant, operationId: 'another' } });
    expect(oop.readTrace().lastOpenSpec).toMatchObject({ networkGranted: true });
    const substituted = await facade.sendTurn({
      sessionId, orderingScope: sessionId, operationId: 'another', fencingEpoch: 4, text: '__NETWORK__',
      runtimeNetworkGrant: { mode: 'managed-turn', sessionId, operationId: 'another', grantId: 'ng0000000000' },
    }).catch((e: Error) => e);
    expect(substituted instanceof Error ? substituted.message : substituted.result.error).toMatch(/network|grant|policy/i);
    expect(oop.readTrace().turnCalls).toBe(2);
  }, 30_000);

  it('completes full ProviderV3Facade -> ManagedRuntimeHostAdapter -> out-of-process lattice-runtime-host round-trip with signed C1 policy envelope, streaming deltas, approval & question controls, host-tool callbacks, cooperative cancel, and clean close', async () => {
    const root = mkTemp('lattice-c1-roundtrip-');
    const workDir = path.join(root, 'workspace');
    const protectedDir = path.join(workDir, '.protected');
    const journalDir = path.join(root, 'journal');
    const facadeDataDir = path.join(root, 'facade-data');
    fs.mkdirSync(protectedDir, { recursive: true });

    const oop = await spawnStandInRuntimeHostChild(root, journalDir, 'roundtrip');
    rawChildren.push(oop.child);

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir: facadeDataDir,
      attachExisting: { endpoint: oop.endpoint, authToken: oop.authToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({
      host: sup,
      dataDir: path.join(root, 'adapter-data'),
      allowedRoots: [workDir],
      protectedRoots: [protectedDir],
    });
    adapters.push(adapter);

    const facade = new ProviderV3Facade({
      dataDir: facadeDataDir,
      runtimeHostAdapter: adapter,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(facade);

    // 1. Open session through ProviderV3Facade -> constructs signed C1 policy envelope automatically!
    const opened = await facade.openOrResume({
      sessionId: 'sess-c1-full',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      protectedRoots: [protectedDir],
      hostTools: ['vault_read'],
      permissions: {
        approvals: 'scoped',
        networkDestinations: ['api.anthropic.com'],
      },
      title: 'Lattice Aspect C1 Session',
    });
    expect(opened.route).toBe('runtime-host');
    expect(opened.nativeId).toBe('native-sess-c1-full');

    const traceAfterOpen = oop.readTrace();
    expect(traceAfterOpen.openCalls).toBe(1);
    expect(traceAfterOpen.lastOpenSpec).toMatchObject({
      cwd: workDir,
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      protectedRoots: [protectedDir],
      hostTools: ['vault_read'],
      networkGranted: true,
      networkCoversAnthropic: true,
      networkCoversOther: false,
    });

    // 2. Full interactive turn: streaming deltas + host-tool callback (onHostToolCall) + approval + question.
    const streamedTexts: string[] = [];
    const receipts: ProviderTurnEvent[] = [];
    const observedControls: ProviderControlRequest[] = [];
    const seenToolCalls: string[] = [];
    let ackedTurnId = '';

    const turnPromise = facade.sendTurn({
      operationId: 'op-c1-interactive-1',
      orderingScope: 'scope-c1-full',
      sessionId: 'sess-c1-full',
      fencingEpoch: 1,
      text: 'Execute interactive C1 turn',
      hostToolNames: ['vault_read'],
      onHostToolCall: async (call) => {
        seenToolCalls.push(call.toolName);
        return {
          success: true,
          text: `host_tool_ok(${call.toolName}:${JSON.stringify(call.input)})`,
        };
      },
      onAcknowledged: (ntId) => {
        ackedTurnId = ntId;
      },
      onEvent: (evt: ProviderTurnEvent) => {
        if (evt.kind === 'text') streamedTexts.push(evt.text);
        if (evt.kind === 'control_resolved') receipts.push(evt);
      },
      onControlRequest: (ctrlReq) => {
        observedControls.push(ctrlReq);
        if (ctrlReq.kind === 'approval') {
          void facade.answerControl({
            sessionId: ctrlReq.sessionId, operationId: ctrlReq.operationId, requestId: ctrlReq.requestId,
            decision: 'allow-once',
            detail: 'approved by C1 test',
          });
        } else if (ctrlReq.kind === 'question') {
          void facade.answerControl({
            sessionId: ctrlReq.sessionId, operationId: ctrlReq.operationId, requestId: ctrlReq.requestId,
            decision: 'answer',
            answers: { lane: ['stable'] },
          });
        }
      },
    });

    const turnRes = await turnPromise;
    expect(turnRes.route).toBe('runtime-host');
    expect(turnRes.result.state).toBe('finished');
    expect(turnRes.result.executionEnded).toBe(true);
    expect(turnRes.result.resourceState).toBe('resources_released');
    expect(turnRes.ledgerEntry.status).toBe('completed');
    expect(ackedTurnId).toBe('nturn-op-c1-interactive-1');
    expect(seenToolCalls).toEqual(['vault_read']);
    expect(observedControls.map((c) => c.kind)).toEqual(['approval', 'question']);
    expect(receipts).toEqual([
      { kind: 'control_resolved', requestId: 'c1-apr-1', decision: 'allow-once', receipt: 'sent:allow-once' },
      { kind: 'control_resolved', requestId: 'c1-q-1', decision: 'answer', receipt: 'resolved:answer' },
    ]);
    expect(streamedTexts.length).toBeGreaterThanOrEqual(2);
    expect(streamedTexts[0]).toBe('DELTA_1:');
    expect(turnRes.result.text).toContain('scoped:allow-once:stable:host_tool_ok(vault_read:{"note":"vision.md"}):denied=false');

    const traceAfterInteractive = oop.readTrace();
    expect(traceAfterInteractive.turnCalls).toBe(1);
    expect(traceAfterInteractive.lastApprovalDecision).toBe('allow-once');
    expect(traceAfterInteractive.lastQuestionAnswer).toBe('stable');
    expect(traceAfterInteractive.deniedToolSuccess).toBe(false);
    expect(typeof traceAfterInteractive.lastTurnMetadata?.policyEnvelopeDigest).toBe('string');
    expect(traceAfterInteractive.lastTurnMetadata?.policyApprovalMode).toBe('scoped');

    // 3. Cooperative cancellation end-to-end across IPC.
    let cancelTurnStarted!: () => void;
    const cancelReady = new Promise<void>((resolve) => { cancelTurnStarted = resolve; });
    const cancelTurnPromise = facade.sendTurn({
      operationId: 'op-c1-cancel-2',
      orderingScope: 'scope-c1-full',
      sessionId: 'sess-c1-full',
      fencingEpoch: 2,
      text: '__WAIT_FOR_CANCEL__',
      onEvent: (evt) => {
        if (evt.kind === 'text' && evt.text.includes('CANCEL_TURN_RUNNING:')) {
          cancelTurnStarted();
        }
      },
    });

    await cancelReady;
    await expect(facade.openOrResume({
      sessionId: 'sess-c1-full', provider: 'claude', cwd: workDir, visibility: 'durable', confinement: 'project-restricted',
      config: { policy: 'review', model: 'fixture', network: 'ask' },
    })).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    expect(oop.readTrace().closeCalls).toBe(0);
    const cancelRes = await facade.cancelTurn('op-c1-cancel-2', {
      cooperative: true,
      reason: 'operator requested cooperative stop',
    });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.cooperative).toBe(true);
    expect(cancelRes.executionEnded).toBe(true);
    expect(cancelRes.resourcesReleased).toBe(true);

    const cancelledOutcome = await cancelTurnPromise;
    expect(cancelledOutcome.result.state).toBe('interrupted');
    expect(cancelledOutcome.result.executionEnded).toBe(true);
    expect(cancelledOutcome.result.resourceState).toBe('resources_released');
    expect(cancelledOutcome.ledgerEntry.status).toBe('cancelled');
    expect(oop.readTrace().cancelCalls).toBe(1);

    // 4. Clean closeSession & clean host shutdown.
    const closed = await facade.closeSession('sess-c1-full', 'c1_acceptance_complete');
    expect(closed).toBe(true);
    expect(oop.readTrace().closeCalls).toBe(1);

    await sup.shutdown();
    expect(sup.connected).toBe(false);
  }, 45_000);

  it('fails closed with RUNTIME_HOST_POLICY_INCOMPLETE (noRuntimeEffects: true, zero driver/subprocess spawn) on missing, tampered, secret-bearing, bare networkGranted: true, and retired cursor', async () => {
    const root = mkTemp('lattice-c1-failclosed-');
    const workDir = path.join(root, 'workspace');
    const journalDir = path.join(root, 'journal');
    fs.mkdirSync(workDir, { recursive: true });

    // A. Real out-of-process stand-in child with `defaultDriversFailClosed: true` to prove ZERO driver open/turn calls!
    const oop = await spawnStandInRuntimeHostChild(root, journalDir, 'failclosed');
    rawChildren.push(oop.child);

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: oop.endpoint, authToken: oop.authToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: sup, allowedRoots: [workDir] });
    adapters.push(adapter);

    const facade = new ProviderV3Facade({
      dataDir: path.join(root, 'facade-fc'),
      runtimeHostAdapter: adapter,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(facade);

    const validEnvelope = buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir));

    // 1. Missing policyEnvelope via direct adapter/host IPC -> RUNTIME_HOST_POLICY_INCOMPLETE, noRuntimeEffects: true.
    await expect(
      adapter.openSession({
        sessionId: 'sess-fc-missing',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 2. Tampered envelopeDigest via ProviderV3Facade -> RUNTIME_HOST_POLICY_INCOMPLETE, noRuntimeEffects: true.
    await expect(
      facade.openOrResume({
        sessionId: 'sess-fc-tampered',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        policyEnvelope: { ...validEnvelope, envelopeDigest: '0'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 3. Secret-bearing fields (`apiKey`, `token`, `authorization`, `pageKey`) -> RUNTIME_HOST_POLICY_INCOMPLETE, noRuntimeEffects: true.
    for (const secretField of ['apiKey', 'token', 'authorization', 'pageKey'] as const) {
      await expect(
        facade.openOrResume({
          sessionId: `sess-fc-secret-${secretField}`,
          provider: 'claude',
          cwd: workDir,
          visibility: 'durable',
          confinement: 'project-restricted',
          policyEnvelope: { ...validEnvelope, [secretField]: 'synthetic-secret' } as unknown as typeof validEnvelope,
        }),
      ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

      expect(
        verifyPolicyEnvelopeComplete({ ...validEnvelope, [secretField]: 'synthetic-secret' }),
      ).toMatchObject({ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });
    }

    // 4. Bare `networkGranted: true` or `permissions.network: 'on'` without structured allowlist -> RUNTIME_HOST_POLICY_INCOMPLETE, noRuntimeEffects: true.
    await expect(
      facade.openOrResume({
        sessionId: 'sess-fc-bare-net-on',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        permissions: { network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    await expect(
      facade.openOrResume({
        sessionId: 'sess-fc-bare-net-flag',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
        networkGranted: true,
      } as unknown as Parameters<ProviderV3Facade['openOrResume']>[0]),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    expect(
      verifyPolicyEnvelopeComplete({ ...validEnvelope, networkGranted: true }),
    ).toMatchObject({ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // 5. Retired `'cursor'` -> refused fail-closed in facade, policy builder, and policy verifier.
    await expect(
      facade.openOrResume({
        sessionId: 'sess-fc-cursor',
        provider: 'cursor' as unknown as 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RETIRED_BACKEND' });

    expect(() =>
      buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir, { provider: 'cursor' as unknown as 'claude' })),
    ).toThrowError(/permanently removed/i);

    expect(
      verifyPolicyEnvelopeComplete({ ...validEnvelope, provider: 'cursor' }),
    ).toMatchObject({ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    // Confirm ZERO driver effects occurred across ALL rejected open attempts!
    const trace = oop.readTrace();
    expect(trace.openCalls).toBe(0);
    expect(trace.turnCalls).toBe(0);

    // B. Also verify real default `spawnRuntimeHostProcess()` child rejects missing envelope fail-closed.
    const defaultHost = await spawnRuntimeHostProcess({
      journalDir: path.join(root, 'default-journal'),
      dataDir: path.join(root, 'default-data'),
      backend: 'auto',
    });
    spawnedHosts.push(defaultHost);
    const directClient = new RuntimeHostClient({ endpoint: defaultHost.endpoint, authToken: defaultHost.authToken });
    rawClients.push(directClient);
    await directClient.connect();

    await expect(
      directClient.openSession({
        sessionId: 'sess-default-missing',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });

    await directClient.shutdownHost();
  }, 45_000);

  it('transitions in-flight turn to unknown in durable SendLedger on mid-turn host child crash (zero auto-resend), rejects stale fencingEpoch, quarantines release_unconfirmed scope, blocks new turns, and clears only with non-empty operator reason', async () => {
    const root = mkTemp('lattice-c1-crash-');
    const workDir = path.join(root, 'workspace');
    const journalDir = path.join(root, 'journal');
    const facadeDataDir = path.join(root, 'facade-data');
    fs.mkdirSync(workDir, { recursive: true });

    const oop1 = await spawnStandInRuntimeHostChild(root, journalDir, 'crash1');
    rawChildren.push(oop1.child);

    const sup1 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir: facadeDataDir,
      attachExisting: { endpoint: oop1.endpoint, authToken: oop1.authToken },
    });
    supervisedClients.push(sup1);
    await sup1.start();

    const adapter1 = new ManagedRuntimeHostAdapter({
      host: sup1,
      dataDir: path.join(root, 'adapter-data'),
      allowedRoots: [workDir],
    });
    adapters.push(adapter1);

    const facade = new ProviderV3Facade({
      dataDir: facadeDataDir,
      runtimeHostAdapter: adapter1,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(facade);

    await facade.openOrResume({
      sessionId: 'sess-c1-crash',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      hostTools: ['vault_read'],
    });

    // 1. Start a turn at fencingEpoch 2 and wait until it is genuinely running inside the out-of-process host child.
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((resolve) => { startedResolve = resolve; });
    const crashTurnPromise = facade.sendTurn({
      operationId: 'op-c1-crash-1',
      orderingScope: 'scope-c1-crash',
      sessionId: 'sess-c1-crash',
      fencingEpoch: 2,
      text: '__HANG_FOR_CRASH__',
      onEvent: (evt) => {
        if (evt.kind === 'text' && evt.text.includes('CRASH_TURN_STARTED:')) {
          startedResolve();
        }
      },
    });

    await startedPromise;

    // 2. SIGKILL the out-of-process host child mid-turn!
    const exitPromise = new Promise<void>((resolve) => {
      oop1.child.once('exit', () => resolve());
    });
    oop1.child.kill('SIGKILL');
    await exitPromise;

    // 3. In-flight turn settles conservatively as `unknown` with zero silent auto-resend!
    const crashedOutcome = await crashTurnPromise;
    expect(crashedOutcome.result.state).toBe('unknown');
    expect(crashedOutcome.result.executionEnded).toBe(false);
    expect(crashedOutcome.result.resourceState).toBe('release_unconfirmed');
    expect(crashedOutcome.ledgerEntry.status).toBe('unknown');
    expect(crashedOutcome.ledgerEntry.autoResend).toBe(false);
    expect(crashedOutcome.ledgerEntry.resourceState).toBe('release_unconfirmed');

    // Verify durable on-disk SendLedger persisted `unknown` + `autoResend: false` across reload!
    const reloadedLedger = new SendLedger({ dataDir: facadeDataDir });
    const persisted = reloadedLedger.get('op-c1-crash-1');
    expect(persisted?.status).toBe('unknown');
    expect(persisted?.executionEnded).toBe(false);
    expect(persisted?.autoResend).toBe(false);
    expect(persisted?.resourceState).toBe('release_unconfirmed');
    expect(oop1.readTrace().turnCalls).toBe(1);

    // 4. Stale fencingEpoch (< 2) is rejected fail-closed!
    await expect(
      facade.sendTurn({
        operationId: 'op-c1-stale-epoch',
        orderingScope: 'scope-c1-crash',
        sessionId: 'sess-c1-crash',
        fencingEpoch: 1,
        text: 'stale epoch must fail',
      }),
    ).rejects.toMatchObject({ code: 'STALE_FENCING_EPOCH' });

    // 5. `release_unconfirmed` scope is quarantined on facade, adapter, and supervised client!
    expect(facade.listQuarantinedScopes()).toEqual(['scope-c1-crash']);
    expect(adapter1.listQuarantinedScopes()).toEqual(['scope-c1-crash']);
    expect(sup1.listQuarantinedScopes()).toEqual(['scope-c1-crash']);
    expect(adapter1.getSanitizedSummary().quarantinedScopeCount).toBe(1);

    // 6. New turn on the quarantined scope is blocked fail-closed!
    await expect(
      facade.sendTurn({
        operationId: 'op-c1-blocked-quarantine',
        orderingScope: 'scope-c1-crash',
        sessionId: 'sess-c1-crash',
        fencingEpoch: 3,
        text: 'must be blocked by quarantine',
      }),
    ).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true });

    // 7. Clearing quarantine with an empty or whitespace reason is refused fail-closed!
    expect(() => facade.clearQuarantinedScope('scope-c1-crash', '')).toThrowError(/reason/i);
    expect(() => adapter1.clearQuarantinedScope('scope-c1-crash', '   ')).toThrowError(/reason/i);
    expect(facade.listQuarantinedScopes()).toEqual(['scope-c1-crash']);

    // 8. Clearing with an explicit operator reason succeeds and removes the scope from quarantine!
    expect(facade.clearQuarantinedScope('scope-c1-crash', 'Operator confirmed dead child and inspected output')).toBe(true);
    expect(facade.listQuarantinedScopes()).toEqual([]);
    expect(adapter1.listQuarantinedScopes()).toEqual([]);
    expect(sup1.listQuarantinedScopes()).toEqual([]);
    expect(facade.clearQuarantinedScope('scope-c1-crash', 'repeated clear')).toBe(false);

    // 9. Resolve unknown turn and verify replacement host accepts epoch 3 cleanly while old host journal reconciled op-c1-crash-1 to unknown!
    facade.resolveUnknownTurn('op-c1-crash-1', {
      source: 'user',
      verdict: 'Operator verified crash and cleared quarantine',
      finalStatus: 'failed',
    });

    const oop2 = await spawnStandInRuntimeHostChild(root, journalDir, 'crash2');
    rawChildren.push(oop2.child);
    const sup2 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir: facadeDataDir,
      attachExisting: { endpoint: oop2.endpoint, authToken: oop2.authToken },
    });
    supervisedClients.push(sup2);
    await sup2.start();

    const recoveredMeta = await sup2.queryOperation('op-c1-crash-1');
    expect(recoveredMeta.status).toBe('unknown');
    expect(recoveredMeta.meta?.resourceState).toBe('release_unconfirmed');
    await sup2.shutdown();
  }, 45_000);

  it('verifies survivesServiceRestart === false across host/client/adapter summaries and preferRuntimeHost defaults to false', async () => {
    const root = mkTemp('lattice-c1-defaults-');
    const workDir = path.join(root, 'workspace');
    const journalDir = path.join(root, 'journal');
    fs.mkdirSync(workDir, { recursive: true });

    const oop = await spawnStandInRuntimeHostChild(root, journalDir, 'defaults');
    rawChildren.push(oop.child);

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: oop.endpoint, authToken: oop.authToken },
    });
    supervisedClients.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: sup, allowedRoots: [workDir] });
    adapters.push(adapter);

    // Verify survivesServiceRestart === false everywhere and zero sensitive fields leak.
    const supSummary = sup.getSanitizedSummary();
    const adapterSummary = adapter.getSanitizedSummary();
    const avail = adapter.availability();
    expect(supSummary.survivesServiceRestart).toBe(false);
    expect(adapterSummary.survivesServiceRestart).toBe(false);
    expect(avail.summary.survivesServiceRestart).toBe(false);
    expect(supSummary.inProcess).toBe(false);
    expect(adapterSummary.inProcess).toBe(false);

    const summaryJson = JSON.stringify({ supSummary, adapterSummary, avail });
    expect(summaryJson).not.toContain(oop.authToken);
    expect(summaryJson).not.toContain(oop.endpoint);
    expect(summaryJson).not.toContain('\\\\.\\pipe\\');

    // Verify preferRuntimeHost defaults to false when omitted (preserves Option B in-process default).
    const defaultFacade = new ProviderV3Facade({
      dataDir: path.join(root, 'default-facade'),
      runtimeHostAdapter: adapter,
      // preferRuntimeHost omitted intentionally!
    });
    facades.push(defaultFacade);
    defaultFacade.registerDriver(makeSimpleLocalDriver('LOCAL_DEFAULT_OK'));

    const opened = await defaultFacade.openOrResume({
      sessionId: 'sess-default-local',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(opened.route).toBe('local-driver');

    const res = await defaultFacade.sendTurn({
      operationId: 'op-default-local-1',
      orderingScope: 'scope-default-local',
      sessionId: 'sess-default-local',
      fencingEpoch: 1,
      text: 'verify default route',
    });
    expect(res.route).toBe('local-driver');
    expect(res.result.text).toBe('LOCAL_DEFAULT_OK:verify default route');
    expect(oop.readTrace().openCalls).toBe(0);
    expect(oop.readTrace().turnCalls).toBe(0);
  }, 30_000);

  it('resolves runtime-host Node executable safely using the app own Node (process.execPath + ELECTRON_RUN_AS_NODE=1 inside Electron, never searching PATH)', () => {
    // 1. Plain Node (not Electron): uses execPath directly without ELECTRON_RUN_AS_NODE.
    const plainWin = resolveRuntimeHostNodeExecutable({
      isElectron: false,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
    });
    expect(plainWin).toEqual({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      envOverrides: {},
      mode: 'plain-node',
    });

    // 2. Packaged Electron on Windows: ALWAYS uses the app's own executable with ELECTRON_RUN_AS_NODE=1,
    //    even when a decoy node.exe sits on PATH or UNC entries exist (Fix 6 own-Node parity).
    const electronWin = resolveRuntimeHostNodeExecutable({
      isElectron: true,
      execPath: 'C:\\Program Files\\Lattice Aspect v2\\Lattice Aspect v2.exe',
      platform: 'win32',
      pathEnv: '.;\\\\evil\\share;"C:\\Program Files\\nodejs";C:\\Windows\\System32',
      fileExists: () => true,
    });
    expect(electronWin).toEqual({
      executablePath: 'C:\\Program Files\\Lattice Aspect v2\\Lattice Aspect v2.exe',
      envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
      mode: 'electron-run-as-node',
    });

    // 3. Packaged Electron on POSIX: same own-executable invariant.
    const electronPosix = resolveRuntimeHostNodeExecutable({
      isElectron: true,
      execPath: '/opt/lattice-aspect-v2/lattice-aspect-v2',
      platform: 'linux',
      pathEnv: '/usr/local/bin:/usr/bin',
      fileExists: () => true,
    });
    expect(electronPosix).toEqual({
      executablePath: '/opt/lattice-aspect-v2/lattice-aspect-v2',
      envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
      mode: 'electron-run-as-node',
    });
  });

  it('Checkpoint C1: survives real service restart via runtime-host.key for structured Claude & Codex stand-in turns, rebinds host tools & approvals, settles ledger with zero duplicate execution, and cleans up on Quit', async () => {
    const root = mkTemp('lattice-c1-restart-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'work');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const descPath = runtimeHostDescriptorPath(dataDir);
    const gateFile = path.join(root, 'release-claude-post-restart.flag');
    const traceFile = path.join(root, 'restart-trace.json');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\lattice-c1-restart-${process.pid}-${Date.now()}`
      : path.join(root, 'c1-restart.sock');
    const authToken = 'f'.repeat(64);
    const scriptFile = path.join(root, 'standin-c1-restart-host.mts');

    fs.writeFileSync(
      scriptFile,
      `
import fs from 'node:fs';
import { RuntimeHostServer } from ${JSON.stringify(HOST_PROCESS_URL)};
import { removeHostDescriptor } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'server', 'runtime-host', 'host-descriptor.ts')).href)};

const gateFile = ${JSON.stringify(gateFile)};
const traceFile = ${JSON.stringify(traceFile)};
const descPath = ${JSON.stringify(descPath)};
const endpoint = ${JSON.stringify(endpoint)};

const trace = {
  openCalls: 0,
  claudeTurnCalls: 0,
  codexTurnCalls: 0,
  reboundToolText: '',
  postRestartApproval: '',
  lastClaudeOpenSpec: null as Record<string, unknown> | null,
  lastClaudeTurnInput: null as Record<string, unknown> | null,
};
const writeTrace = () => fs.writeFileSync(traceFile, JSON.stringify(trace), 'utf8');
writeTrace();

const capabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: true,
  interactiveQuestions: true,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: true,
  toolPictures: false,
  nativeTitleSync: true,
  ephemeralHelperMode: true,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local'] as const,
};

function makeDriver(id: 'claude' | 'codex') {
  return {
    id,
    lifecycle: 'persistent' as const,
    capabilities,
    async respondControl() { return { accepted: true, state: 'resolved' as const }; },
    async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
    async openSession(spec: Record<string, unknown>) {
      trace.openCalls += 1;
      if (id === 'claude') {
        trace.lastClaudeOpenSpec = {
          vaultWrite: spec.vaultWrite,
          searchProtected: spec.searchProtected,
          stagedSkills: spec.stagedSkills,
          mcpReadTools: spec.mcpReadTools,
          mcpLeftOut: spec.mcpLeftOut,
          defaultEffort: spec.defaultEffort,
        };
      }
      writeTrace();
      const nativeId = (spec.nativeId as string | undefined) ?? (id + '-native-' + String(spec.sessionId));
      return {
        sessionId: String(spec.sessionId),
        provider: id,
        lifecycle: 'persistent' as const,
        visibility: spec.visibility as 'durable' | 'ephemeral-helper',
        nativeId,
        capabilities,
        async respondControl() { return { accepted: true, state: 'resolved' as const }; },
        async renameTitle(title: string) { return { synced: true, title }; },
        async dispatchTurn(
          input: Record<string, unknown>,
          sink: {
            emit: (e: { kind: 'text'; text: string }) => void;
            acknowledged?: (t: string) => void;
            identified?: (n: string) => void;
            requestControl?: (
              req: Record<string, unknown>,
              resolve: (resp: { requestId: string; decision: string }) => Promise<{ accepted: boolean; state: 'resolved' }>,
            ) => void;
            invokeHostTool?: (call: { callId: string; toolName: string; input: unknown }) => Promise<{ success: boolean; text: string }>;
          },
        ) {
          const opId = String(input.operationId);
          const text = String(input.text);
          if (id === 'claude') {
            trace.claudeTurnCalls += 1;
            trace.lastClaudeTurnInput = {
              context: input.context,
              images: input.images,
              defaultEffort: input.defaultEffort,
              vaultWrite: input.vaultWrite,
              stagedSkills: input.stagedSkills,
            };
          } else {
            trace.codexTurnCalls += 1;
          }
          writeTrace();
          sink.identified?.(nativeId);
          sink.acknowledged?.(id + '-turn-' + opId);

          if (text === '__COMPLETE_DURING_RESTART__') {
            sink.emit({ kind: 'text', text: 'CODEX_PRE_1:' });
            await new Promise((r) => setTimeout(r, 250));
            sink.emit({ kind: 'text', text: 'CODEX_DONE_OFFLINE' });
            return {
              operationId: opId,
              state: 'finished' as const,
              text: 'CODEX_PRE_1:CODEX_DONE_OFFLINE',
              executionEnded: true,
              resourceState: 'resources_released' as const,
            };
          }

          if (text === '__SURVIVE_RESTART__') {
            sink.emit({ kind: 'text', text: 'CLAUDE_PRE_1:' });
            const deadline = Date.now() + 20_000;
            while (!fs.existsSync(gateFile) && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 40));
            }
            sink.emit({ kind: 'text', text: 'CLAUDE_MID_2:' });
            const toolRes = await sink.invokeHostTool!({
              callId: 'restart-tool-1',
              toolName: 'vault_read',
              input: { note: 'post-restart.md' },
            });
            trace.reboundToolText = toolRes.text;
            writeTrace();

            let decision = '';
            await new Promise<void>((resolve) => {
              sink.requestControl!(
                {
                  requestId: 'c1-restart-apr',
                  sessionId: String(spec.sessionId),
                  operationId: opId,
                  kind: 'approval',
                  title: 'Post-restart approval',
                  detail: 'Confirm after reconnect',
                  scope: 'workspace',
                  decisions: ['allow-once', 'deny'],
                  createdAt: new Date().toISOString(),
                },
                async (resp) => {
                  decision = resp.decision;
                  trace.postRestartApproval = decision;
                  writeTrace();
                  resolve();
                  return { accepted: true, state: 'resolved' as const };
                },
              );
            });
            const tail = 'CLAUDE_POST_3:' + toolRes.text + ':' + decision;
            sink.emit({ kind: 'text', text: tail });
            return {
              operationId: opId,
              state: 'finished' as const,
              text: 'CLAUDE_PRE_1:CLAUDE_MID_2:' + tail,
              executionEnded: true,
              resourceState: 'resources_released' as const,
            };
          }

          const out = id.toUpperCase() + '_FOLLOWUP:' + text;
          sink.emit({ kind: 'text', text: out });
          return {
            operationId: opId,
            state: 'finished' as const,
            text: out,
            executionEnded: true,
            resourceState: 'resources_released' as const,
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() { /* noop */ },
      };
    },
  };
}

let orphanTimer: ReturnType<typeof setTimeout> | undefined;
const server = new RuntimeHostServer({
  endpoint,
  authToken: ${JSON.stringify(authToken)},
  journalDir: ${JSON.stringify(journalDir)},
  defaultDriversFailClosed: true,
  orphanGraceMs: 60_000,
  onControllerHello: () => {
    if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = undefined; }
  },
  onDetachForRestart: (graceMs) => {
    const ms = graceMs ?? 60_000;
    if (orphanTimer) clearTimeout(orphanTimer);
    orphanTimer = setTimeout(() => {
      removeHostDescriptor(descPath, endpoint);
      void server.close().finally(() => process.exit(0));
    }, ms);
    return ms;
  },
  onBeforeShutdown: () => {
    if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = undefined; }
    removeHostDescriptor(descPath, endpoint);
  },
});
server.registerSessionDriver(makeDriver('claude'));
server.registerSessionDriver(makeDriver('codex'));
await server.start();
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);
process.stdout.write(JSON.stringify({ ready: true }) + '\\n');
process.on('SIGTERM', () => { removeHostDescriptor(descPath, endpoint); void server.close().finally(() => process.exit(0)); });
process.on('SIGINT', () => { removeHostDescriptor(descPath, endpoint); void server.close().finally(() => process.exit(0)); });
`,
      'utf8',
    );

    const hostChild = spawn(process.execPath, ['--import', TSX_IMPORT_URL, scriptFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });
    rawChildren.push(hostChild);
    await new Promise<void>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('standin restart host timed out')), 15_000);
      timer.unref?.();
      hostChild.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('"ready":true')) { clearTimeout(timer); resolve(); }
      });
      hostChild.once('exit', (code) => { clearTimeout(timer); reject(new Error(`host exited ${code}`)); });
    });

    const hostIdentity = await inspectProcessIdentity(hostChild.pid!);
    const hostIdentityNs = filetimeTicksToUnixNs(hostIdentity.createdAt);
    writeHostDescriptor(descPath, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: resolveCurrentHostBuildId(),
      dataDir,
      endpoint,
      authToken,
      hostPid: hostChild.pid!,
      ...(hostIdentity.createdAt ? { hostCreatedAt: hostIdentity.createdAt } : {}),
      ...(hostIdentityNs ? { hostCreatedAtNs: hostIdentityNs } : {}),
      ...(hostIdentity.executable ? { hostExecutable: hostIdentity.executable } : {}),
      spawnedByPid: process.pid,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 60_000,
    });

    // --- Service instance 1 connects via persisted runtime-host.key (NO attachExisting!) ---
    const sup1 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 60_000 });
    supervisedClients.push(sup1);
    await sup1.start();
    expect(sup1.connected).toBe(true);
    expect(sup1.reattached).toBe(true);
    expect(sup1.survivesServiceRestart).toBe(true);
    expect(sup1.getSanitizedSummary().survivesServiceRestart).toBe(true);

    const adapter1Holder: { current?: ManagedRuntimeHostAdapter } = {};
    const facade1 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: () => adapter1Holder.current, preferRuntimeHost: true });
    const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, dataDir, ledger: facade1.core.ledger });
    adapter1Holder.current = adapter1;

    const vaultWriteDir = path.join(workDir, 'vault-write');
    const claudeOpen = await facade1.openOrResume({
      sessionId: 'sess-c1-claude',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      protectedRoots: [path.join(workDir, '.protected')],
      hostTools: ['vault_read'],
      vaultWrite: { path: vaultWriteDir },
      searchProtected: [{ path: path.join(workDir, '.protected'), what: 'secrets' }],
      stagedSkills: ['modern-web-guidance'],
      mcpReadTools: { docs: ['search'] },
      mcpLeftOut: ['offline-mcp'],
      defaultEffort: 'high',
      runtimeNetworkGrant: { mode: 'allowlist', destinations: ['api.anthropic.com'] },
    });
    expect(claudeOpen.route).toBe('runtime-host');
    expect(claudeOpen.nativeId).toBe('claude-native-sess-c1-claude');

    const codexOpen = await facade1.openOrResume({
      sessionId: 'sess-c1-codex',
      provider: 'codex',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      hostTools: ['vault_read'],
      runtimeNetworkGrant: { mode: 'off' },
    });
    expect(codexOpen.route).toBe('runtime-host');

    // Start in-flight Claude turn (with parity fields) and Codex turn (will finish while service is detached).
    const claudePreChunks: string[] = [];
    const claudeTurnPromise = facade1.sendTurn({
      operationId: 'op-c1-claude-restart',
      orderingScope: 'scope-c1-claude',
      sessionId: 'sess-c1-claude',
      fencingEpoch: 1,
      text: '__SURVIVE_RESTART__',
      context: { revision: 'abc123', note: 'first-turn-context' } as never,
      images: [path.join(workDir, 'diagram.png')],
      defaultEffort: 'high',
      stagedSkills: ['modern-web-guidance'],
      vaultWrite: { path: vaultWriteDir },
      onEvent: (e) => { if (e.kind === 'text') claudePreChunks.push(e.text); },
    }).catch(() => undefined);

    const codexPreChunks: string[] = [];
    const codexTurnPromise = facade1.sendTurn({
      operationId: 'op-c1-codex-restart',
      orderingScope: 'scope-c1-codex',
      sessionId: 'sess-c1-codex',
      fencingEpoch: 1,
      text: '__COMPLETE_DURING_RESTART__',
      onEvent: (e) => { if (e.kind === 'text') codexPreChunks.push(e.text); },
    }).catch(() => undefined);

    // Wait until both turns have emitted their initial pre-restart delta.
    const preDeadline = Date.now() + 10_000;
    while ((!claudePreChunks.join('').includes('CLAUDE_PRE_1:') || !codexPreChunks.join('').includes('CODEX_PRE_1:')) && Date.now() < preDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(claudePreChunks.join('')).toContain('CLAUDE_PRE_1:');
    expect(codexPreChunks.join('')).toContain('CODEX_PRE_1:');

    // Verify structured parity fields reached the in-host Claude driver cleanly.
    const midTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      openCalls: number;
      claudeTurnCalls: number;
      codexTurnCalls: number;
      lastClaudeOpenSpec: Record<string, unknown> | null;
      lastClaudeTurnInput: Record<string, unknown> | null;
    };
    expect(midTrace.lastClaudeOpenSpec).toMatchObject({
      vaultWrite: { path: vaultWriteDir },
      stagedSkills: ['modern-web-guidance'],
      mcpReadTools: { docs: ['search'] },
      defaultEffort: 'high',
    });
    expect(midTrace.lastClaudeTurnInput).toMatchObject({
      context: { revision: 'abc123', note: 'first-turn-context' },
      images: [path.join(workDir, 'diagram.png')],
      defaultEffort: 'high',
      vaultWrite: { path: vaultWriteDir },
      stagedSkills: ['modern-web-guidance'],
    });

    // --- Simulated Service Restart: detach service #1 cleanly without closing host sessions ---
    await facade1.dispose({ skipRuntimeHostSessions: true });
    await sup1.shutdown({ leaveHostRunning: true });
    adapter1.dispose();
    void claudeTurnPromise;
    void codexTurnPromise;

    expect(fs.existsSync(descPath)).toBe(true);
    expect(isHostProcessAlive(hostChild.pid!)).toBe(true);

    // Allow Codex turn to finish while zero controllers are connected.
    await new Promise((r) => setTimeout(r, 400));

    // --- Service instance 2 boots from disk and reattaches automatically via runtime-host.key ---
    const sup2 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 60_000 });
    supervisedClients.push(sup2);
    await sup2.start();
    expect(sup2.connected).toBe(true);
    expect(sup2.reattached).toBe(true);
    expect(sup2.getSanitizedSummary().survivesServiceRestart).toBe(true);

    const adapter2Holder: { current?: ManagedRuntimeHostAdapter } = {};
    const facade2 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: () => adapter2Holder.current, preferRuntimeHost: true });
    const ledger2 = facade2.core.ledger;
    const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, dataDir, ledger: ledger2 });
    adapter2Holder.current = adapter2;
    facades.push(facade2);

    const reattachedSummary = await facade2.reattachHostedOperations();
    expect(reattachedSummary.sessionsReattached).toBe(2);
    expect(reattachedSummary.operationsSettled).toBeGreaterThanOrEqual(1);
    expect(reattachedSummary.headlessOperationIds).toContain('op-c1-claude-restart');
    expect(facade2.headlessReattachedOperationIds()).toContain('op-c1-claude-restart');

    // Codex turn that finished while service was down is settled in SendLedger with zero duplicate execution.
    expect(ledger2.get('op-c1-codex-restart')?.status).toBe('completed');

    // Reattach to the still-running Claude turn with a fresh host-tool handler & approval responder.
    const claudePostEvents: ProviderTurnEvent[] = [];
    const postApprovals: ProviderControlRequest[] = [];
    const claudeReattached = await facade2.reattachHostedTurn('op-c1-claude-restart', {
      onEvent: (evt) => claudePostEvents.push(evt),
      onControl: (req) => {
        postApprovals.push(req);
        void facade2.answerControl({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
      },
      hostToolHandler: async (call) => ({
        callId: call.callId,
        success: true,
        text: `REBOUND_TOOL_OK(${call.toolName})`,
      }),
    });
    expect(claudeReattached).toBeDefined();
    expect(facade2.headlessReattachedOperationIds()).not.toContain('op-c1-claude-restart');

    // Wait briefly so subscribe rebinds ownerConn, then release the stand-in turn to emit mid/post deltas + host tool + approval.
    fs.writeFileSync(gateFile, 'go\n', 'utf8');
    const claudeFinal = await claudeReattached!.result;
    expect(claudeFinal.resultState).toBe('succeeded');
    expect(claudeFinal.stdout).toContain('CLAUDE_PRE_1:');
    expect(claudeFinal.stdout).toContain('CLAUDE_MID_2:');
    expect(claudeFinal.stdout).toContain('CLAUDE_POST_3:REBOUND_TOOL_OK(vault_read):allow-once');
    expect(ledger2.get('op-c1-claude-restart')?.status).toBe('completed');
    expect(postApprovals.map((a) => a.requestId)).toContain('c1-restart-apr');

    // Follow-up Claude turn 2 reuses the surviving session without re-opening or duplicate-executing turn 1.
    const followup = await facade2.sendTurn({
      operationId: 'op-c1-claude-turn2',
      orderingScope: 'scope-c1-claude',
      sessionId: 'sess-c1-claude',
      fencingEpoch: 2,
      text: 'still-here',
      policyEnvelope: buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir, {
        provider: 'claude',
        vaultWriteRoots: [vaultWriteDir],
      })),
    });
    expect(followup.route).toBe('runtime-host');
    expect(followup.result.text).toBe('CLAUDE_FOLLOWUP:still-here');

    // Fail-closed parity checks: vaultWrite outside vaultWriteRoots & secret key in context both refuse pre-execution.
    await expect(
      facade2.sendTurn({
        operationId: 'op-c1-bad-vault',
        orderingScope: 'scope-c1-claude',
        sessionId: 'sess-c1-claude',
        fencingEpoch: 3,
        text: 'bad vault write',
        vaultWrite: { path: path.join(root, 'outside-vault') },
        policyEnvelope: buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir, {
          provider: 'claude',
          vaultWriteRoots: [vaultWriteDir],
        })),
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE' });

    await expect(
      facade2.sendTurn({
        operationId: 'op-c1-bad-ctx',
        orderingScope: 'scope-c1-claude',
        sessionId: 'sess-c1-claude',
        fencingEpoch: 4,
        text: 'secret context',
        context: { apiKey: 'sk-forbidden-secret' } as never,
        policyEnvelope: buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir, {
          provider: 'claude',
          vaultWriteRoots: [vaultWriteDir],
        })),
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE' });

    const finalTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      openCalls: number;
      claudeTurnCalls: number;
      codexTurnCalls: number;
      reboundToolText: string;
      postRestartApproval: string;
    };
    expect(finalTrace.openCalls).toBe(2); // 1 claude + 1 codex, zero re-open!
    expect(finalTrace.claudeTurnCalls).toBe(2); // 1 survived turn + 1 followup, zero duplicate execution!
    expect(finalTrace.codexTurnCalls).toBe(1); // zero duplicate execution!
    expect(finalTrace.reboundToolText).toBe('REBOUND_TOOL_OK(vault_read)');
    expect(finalTrace.postRestartApproval).toBe('allow-once');

    // Explicit full Quit shuts down the reattached host PID and deletes runtime-host.key (zero orphans!).
    await facade2.dispose();
    await sup2.shutdown();
    expect(await waitForPidExit(hostChild.pid!, 6_000)).toBe(true);
    expect(fs.existsSync(descPath)).toBe(false);
  }, 45_000);

  it('Checkpoint C1: detached runtime-host self-terminates on bounded orphanGraceMs expiry, recovers cleanly from stale runtime-host.key, and keeps .key descriptors excluded from FsWatch/snapshots', async () => {
    const root = mkTemp('lattice-c1-orphan-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const descPath = runtimeHostDescriptorPath(dataDir);
    const termDescPath = terminalHostDescriptorPath(dataDir);

    // .key filenames match FS_WATCH_SECRET_BASENAME_RE and release.mjs CREDENTIAL exclusion automatically.
    expect(FS_WATCH_SECRET_BASENAME_RE.test(path.basename(descPath))).toBe(true);
    expect(FS_WATCH_SECRET_BASENAME_RE.test(path.basename(termDescPath))).toBe(true);

    // 1. Seed corrupt/stale runtime-host.key -> SupervisedRuntimeHostClient discards it and spawns fresh cleanly.
    fs.mkdirSync(path.dirname(descPath), { recursive: true });
    fs.writeFileSync(descPath, '{not-valid-json', 'utf8');

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 600,
    });
    supervisedClients.push(sup);
    await sup.start();
    expect(sup.connected).toBe(true);
    expect(sup.reattached).toBe(false);
    expect(sup.survivesServiceRestart).toBe(true);
    expect(fs.existsSync(descPath)).toBe(true);

    const parsedDesc = JSON.parse(fs.readFileSync(descPath, 'utf8')) as { hostPid: number; endpoint: string; authToken: string };
    expect(parsedDesc.hostPid).toBeGreaterThan(0);

    // Sanitized summary must NEVER leak authToken, endpoint, descriptor path, or hostPid.
    const summaryRaw = JSON.stringify(sup.getSanitizedSummary());
    expect(summaryRaw).not.toContain(parsedDesc.authToken);
    expect(summaryRaw).not.toContain(parsedDesc.endpoint);
    expect(summaryRaw).not.toContain(descPath);
    expect(summaryRaw).not.toContain(String(parsedDesc.hostPid));

    // 2. Detach without any replacement service -> orphan grace timer (600 ms) terminates host & removes runtime-host.key.
    await sup.shutdown({ leaveHostRunning: true });
    expect(await waitForPidExit(parsedDesc.hostPid, 8_000)).toBe(true);
    expect(fs.existsSync(descPath)).toBe(false);
  }, 30_000);

  it('Checkpoint C1 Orion follow-ups: refuses unsupported MCP/context/toolBridge on forced runtime-host (falls back cleanly on auto), never auto-injects vaultWriteRoots[0], treats inaccessible identity as stale:false, drains in-flight host tool on detach, and force-kills stalling reattached host on Quit', async () => {
    const root = mkTemp('lattice-c1-followups-');
    const workDir = path.join(root, 'workspace');
    const vaultWriteDir = path.join(root, 'vault-write');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(vaultWriteDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    // 1. Inaccessible identity observation returns stale: false and preserves .key on disk.
    const descPathInaccessible = path.join(root, 'inacc-data', 'native-hosts', 'runtime-host.key');
    const selfId = await inspectProcessIdentity(process.pid);
    writeHostDescriptor(descPathInaccessible, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: resolveCurrentHostBuildId(),
      dataDir: path.join(root, 'inacc-data'),
      endpoint: `\\\\.\\pipe\\lattice-inacc-${process.pid}-${Date.now()}`,
      authToken: 'e'.repeat(64),
      hostPid: process.pid,
      ...(selfId.createdAt ? { hostCreatedAt: selfId.createdAt } : {}),
      ...(selfId.executable ? { hostExecutable: selfId.executable } : {}),
      spawnedByPid: process.pid,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 30_000,
    });
    const inaccRes = await readAndVerifyHostDescriptor(descPathInaccessible, {
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      expectedBuildId: resolveCurrentHostBuildId(),
      dataDir: path.join(root, 'inacc-data'),
      expectedExecutable: process.execPath,
      processInspector: async () => ({ state: 'inaccessible', detail: 'simulated-access-denied' }),
    });
    if (process.platform === 'win32') {
      expect(inaccRes).toMatchObject({ ok: false, stale: false, reason: 'win32-identity-inaccessible' });
    }
    expect(fs.existsSync(descPathInaccessible)).toBe(true);

    // 2. Stand-in runtime-host that records openSpec/turnInput vaultWrite AND runs a host tool during detach AND optionally ignores shutdownHost.
    const traceFile = path.join(root, 'followup-trace.json');
    const hostScript = path.join(root, 'followup-host.mts');
    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\lattice-c1-fu-${process.pid}-${Date.now()}`
      : path.join(root, 'fu.sock');
    const authToken = 'f'.repeat(64);
    const descPath = runtimeHostDescriptorPath(dataDir);
    const ignoreShutdownFlag = path.join(root, 'ignore-shutdown.flag');

    fs.writeFileSync(
      hostScript,
      `
import fs from 'node:fs';
import { RuntimeHostServer } from ${JSON.stringify(HOST_PROCESS_URL)};

const traceFile = ${JSON.stringify(traceFile)};
const ignoreShutdownFlag = ${JSON.stringify(ignoreShutdownFlag)};
const trace: Record<string, unknown> = { openVaultWrite: 'UNSET', turnVaultWrite: 'UNSET', drainedToolResult: null, detachedToolResult: null };
const save = () => fs.writeFileSync(traceFile, JSON.stringify(trace), 'utf8');
save();

const caps = {
  streaming: true, cooperativeStop: true, interactiveApprovals: true, interactiveQuestions: true,
  hostTools: true, mcpGating: true, mcpReadOnly: true, attachments: true, directImages: false,
  toolPictures: false, nativeTitleSync: true, ephemeralHelperMode: true, backgroundTasks: false,
  subagents: false, fork: false, rewind: false, compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local'] as const,
};

const server = new RuntimeHostServer({
  endpoint: ${JSON.stringify(endpoint)},
  authToken: ${JSON.stringify(authToken)},
  journalDir: ${JSON.stringify(journalDir)},
  defaultDriversFailClosed: true,
  orphanGraceMs: 45_000,
  onBeforeShutdown: () => {
    if (fs.existsSync(ignoreShutdownFlag)) {
      throw new Error('simulated stalling shutdown');
    }
  },
});

server.registerSessionDriver({
  id: 'claude',
  lifecycle: 'persistent',
  capabilities: caps,
  async respondControl() { return { accepted: true, state: 'resolved' }; },
  async renameTitle(_sid, title) { return { synced: true, title }; },
  async openSession(spec) {
    trace.openVaultWrite = spec.vaultWrite ?? null;
    save();
    return {
      sessionId: spec.sessionId,
      provider: 'claude',
      lifecycle: 'persistent',
      visibility: spec.visibility,
      nativeId: 'claude-fu-' + spec.sessionId,
      capabilities: caps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(title) { return { synced: true, title }; },
      async dispatchTurn(input, sink) {
        trace.turnVaultWrite = input.vaultWrite ?? null;
        save();
        if (input.text === 'drain-tool') {
          sink.emit({ kind: 'text', text: 'DRAIN_TOOL_STARTING:' });
          const res = await sink.invokeHostTool!({ callId: 'fu-drain-1', toolName: 'vault_read', input: {} });
          trace.drainedToolResult = res;
          save();
          return { operationId: input.operationId, state: 'finished', text: 'DRAINED:' + res.text, executionEnded: true, resourceState: 'resources_released' };
        }
        if (input.text === 'hang-tool') {
          sink.emit({ kind: 'text', text: 'HANG_TOOL_STARTING:' });
          const res = await sink.invokeHostTool!({ callId: 'fu-hang-1', toolName: 'vault_read', input: {} });
          trace.detachedToolResult = res;
          save();
          return { operationId: input.operationId, state: 'finished', text: 'DETACHED:' + res.text, executionEnded: true, resourceState: 'resources_released' };
        }
        return { operationId: input.operationId, state: 'finished', text: 'NO_VAULT_OK', executionEnded: true, resourceState: 'resources_released' };
      },
      async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
      async close() { /* noop */ },
    };
  },
});

await server.start();
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\\n');
setInterval(() => undefined, 60_000);
`,
      'utf8',
    );

    const hostChild = spawn(process.execPath, ['--import', TSX_IMPORT_URL, hostScript], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rawChildren.push(hostChild);
    await new Promise<void>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('followup host ready timeout')), 15_000);
      timer.unref?.();
      hostChild.stdout?.on('data', (c: Buffer) => {
        out += c.toString('utf8');
        if (out.includes('"ready":true')) { clearTimeout(timer); resolve(); }
      });
      hostChild.once('exit', (code) => { clearTimeout(timer); reject(new Error(`followup host exited ${String(code)}`)); });
    });

    const hostId = await inspectProcessIdentity(hostChild.pid!);
    const hostIdNs = filetimeTicksToUnixNs(hostId.createdAt);
    writeHostDescriptor(descPath, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: resolveCurrentHostBuildId(),
      dataDir,
      endpoint,
      authToken,
      hostPid: hostChild.pid!,
      ...(hostId.createdAt ? { hostCreatedAt: hostId.createdAt } : {}),
      ...(hostIdNs ? { hostCreatedAtNs: hostIdNs } : {}),
      ...(hostId.executable ? { hostExecutable: hostId.executable } : {}),
      spawnedByPid: process.pid,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 45_000,
    });

    const sup1 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
    supervisedClients.push(sup1);
    await sup1.start();
    expect(sup1.connected).toBe(true);
    expect(sup1.reattached).toBe(true);

    const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, dataDir, allowedRoots: [workDir] });
    adapters.push(adapter1);

    // 2a. MCP / contextServer / toolBridge / userSkills now route over runtime-host IPC with full parity
    //     and ZERO secret persistence in SessionRpcSnapshot or the NDJSON journal.
    const strictFacade = new ProviderV3Facade({
      dataDir: path.join(root, 'strict-facade'),
      runtimeHostAdapter: adapter1,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(strictFacade);
    strictFacade.registerDriver(makeSimpleLocalDriver('LOCAL_MCP_OK'));

    const mcpSecret = 'super-secret-mcp-token-xyz987';
    const ctxSecret = 'super-secret-ctx-token-abc654';
    const bridgeSecret = 'super-secret-bridge-token-qwe321';
    const parityOpened = await strictFacade.openOrResume({
      sessionId: 'sess-mcp-parity',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      mcpServers: { docs: { command: 'node', args: ['mcp.js'], env: { MCP_AUTH_TOKEN: mcpSecret } } },
      contextServer: { command: 'node', args: ['ctx.js'], env: { CTX_TOKEN: ctxSecret } },
      toolBridge: { name: 'lattice-tools', command: 'node', args: ['bridge.js'], env: { BRIDGE_TOKEN: bridgeSecret } },
      userSkills: () => [],
      stagedSkills: [],
      keptRoom: () => ({ conversation: 2, all: 5 }),
    });
    expect(parityOpened.route).toBe('runtime-host');
    const hostedList = await adapter1.listHostedSessions();
    const listJson = JSON.stringify(hostedList);
    expect(listJson).not.toContain(mcpSecret);
    expect(listJson).not.toContain(ctxSecret);
    expect(listJson).not.toContain(bridgeSecret);
    await strictFacade.closeSession('sess-mcp-parity', 'cleanup');

    // 2b. Unrequested vaultWriteRoots[0] is NOT auto-injected when req.vaultWrite is omitted.
    const envWithVaultRoots = buildRuntimeHostPolicyEnvelope(makeBasePolicyInput(workDir, {
      provider: 'claude',
      vaultWriteRoots: [vaultWriteDir],
    }));
    await strictFacade.openOrResume({
      sessionId: 'sess-no-auto-vault',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      hostTools: ['vault_read'],
      policyEnvelope: envWithVaultRoots,
    });
    const noVaultTurn = await strictFacade.sendTurn({
      operationId: 'op-no-auto-vault',
      orderingScope: 'scope-no-auto-vault',
      sessionId: 'sess-no-auto-vault',
      fencingEpoch: 1,
      text: 'plain-turn',
      policyEnvelope: envWithVaultRoots,
    });
    expect(noVaultTurn.result.text).toBe('NO_VAULT_OK');
    const afterPlainTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      openVaultWrite: unknown;
      turnVaultWrite: unknown;
    };
    expect(afterPlainTrace.openVaultWrite).toBeNull();
    expect(afterPlainTrace.turnVaultWrite).toBeNull();

    // 2c. In-flight host tool completing during shutdown({ leaveHostRunning: true }) drains and delivers its real result (not "disconnected").
    let toolStarted = false;
    let toolStartedResolve!: () => void;
    let toolStartedReject!: (err: unknown) => void;
    const toolStartedPromise = new Promise<void>((res, rej) => {
      toolStartedResolve = res;
      toolStartedReject = rej;
    });
    const drainTurnPromise = strictFacade.sendTurn({
      operationId: 'op-drain-tool',
      orderingScope: 'scope-drain',
      sessionId: 'sess-no-auto-vault',
      fencingEpoch: 2,
      text: 'drain-tool',
      policyEnvelope: envWithVaultRoots,
      hostToolHandler: async (call) => {
        toolStarted = true;
        toolStartedResolve();
        await new Promise((r) => setTimeout(r, 250));
        return { callId: call.callId, success: true, text: 'DRAINED_TOOL_SUCCESS' };
      },
    }).catch((err) => {
      if (!toolStarted) toolStartedReject(err);
    });

    await toolStartedPromise;
    // Trigger planned detach while hostToolHandler is mid-execution (~250ms remaining).
    await strictFacade.dispose({ skipRuntimeHostSessions: true });
    await sup1.shutdown({ leaveHostRunning: true });
    adapter1.dispose();
    void drainTurnPromise;

    // Wait briefly for host turn to record drained tool result.
    const drainDeadline = Date.now() + 5_000;
    let drainedTrace: { drainedToolResult: { success: boolean; text: string } | null } = { drainedToolResult: null };
    while (Date.now() < drainDeadline) {
      drainedTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as typeof drainedTrace;
      if (drainedTrace.drainedToolResult) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(drainedTrace.drainedToolResult).toMatchObject({ success: true, text: 'DRAINED_TOOL_SUCCESS' });

    // 2d. Reattach, run a stalling host tool that outlasts drain, confirm restart-detach message (not generic crash disconnect),
    // then mark host to ignore shutdownHost and confirm full Quit force-kills via verified identity & removes .key!
    const sup2 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
    supervisedClients.push(sup2);
    await sup2.start();
    expect(sup2.reattached).toBe(true);

    const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, dataDir, allowedRoots: [workDir] });
    adapters.push(adapter2);
    const facade2 = new ProviderV3Facade({
      dataDir: path.join(root, 'hang-facade'),
      runtimeHostAdapter: adapter2,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: false,
    });
    facades.push(facade2);
    await facade2.openOrResume({
      sessionId: 'sess-hang-tool',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      allowedRoots: [workDir],
      hostTools: ['vault_read'],
      policyEnvelope: envWithVaultRoots,
    });

    let hangToolStarted = false;
    let hangToolStartedResolve!: () => void;
    let hangToolStartedReject!: (err: unknown) => void;
    const hangToolStartedPromise = new Promise<void>((res, rej) => {
      hangToolStartedResolve = res;
      hangToolStartedReject = rej;
    });
    const hangTurnPromise = facade2.sendTurn({
      operationId: 'op-hang-tool',
      orderingScope: 'scope-hang',
      sessionId: 'sess-hang-tool',
      fencingEpoch: 3,
      text: 'hang-tool',
      policyEnvelope: envWithVaultRoots,
      hostToolHandler: async (call) => {
        hangToolStarted = true;
        hangToolStartedResolve();
        // Outlasts the 5s drain timeout intentionally so the tool remains unfinished across detach and settles on finalizeReattachedTools.
        await new Promise<void>((r) => { const t = setTimeout(r, 8_000); t.unref?.(); });
        return { callId: call.callId, success: true, text: 'TOO_LATE' };
      },
    }).catch((err) => {
      if (!hangToolStarted) hangToolStartedReject(err);
    });

    await hangToolStartedPromise;
    await facade2.dispose({ skipRuntimeHostSessions: true });
    await sup2.shutdown({ leaveHostRunning: true });
    adapter2.dispose();
    void hangTurnPromise;

    // Pending tool is held across restart grace until reattach finalizes truly unfinished calls.
    const sup3 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
    supervisedClients.push(sup3);
    await sup3.start();
    expect(sup3.reattached).toBe(true);
    const adapter3 = new ManagedRuntimeHostAdapter({ host: sup3, dataDir, allowedRoots: [workDir] });
    adapters.push(adapter3);
    await adapter3.reattachSessionTurn('op-hang-tool');

    const detachDeadline = Date.now() + 5_000;
    let detachTrace: { detachedToolResult: { success: boolean; text: string } | null } = { detachedToolResult: null };
    while (Date.now() < detachDeadline) {
      detachTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as typeof detachTrace;
      if (detachTrace.detachedToolResult) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(detachTrace.detachedToolResult?.success).toBe(false);
    expect(detachTrace.detachedToolResult?.text).toMatch(/detached for service restart/i);

    // Arm stalling shutdown, then call full Quit (sup3.shutdown()).
    fs.writeFileSync(ignoreShutdownFlag, 'stall\n', 'utf8');
    await sup3.shutdown();
    expect(await waitForPidExit(hostChild.pid!, 6_000)).toBe(true);
    expect(fs.existsSync(descPath)).toBe(false);
  }, 45_000);

  it('static check: confirms ZERO electron imports across all of server/runtime-host/', () => {
    const runtimeHostDir = path.join(REPO_ROOT, 'server', 'runtime-host');
    const files = fs
      .readdirSync(runtimeHostDir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => path.join(runtimeHostDir, name));

    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      expect(content).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(content).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
      expect(content).not.toMatch(/\bimport\(\s*['"]electron['"]\s*\)/);
    }
  });
});

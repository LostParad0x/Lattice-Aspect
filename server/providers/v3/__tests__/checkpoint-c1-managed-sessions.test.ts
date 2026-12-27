import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, createRemoteApp } from '../../../app.js';
import { pageCookieOf } from '../../../__tests__/helpers.js';
import { loadConfig } from '../../../config.js';
import { TURN_TOOLS_TOKEN_ENV } from '../../../agents/managed/tools-bridge.js';
import { deviceCookie } from '../../../remote/devices.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../../../shared/trust.js';
import type { ManagedSession } from '../../../../shared/unified.js';
import {
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  isHostProcessAlive,
  resolveCurrentHostBuildId,
  runtimeHostDescriptorPath,
  terminalHostDescriptorPath,
  waitForPidExit,
  writeHostDescriptor,
} from '../../../runtime-host/host-descriptor.js';
import { RUNTIME_HOST_PROTOCOL_VERSION } from '../../../runtime-host/protocol.js';
import { createLocalIpcEndpoint } from '../../../runtime-host/transport.js';
import { RuntimeHostClient } from '../../../runtime-host/client.js';
import { RuntimeEventJournal } from '../../../runtime-host/journal.js';
import { TURN_TOOLS_HEADER } from '../../../agents/managed/turn-tools.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import {
  writeToolReceipt,
  listToolReceipts,
  turnBridgeTokensFilePath,
} from '../../../runtime-host/tool-receipts.js';
import { othersWithAccess } from '../../../lib/folder-access.js';
import { SupervisedTerminalHostClient } from '../../../terminal/terminal-host-client.js';
import { TerminalManager, type TerminalServerMessage } from '../../../terminal/manager.js';
import type { FileService } from '../../../lib/files.js';
import { startUpdates } from '../../../../desktop/updates.js';
import { idleProblems } from '../../../../scripts/release-restart.mjs';
import { buildRuntimeHostPolicyEnvelope } from '../host-policy-transport.js';
import { ProviderV3Facade, SendLedger, type ProviderCapabilities, type ProviderDriver } from '../index.js';

const STANDIN_CAPS: ProviderCapabilities = {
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
  confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'],
};

/**
 * Registers a non-CLI stand-in descriptor on the local facade so `ManagedSessions` activation checks pass
 * without requiring a real installed Claude/Codex binary; `openSession` throws if ever called in-process
 * to prove 100% of turns genuinely routed to the out-of-process `lattice-runtime-host` child!
 */
function registerMustRouteToHostDrivers(facade: ProviderV3Facade): void {
  const mkRefusingLocal = (id: 'claude' | 'local', localBackend?: 'strata'): ProviderDriver => ({
    id,
    ...(localBackend ? { localBackend } : {}),
    lifecycle: 'persistent',
    capabilities: STANDIN_CAPS,
    async respondControl() { return { accepted: true, state: 'resolved' as const }; },
    async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
    async openSession() {
      throw new Error(`Unexpected in-process local-driver openSession for ${id}${localBackend ? `:${localBackend}` : ''}; expected runtime-host route.`);
    },
  });
  facade.registerDriver(mkRefusingLocal('claude'), { replace: true });
  facade.registerDriver(mkRefusingLocal('local', 'strata'), { replace: true });
}

const windows = process.platform === 'win32';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function filetimeTicksToUnixNs(createdAt: string | undefined): string | undefined {
  if (!createdAt || !/^\d+$/.test(createdAt.trim())) return undefined;
  const ticks = BigInt(createdAt.trim());
  const epochOffset = 116444736000000000n;
  if (ticks < epochOffset) return undefined;
  return ((ticks - epochOffset) * 100n).toString();
}

async function spawnStandinRuntimeHost(opts: {
  readonly hostScript: string;
  readonly dataDir: string;
  readonly orphanGraceMs?: number;
  readonly cleanups: Array<() => Promise<void> | void>;
}): Promise<{ readonly child: ChildProcess; readonly pid: number; readonly endpoint: string; readonly authToken: string }> {
  const journalDir = path.join(opts.dataDir, 'native-hosts', 'runtime-journal');
  fs.mkdirSync(journalDir, { recursive: true });
  const endpoint = createLocalIpcEndpoint('lattice-c1-ms-host');
  const authToken = 'a'.repeat(64);
  const descPath = runtimeHostDescriptorPath(opts.dataDir);
  const orphanGraceMs = opts.orphanGraceMs ?? 45_000;
  const child = spawn(process.execPath, ['--import', TSX_IMPORT_URL, opts.hostScript], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      LATTICE_RUNTIME_HOST_ENDPOINT: endpoint,
      LATTICE_RUNTIME_HOST_AUTH: authToken,
      LATTICE_RUNTIME_HOST_JOURNAL_DIR: journalDir,
      LATTICE_RUNTIME_HOST_DESCRIPTOR_FILE: descPath,
      LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS: String(orphanGraceMs),
    },
  });
  opts.cleanups.push(() => {
    if (child.pid && isHostProcessAlive(child.pid)) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Stand-in runtime-host did not become ready.\nOUT:${out}\nERR:${err}`)), 15_000);
    timer.unref?.();
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
      if (out.includes('"ready":true')) { clearTimeout(timer); resolve(); }
    });
    child.stderr?.on('data', (c: Buffer) => { err += c.toString('utf8'); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Stand-in runtime-host exited (${String(code)}).\nOUT:${out}\nERR:${err}`)); });
  });
  const id = await inspectProcessIdentity(child.pid!);
  const hostCreatedAtNs = filetimeTicksToUnixNs(id.createdAt);
  writeHostDescriptor(descPath, {
    version: HOST_DESCRIPTOR_VERSION,
    kind: 'runtime-host',
    protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
    buildId: resolveCurrentHostBuildId(),
    dataDir: opts.dataDir,
    endpoint,
    authToken,
    hostPid: child.pid!,
    ...(id.createdAt ? { hostCreatedAt: id.createdAt } : {}),
    ...(hostCreatedAtNs ? { hostCreatedAtNs } : {}),
    ...(id.executable ? { hostExecutable: id.executable } : {}),
    spawnedByPid: process.pid,
    startedAt: new Date().toISOString(),
    orphanGraceMs,
  });
  return { child, pid: child.pid!, endpoint, authToken };
}

function urlOf(...relParts: string[]): string {
  return pathToFileURL(path.join(REPO_ROOT, ...relParts)).href;
}

function makeScopedFiles(projectDir: string): FileService {
  return {
    resolve(root: string, rel: string) {
      return {
        root: { id: root, kind: 'project', label: 'C1ManagedTest', path: projectDir },
        abs: rel ? path.join(projectDir, rel) : projectDir,
        rel: rel || '',
      };
    },
  } as unknown as FileService;
}

/**
 * Generates an out-of-process `RuntimeHostServer` child script hosting stand-in `claude` and `local:strata`
 * drivers that exercise full managed-turn field parity, async vault writer proxy, background-shell handoff,
 * `keptRoom`, `mcpRefused`, `userSkills`, restart gates, cancellation, approvals, and host-tool receipts.
 */
function writeStandinRuntimeHostScript(
  scriptPath: string,
  opts: {
    readonly traceFile: string;
    readonly gateDir: string;
    readonly secretSentinel: string;
    readonly cooperativeStop?: boolean;
  },
): void {
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeHostServer } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-process.ts'))};
import { removeHostDescriptor } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-descriptor.ts'))};

const endpoint = process.env.LATTICE_RUNTIME_HOST_ENDPOINT;
const authToken = process.env.LATTICE_RUNTIME_HOST_AUTH;
const journalDir = process.env.LATTICE_RUNTIME_HOST_JOURNAL_DIR;
const descPath = process.env.LATTICE_RUNTIME_HOST_DESCRIPTOR_FILE || '';
const orphanGraceMs = Number(process.env.LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS || '45000');
const traceFile = ${JSON.stringify(opts.traceFile)};
const gateDir = ${JSON.stringify(opts.gateDir)};
const secretSentinel = ${JSON.stringify(opts.secretSentinel)};

const trace = {
  claudeOpenSpecs: [] as unknown[],
  strataOpenSpecs: [] as unknown[],
  turnInputs: [] as unknown[],
  keptRoomResult: null as unknown,
  handoffEndOwnedSeen: false,
  vaultWriteCheckOk: false,
  vaultWriteWriteOk: false,
  mcpRefusedCalled: false,
  userSkillsResult: null as unknown,
  toolResults: {} as Record<string, unknown>,
  cancelCount: 0,
};
const writeTrace = () => fs.writeFileSync(traceFile, JSON.stringify(trace), 'utf8');
writeTrace();

const capabilities = {
  streaming: true,
  cooperativeStop: ${opts.cooperativeStop ?? true},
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
  confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'] as const,
};

let orphanTimer: ReturnType<typeof setTimeout> | undefined;
const server = new RuntimeHostServer({
  endpoint: endpoint!,
  authToken: authToken!,
  journalDir: journalDir!,
  defaultDriversFailClosed: true,
  orphanGraceMs,
  onControllerHello: () => {
    if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = undefined; }
  },
  onDetachForRestart: (graceMs) => {
    const ms = graceMs ?? orphanGraceMs;
    if (orphanTimer) clearTimeout(orphanTimer);
    orphanTimer = setTimeout(() => {
      if (descPath) removeHostDescriptor(descPath, endpoint!);
      void server.close().finally(() => process.exit(0));
    }, ms);
    return ms;
  },
  onBeforeShutdown: () => {
    if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = undefined; }
    if (descPath) removeHostDescriptor(descPath, endpoint!);
  },
});

const cancelledOps = new Set<string>();

function makeStandinDriver(id: 'claude' | 'local', localBackend?: 'strata') {
  return {
    id,
    ...(localBackend ? { localBackend } : {}),
    lifecycle: 'persistent' as const,
    capabilities,
    async respondControl() { return { accepted: true, state: 'resolved' as const }; },
    async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
    async openSession(spec: Record<string, unknown>) {
      const summary = {
        sessionId: spec.sessionId,
        cwd: spec.cwd,
        confinement: spec.confinement,
        attachmentRoots: spec.attachmentRoots ?? [],
        hasKeptRoom: typeof spec.keptRoom === 'function',
        hasBackgroundShellHandoff: typeof spec.onBackgroundShellHandoff === 'function',
        hasToolBridge: Boolean(spec.toolBridge),
        hasContextServer: Boolean(spec.contextServer),
        hasVaultRead: Boolean(spec.vaultRead),
        hasVaultWrite: Boolean(spec.vaultWrite),
        hasVaultWriter: Boolean((spec.vaultWrite as { writer?: unknown } | undefined)?.writer),
        mcpServerNames: spec.mcpServers ? Object.keys(spec.mcpServers as Record<string, unknown>) : [],
        mcpMissingKeys: spec.mcpMissing ? Object.keys(spec.mcpMissing as Record<string, unknown>) : [],
        hasMcpRefused: typeof spec.mcpRefused === 'function',
        hasUserSkills: typeof spec.userSkills === 'function',
        stagedSkills: spec.stagedSkills,
      };
      if (id === 'claude') trace.claudeOpenSpecs.push(summary);
      else trace.strataOpenSpecs.push(summary);
      writeTrace();

      const nativeId = (spec.nativeId as string | undefined) ?? (id + '-c1-' + String(spec.sessionId).slice(0, 8));
      return {
        sessionId: String(spec.sessionId),
        provider: id,
        ...(localBackend ? { localBackend } : {}),
        lifecycle: 'persistent' as const,
        visibility: spec.visibility as 'durable' | 'ephemeral-helper',
        nativeId,
        capabilities,
        async respondControl() { return { accepted: true, state: 'resolved' as const }; },
        async renameTitle(title: string) { return { synced: true, title }; },
        async cancelTurn(operationId: string, opts?: { cooperative?: boolean }) {
          if (!capabilities.cooperativeStop && opts?.cooperative !== false) throw new Error('Incorrect Stop mode');
          cancelledOps.add(operationId);
          trace.cancelCount += 1;
          writeTrace();
          return { cancelled: true, cooperative: !!opts?.cooperative, executionEnded: true, resourcesReleased: true };
        },
        async dispatchTurn(
          input: Record<string, unknown>,
          sink: {
            emit: (e: Record<string, unknown>) => void;
            acknowledged?: (t: string) => void;
            identified?: (n: string) => void;
            invokeHostTool?: (call: { callId: string; toolName: string; input: unknown }) => Promise<{ success: boolean; text: string }>;
            requestControl?: (
              req: Record<string, unknown>,
              onAnswer: (resp: { decision: string }) => Promise<{ accepted: boolean; state: 'resolved' | 'expired' }>,
            ) => void;
          },
        ) {
          const opId = String(input.operationId);
          const text = String(input.text);
          trace.turnInputs.push({
            operationId: opId,
            attached: text.includes('Lattice Aspect attachments'),
            provider: id,
            stagedSkills: input.stagedSkills,
            hasUserSkills: typeof input.userSkills === 'function',
            hasVaultWriter: Boolean((input.vaultWrite as { writer?: unknown } | undefined)?.writer),
          });
          writeTrace();

          sink.identified?.(nativeId);
          sink.acknowledged?.(id + '-turn-' + opId);

          if (text.includes('__PARITY_CLAUDE__')) {
            if (typeof spec.keptRoom === 'function') {
              trace.keptRoomResult = await (spec.keptRoom as () => Promise<unknown> | unknown)();
            }
            if (typeof input.userSkills === 'function') {
              trace.userSkillsResult = await (input.userSkills as (n: string[]) => Promise<string[]> | string[])(['skill-a', 'skill-b']);
            }
            if (typeof spec.onBackgroundShellHandoff === 'function') {
              await (spec.onBackgroundShellHandoff as (h: Record<string, unknown>) => Promise<void>)({
                sessionId: String(spec.sessionId),
                operationId: opId,
                generation: 'gen-' + opId,
                cwd: String(spec.cwd),
                commands: ['npm run dev'],
                tree: { job: 'attached', live: 1 },
                endOwned: async () => {
                  trace.handoffEndOwnedSeen = true;
                  writeTrace();
                },
              });
            }
            if (typeof spec.mcpRefused === 'function') {
              await (spec.mcpRefused as (r: Record<string, unknown>) => Promise<void> | void)({
                server: 'fixture-mcp',
                tool: 'dangerous_write',
                level: 'read',
                reason: 'read-only MCP scope',
              });
              trace.mcpRefusedCalled = true;
            }
            writeTrace();
            // On the session carrying secrets in toolBridge/mcpServers/contextServer, emit text containing
            // the secret sentinel to verify memory-only scrubbing on journal/output!
            const hasSecretsInSpec = Boolean(spec.toolBridge || spec.mcpServers || spec.contextServer);
            sink.emit({ kind: 'text', text: hasSecretsInSpec ? ('PARITY_CLAUDE_OK secret=' + secretSentinel) : 'PARITY_CLAUDE_OK' });
            return { operationId: opId, state: 'finished' as const, text: 'PARITY_CLAUDE_OK', executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__PARITY_STRATA__')) {
            const vw = (input.vaultWrite ?? spec.vaultWrite) as { path?: string; writer?: { check: (r: string) => Promise<unknown>; write: (r: string, c: string, b: string | null) => Promise<unknown> } } | undefined;
            if (vw?.writer && vw.path) {
              const targetRel = '03 - Projects/c1-note.md';
              const chk = await vw.writer.check(targetRel);
              trace.vaultWriteCheckOk = Boolean(chk && (chk as { ok?: boolean }).ok);
              const wr = await vw.writer.write(targetRel, '# Written via async proxy\\n', null);
              trace.vaultWriteWriteOk = Boolean(wr && (wr as { ok?: boolean }).ok);
            }
            if (typeof spec.mcpRefused === 'function') {
              await (spec.mcpRefused as (r: Record<string, unknown>) => Promise<void> | void)({
                server: 'fixture-mcp',
                tool: 'dangerous_write',
                level: 'read',
                reason: 'read-only MCP scope',
              });
              trace.mcpRefusedCalled = true;
            }
            writeTrace();
            sink.emit({ kind: 'text', text: 'PARITY_STRATA_OK' });
            return { operationId: opId, state: 'finished' as const, text: 'PARITY_STRATA_OK', executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__GATED_LIVE__')) {
            const tagMatch = /TAG=([A-Za-z0-9_-]+)/.exec(text);
            const tag = tagMatch ? tagMatch[1] : 'live';
            sink.emit({ kind: 'text', text: 'PRE_' + tag + ':' });
            const midFlag = path.join(gateDir, tag + '.mid');
            const doneFlag = path.join(gateDir, tag + '.done');
            let midSent = false;
            const deadline = Date.now() + 30_000;
            while (Date.now() < deadline) {
              if (cancelledOps.has(opId)) {
                sink.emit({ kind: 'text', text: 'STOPPED_' + tag });
                return { operationId: opId, state: 'interrupted' as const, error: 'Stopped by ManagedSessions', executionEnded: true, resourceState: 'resources_released' as const };
              }
              if (!midSent && fs.existsSync(midFlag)) {
                midSent = true;
                sink.emit({ kind: 'text', text: 'MID_' + tag + ':' });
              }
              if (fs.existsSync(doneFlag)) {
                sink.emit({ kind: 'text', text: 'POST_' + tag });
                return { operationId: opId, state: 'finished' as const, text: 'PRE_' + tag + ':MID_' + tag + ':POST_' + tag, executionEnded: true, resourceState: 'resources_released' as const };
              }
              await new Promise((r) => setTimeout(r, 35));
            }
            return { operationId: opId, state: 'failed' as const, error: 'Gate timeout', executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__PRE_RESTART_APPROVAL__')) {
            sink.emit({ kind: 'text', text: 'PRE_APR:' });
            const reqId = 'apr-' + opId;
            let answerDecision = '';
            await new Promise<void>((resolve) => {
              const checkCancel = setInterval(() => {
                if (cancelledOps.has(opId)) {
                  clearInterval(checkCancel);
                  resolve();
                }
              }, 35);
              sink.requestControl!(
                {
                  requestId: reqId,
                  sessionId: String(spec.sessionId),
                  operationId: opId,
                  kind: 'approval',
                  title: 'Pre-restart approval',
                  detail: 'Approve command across restart',
                  scope: 'workspace',
                  decisions: ['allow-once', 'deny'],
                  createdAt: new Date().toISOString(),
                },
                async (resp) => {
                  clearInterval(checkCancel);
                  answerDecision = resp.decision;
                  resolve();
                  return { accepted: true, state: 'resolved' };
                },
              );
            });
            if (cancelledOps.has(opId)) {
              return { operationId: opId, state: 'interrupted' as const, error: 'Cancelled while awaiting approval', executionEnded: true, resourceState: 'resources_released' as const };
            }
            const tail = 'APR_DECISION:' + answerDecision;
            sink.emit({ kind: 'text', text: tail });
            return { operationId: opId, state: 'finished' as const, text: 'PRE_APR:' + tail, executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__LIVE_KEPT_ROOM__')) {
            const tagMatch = /TAG=([A-Za-z0-9_-]+)/.exec(text);
            const tag = tagMatch ? tagMatch[1] : 'kept';
            const pre = typeof spec.keptRoom === 'function'
              ? await (spec.keptRoom as () => Promise<{ conversation: number; all: number }> | { conversation: number; all: number })()
              : { conversation: -1, all: -1 };
            sink.emit({ kind: 'text', text: 'KEPT_PRE:' + pre.conversation + '/' + pre.all + ':' });
            const afterFlag = path.join(gateDir, tag + '.after');
            const deadline = Date.now() + 25_000;
            while (!fs.existsSync(afterFlag) && Date.now() < deadline) {
              if (cancelledOps.has(opId)) {
                return { operationId: opId, state: 'interrupted' as const, error: 'Cancelled', executionEnded: true, resourceState: 'resources_released' as const };
              }
              await new Promise((r) => setTimeout(r, 35));
            }
            const post = typeof spec.keptRoom === 'function'
              ? await (spec.keptRoom as () => Promise<{ conversation: number; all: number }> | { conversation: number; all: number })()
              : { conversation: -1, all: -1 };
            const tail = 'KEPT_POST:' + post.conversation + '/' + post.all;
            sink.emit({ kind: 'text', text: tail });
            return { operationId: opId, state: 'finished' as const, text: 'KEPT_PRE:' + pre.conversation + '/' + pre.all + ':' + tail, executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__STREAM_BURST__')) {
            const countMatch = /COUNT=(\\d+)/.exec(text);
            const total = countMatch ? Number(countMatch[1]) : 40;
            sink.emit({ kind: 'text', text: 'BURST_MARKER\\n' });
            let acc = 'BURST_MARKER\\n';
            for (let i = 1; i <= total; i += 1) {
              if (cancelledOps.has(opId)) {
                return { operationId: opId, state: 'interrupted' as const, text: acc, error: 'Cancelled', executionEnded: true, resourceState: 'resources_released' as const };
              }
              const chunk = String(i) + '. Streamed line ' + String(i) + '\\n';
              acc += chunk;
              sink.emit({ kind: 'text', text: chunk });
              await new Promise((r) => setTimeout(r, 35));
            }
            return { operationId: opId, state: 'finished' as const, text: acc, executionEnded: true, resourceState: 'resources_released' as const };
          }

          if (text.includes('__TOOL_RECEIPT_TEST__')) {
            sink.emit({ kind: 'text', text: 'TOOL_TEST_START:' });
            const [resA, resB] = await Promise.all([
              sink.invokeHostTool!({ callId: 'call-completed-before-restart', toolName: 'tool_done', input: { k: 1 } }),
              sink.invokeHostTool!({ callId: 'call-unfinished-before-restart', toolName: 'tool_unfinished', input: { k: 2 } }),
            ]);
            trace.toolResults = { resA, resB };
            writeTrace();
            sink.emit({ kind: 'text', text: 'A=' + String(resA.success) + ':' + resA.text + '|B=' + String(resB.success) });
            return { operationId: opId, state: 'finished' as const, text: 'TOOL_TEST_DONE', executionEnded: true, resourceState: 'resources_released' as const };
          }

          sink.emit({ kind: 'text', text: 'ECHO:' + text });
          return { operationId: opId, state: 'finished' as const, text: 'ECHO:' + text, executionEnded: true, resourceState: 'resources_released' as const };
        },
        async close() { /* persistent */ },
      };
    },
  };
}

server.registerSessionDriver(makeStandinDriver('claude'));
server.registerSessionDriver(makeStandinDriver('local', 'strata'));

await server.start();
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\\n');
`,
    'utf8',
  );
}

describe.runIf(windows)('Checkpoint C1 — ManagedSessions real runtime-host parity, policy retention, reattach/Stop/verdict, receipts, restartDetach & UI reload / ConPTY fallback', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('Item #1: real ManagedSessions turns route to lattice-runtime-host (not local-driver) with full field parity (keptRoom, backgroundShellHandoff, toolBridge, vaultRead/vaultWrite async writer, mcpServers, mcpMissing, mcpRefused, contextServer, userSkills incl. empty []) and zero secret leakage', async () => {
    const root = mkTemp('lattice-c1-ms-parity-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    const secretSentinel = 'SK_TEST_SECRET_DO_NOT_LEAK_948271';
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(gateDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, '03 - Projects'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'readme.md'), '# Vault root\n', 'utf8');
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: vaultDir,
      attachments: { root: path.join(root, 'copies') },
      roots: [root],
      providers: { allowManagedSessions: true },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
      nativeHostsOptions: {
        runtimeHostOptions: {
          dataDir,
          persistAcrossRestart: true,
          orphanGraceMs: 45_000,
        },
        providerV3Options: {
          preferRuntimeHost: true,
          allowPhase0HostFallback: false,
        },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });
    await ctx.nativeHosts!.start();

    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    registerMustRouteToHostDrivers(facade);
    const hostClient = ctx.nativeHosts!.supervisedRuntimeHost!;
    expect(hostClient.connected).toBe(true);

    // 1. Real ManagedSessions Claude turn carrying keptRoom (always set by service.ts:3647!),
    // onBackgroundShellHandoff (exercising endOwned: true round-trip), toolBridge, vaultRead,
    // mcpServers with secret env, userSkills returning empty [] (all blocked).
    const claudeSess = managed.create({
      idempotencyKey: 'c1-parity-claude',
      provider: 'claude',
      cwd: projectDir,
      title: 'C1 Parity Claude',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
        grants: ['skills'],
      },
    });
    // Grant whole-vault read + write via TrustService so vaultRead/vaultWrite/writer populate naturally.
    ctx.trust.give({ kind: 'user' }, WHOLE_VAULT_FOR_AGENTS);

    const claudeAction = await managed.send(claudeSess.id, {
      idempotencyKey: 'c1-parity-claude-send',
      text: '__PARITY_CLAUDE__',
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(claudeSess.id).session.execution).toBe('finished');
    }, { timeout: 20_000 });

    expect(facade.getSessionRoute(claudeSess.id)).toBe('runtime-host');
    expect(managed.snapshot(claudeSess.id).actions.find((a) => a.id === claudeAction.id)?.terminalResult?.state).toBe('finished');

    // A file chosen after opening the conversation changes the permission set of the hosted session.
    // Refresh it once, keep the native thread and do not keep sending the file with later messages.
    const native = managed.get(claudeSess.id).binding.nativeId;
    expect(native).toBeTruthy();
    const copy = await ctx.attachments.add('managed', claudeSess.id, 'sample.txt', Buffer.from('sample'));
    const folder = ctx.attachments.folder('managed', claudeSess.id);
    for (const attach of [true, false]) {
      const action = await managed.send(claudeSess.id, {
        idempotencyKey: attach ? 'c1-attach' : 'c1-after-attach', text: 'Read the file if present.',
        ...(attach ? { attachments: [copy.id] } : {}),
      });
      await vi.waitFor(() => {
        expect(managed.snapshot(claudeSess.id).actions.find(a => a.id === action.id)?.terminalResult?.state).toBe('finished');
      }, { timeout: 20_000 });
      expect(managed.get(claudeSess.id).binding.nativeId).toBe(native);
    }
    const { claudeOpenSpecs, turnInputs } = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      claudeOpenSpecs: Array<{ attachmentRoots: string[] }>;
      turnInputs: Array<{ attached: boolean }>;
    };
    expect(claudeOpenSpecs.map(s => s.attachmentRoots)).toEqual([[], [folder]]);
    expect(turnInputs.map(t => t.attached)).toEqual([false, true, false]);

    // 2. Real ManagedSessions Local Strata turn carrying vaultWrite.writer (async proxy) + mcpRefused.
    const strataSess = managed.create({
      idempotencyKey: 'c1-parity-strata',
      provider: 'local',
      cwd: projectDir,
      title: 'C1 Parity Strata',
      config: {
        model: 'strata:test-model',
        localRuntime: 'strata',
        policy: 'workspace',
        access: 'standard',
        network: 'on',
        trustRuntime: true,
        approvals: 'trusted',
      },
    });
    await managed.send(strataSess.id, {
      idempotencyKey: 'c1-parity-strata-send',
      text: '__PARITY_STRATA__',
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataSess.id).session.execution).toBe('finished');
    }, { timeout: 20_000 });

    expect(facade.getSessionRoute(strataSess.id)).toBe('runtime-host');

    // 3. Also test direct facade openOrResume with explicit mcpServers (secret), mcpMissing, contextServer,
    // empty stagedSkills: [] (all blocked), toolBridge, vaultRead/vaultWrite to verify zero secret leakage on IPC/journal.
    const mcpRefusedEvents: Array<{ server: string; tool: string; level: string; reason: string }> = [];
    const directOpen = await facade.openOrResume({
      sessionId: 'c1-parity-direct-secrets',
      provider: 'claude',
      cwd: projectDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      keptRoom: () => ({ conversation: 2, all: 8 }),
      toolBridge: { name: 'lattice_tools', command: process.execPath, args: ['-v'], url: 'http://127.0.0.1:4899/t', token: secretSentinel, folder: projectDir },
      contextServer: { command: process.execPath, args: ['-v'], env: { CTX_SECRET: secretSentinel } },
      mcpServers: { fixtureMcp: { type: 'stdio', command: process.execPath, args: ['-v'], env: { API_TOKEN: secretSentinel } } },
      mcpMissing: { missingOne: 'definition unreadable' },
      mcpRefused: (r) => { mcpRefusedEvents.push(r); },
      userSkills: () => [],
      stagedSkills: [],
      purpose: 'user-conversation',
    });
    expect(directOpen.route).toBe('runtime-host');
    const directTurn = await facade.sendTurn({
      operationId: 'op-direct-secrets',
      orderingScope: 'c1-parity-direct-secrets',
      sessionId: 'c1-parity-direct-secrets',
      fencingEpoch: 1,
      text: '__PARITY_CLAUDE__',
      source: 'user',
      stagedSkills: [],
      userSkills: () => [],
    });
    expect(directTurn.result.state).toBe('finished');

    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      claudeOpenSpecs: Array<Record<string, unknown>>;
      strataOpenSpecs: Array<Record<string, unknown>>;
      keptRoomResult: { conversation?: number; all?: number } | null;
      handoffEndOwnedSeen: boolean;
      vaultWriteCheckOk: boolean;
      vaultWriteWriteOk: boolean;
      mcpRefusedCalled: boolean;
      userSkillsResult: string[] | null;
    };

    expect(trace.claudeOpenSpecs.some((s) => s.hasKeptRoom === true && s.hasBackgroundShellHandoff === true)).toBe(true);
    expect(trace.claudeOpenSpecs.some((s) => s.hasToolBridge === true && s.hasContextServer === true && Array.isArray(s.stagedSkills) && s.stagedSkills.length === 0)).toBe(true);
    expect(trace.strataOpenSpecs.some((s) => s.hasVaultWriter === true)).toBe(true);
    expect(trace.keptRoomResult).toMatchObject({ conversation: expect.any(Number), all: expect.any(Number) });
    expect((trace.keptRoomResult?.conversation ?? 0)).toBeGreaterThan(0);
    expect((trace.keptRoomResult?.all ?? 0)).toBeGreaterThan(0);
    expect(trace.vaultWriteCheckOk).toBe(true);
    expect(trace.vaultWriteWriteOk).toBe(true);
    expect(fs.existsSync(path.join(vaultDir, '03 - Projects', 'c1-note.md'))).toBe(true);
    expect(trace.mcpRefusedCalled).toBe(true);
    expect(mcpRefusedEvents).toEqual([{ server: 'fixture-mcp', tool: 'dangerous_write', level: 'read', reason: 'read-only MCP scope' }]);
    expect(trace.userSkillsResult).toEqual([]);

    // Verify ZERO secret sentinel leaks in SessionRpcSnapshot or on-disk journal NDJSON files!
    const listed = await facade.listHostedOperations();
    expect(JSON.stringify(listed)).not.toContain(secretSentinel);
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    if (fs.existsSync(journalDir)) {
      for (const file of fs.readdirSync(journalDir)) {
        const full = path.join(journalDir, file);
        if (fs.statSync(full).isFile()) {
          expect(fs.readFileSync(full, 'utf8')).not.toContain(secretSentinel);
        }
      }
    }
  }, 60_000);

  it('Item #2: re-attached session preserves full verified policy (cwd, confinement, allowedRoots, protectedRoots, attachmentRoots, hostTools, vaultReadRoots, vaultWriteRoots, searchProtected, approvalMode, networkGrant)', async () => {
    const root = mkTemp('lattice-c1-policy-retain-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const customCwd = path.join(root, 'custom-project');
    const extraRoot = path.join(root, 'extra-allowed');
    const protectedDir = path.join(root, 'protected');
    const attachDir = path.join(root, 'attachments');
    const vaultDir = path.join(root, 'vault');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    for (const d of [dataDir, journalDir, customCwd, extraRoot, protectedDir, attachDir, vaultDir, gateDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const sup1 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
    });
    cleanups.push(() => sup1.shutdown().catch(() => undefined));
    await sup1.start();

    const ledger1 = new SendLedger({ dataDir });
    const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, ledger: ledger1 });
    const facade1 = new ProviderV3Facade({
      dataDir,
      runtimeHostAdapter: adapter1,
      preferRuntimeHost: true,
      allowPhase0HostFallback: false,
    });

    const opened = await facade1.openOrResume({
      sessionId: 'sess-policy-retain',
      provider: 'claude',
      cwd: customCwd,
      visibility: 'durable',
      confinement: 'standard-local',
      title: 'Policy Retain Session',
      allowedRoots: [customCwd, extraRoot],
      protectedRoots: [protectedDir],
      attachmentRoots: [attachDir],
      hostTools: ['vault_read', 'custom_tool'],
      vaultRead: { path: vaultDir },
      vaultWrite: { path: vaultDir },
      searchProtected: [{ what: 'protected', path: protectedDir }],
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'standard', approvals: 'scoped', network: 'ask', domains: ['api.example.com'], trustRuntime: true },
      permissions: { approvals: 'scoped', network: 'allowlist', networkAllowlist: ['api.example.com'] },
      runtimeNetworkGrant: { mode: 'allowlist', destinations: ['api.example.com'] },
      purpose: 'user-conversation',
    });
    expect(opened.route).toBe('runtime-host');

    // Detach for restart (Service #1 exits).
    await facade1.dispose({ skipRuntimeHostSessions: true });
    await sup1.shutdown({ leaveHostRunning: true });
    adapter1.dispose();

    // Service #2 boots with fresh empty in-memory maps and reattaches.
    const sup2 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
    });
    cleanups.push(() => sup2.shutdown().catch(() => undefined));
    await sup2.start();
    expect(sup2.reattached).toBe(true);

    const ledger2 = new SendLedger({ dataDir });
    const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, ledger: ledger2 });
    const facade2 = new ProviderV3Facade({
      dataDir,
      runtimeHostAdapter: adapter2,
      preferRuntimeHost: true,
      allowPhase0HostFallback: false,
    });
    cleanups.push(() => facade2.dispose().catch(() => undefined));

    const recon = await facade2.reattachHostedOperations({ sessionsOnly: true });
    expect(recon.sessionsReattached).toBe(1);
    expect(facade2.getSessionRoute('sess-policy-retain')).toBe('runtime-host');

    const policy = facade2.getTrackedSessionPolicy('sess-policy-retain');
    expect(policy).toBeDefined();
    expect(policy!.allowedRoots).toEqual([customCwd, extraRoot]);
    expect(policy!.protectedRoots).toEqual([protectedDir]);
    expect(policy!.attachmentRoots).toEqual([attachDir]);
    expect(policy!.hostTools).toEqual(['vault_read', 'custom_tool']);
    expect(policy!.vaultReadRoots).toEqual([vaultDir]);
    expect(policy!.vaultWriteRoots).toEqual([vaultDir]);
    expect(policy!.searchProtected).toBe(true);
    expect(policy!.approvalMode).toBe('scoped');
    expect(policy!.networkGrant).toEqual({ mode: 'allowlist', destinations: ['api.example.com'] });

    const desc = facade2.getDescriptor('sess-policy-retain');
    expect(desc?.cwd).toBe(customCwd);
    expect(desc?.confinement).toBe('standard-local');
    expect(desc?.binding.hostTools).toEqual(['vault_read', 'custom_tool']);

    await facade2.dispose();
    await sup2.shutdown();
    adapter2.dispose();
  }, 60_000);

  it.each([true, false])('Item #3: ManagedSessions binds re-attached turns on boot (missed+live output with zero duplicates, Stop interrupts live turn, verdict refused CONFLICT while active, and mid-restart-completed turns reconcile immediately, cooperative Stop %s)', async cooperativeStop => {
    const root = mkTemp('lattice-c1-ms-reattach-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(gateDir, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET', cooperativeStop });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const makeCtx = () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: {
            dataDir,
            persistAcrossRestart: true,
            orphanGraceMs: 45_000,
          },
          providerV3Options: {
            preferRuntimeHost: true,
            allowPhase0HostFallback: false,
          },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      registerMustRouteToHostDrivers(ctx.nativeHosts!.providerV3!);
      return ctx;
    };

    // --- Service #1: start 3 hosted turns: (A) live-to-stop, (B) completes mid-restart, (C) live-to-finish ---
    const ctx1 = makeCtx();
    let ctx1Stopped = false;
    cleanups.push(async () => {
      if (!ctx1Stopped) {
        await ctx1.agents.managed?.shutdown().catch(() => undefined);
        await ctx1.nativeHosts?.stop().catch(() => undefined);
      }
    });
    await ctx1.nativeHosts!.start();
    const m1 = ctx1.agents.managed!;

    const mkSession = (key: string, title: string): ManagedSession => m1.create({
      idempotencyKey: key,
      provider: 'claude',
      cwd: projectDir,
      title,
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const sStop = mkSession('c1-reatt-stop', 'Reattach Stop');
    const sMidDone = mkSession('c1-reatt-mid', 'Reattach MidDone');
    const sFinish = mkSession('c1-reatt-fin', 'Reattach Finish');

    const aStop = await m1.send(sStop.id, { idempotencyKey: 'send-stop', text: '__GATED_LIVE__ TAG=STOP' });
    const aMid = await m1.send(sMidDone.id, { idempotencyKey: 'send-mid', text: '__GATED_LIVE__ TAG=MID' });
    const aFin = await m1.send(sFinish.id, { idempotencyKey: 'send-fin', text: '__GATED_LIVE__ TAG=FIN' });

    await vi.waitFor(() => {
      expect(m1.transcript(m1.get(sStop.id)).events.some((e) => e.text.includes('PRE_STOP:'))).toBe(true);
      expect(m1.transcript(m1.get(sMidDone.id)).events.some((e) => e.text.includes('PRE_MID:'))).toBe(true);
      expect(m1.transcript(m1.get(sFinish.id)).events.some((e) => e.text.includes('PRE_FIN:'))).toBe(true);
    }, { timeout: 20_000 });

    // Planned restartDetach from Service #1 (preserves live hosted turns!).
    await m1.shutdown({ preserveHosted: true });
    m1.detachForQuit(false);
    await ctx1.nativeHosts!.stop({ preserveHosts: true });
    ctx1Stopped = true;
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(true);

    // While Service #1 is down: emit mid-restart output for STOP & FIN, and complete MID completely offline!
    fs.writeFileSync(path.join(gateDir, 'STOP.mid'), 'go', 'utf8');
    fs.writeFileSync(path.join(gateDir, 'FIN.mid'), 'go', 'utf8');
    fs.writeFileSync(path.join(gateDir, 'MID.mid'), 'go', 'utf8');
    fs.writeFileSync(path.join(gateDir, 'MID.done'), 'go', 'utf8');
    await new Promise((r) => setTimeout(r, 350));

    // --- Service #2 boots on the same dataDir ---
    const ctx2 = makeCtx();
    cleanups.push(async () => {
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    await ctx2.nativeHosts!.start();
    expect(ctx2.nativeHosts!.supervisedRuntimeHost?.reattached).toBe(true);

    const m2 = ctx2.agents.managed!;
    const f2 = ctx2.nativeHosts!.providerV3!;
    await f2.reattachHostedOperations({ sessionsOnly: true });
    const reatt = await m2.reattachHostedTurns();
    expect(reatt.reattached).toBe(3);
    expect(reatt.reconciled).toBe(1);
    expect(reatt.live).toBe(2);

    // 1. Mid-restart-completed turn (sMidDone) is ALREADY reconciled cleanly with zero duplicate PRE_MID!
    const snapMid = m2.snapshot(sMidDone.id);
    expect(snapMid.session.execution).toBe('finished');
    expect(snapMid.actions.find((a) => a.id === aMid.id)?.terminalResult?.state).toBe('finished');
    expect(snapMid.actions.find((a) => a.id === aMid.id)?.delivery).toBe('acknowledged');
    const midText = m2.transcript(m2.get(sMidDone.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
    expect(midText.split('PRE_MID:').length - 1).toBe(1);
    expect(midText).toContain('MID_MID:');
    expect(midText).toContain('POST_MID');

    // 2. Live reattached turns received MID output with ZERO duplicate PRE output!
    await vi.waitFor(() => {
      const stopText = m2.transcript(m2.get(sStop.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
      const finText = m2.transcript(m2.get(sFinish.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
      expect(stopText).toContain('MID_STOP:');
      expect(finText).toContain('MID_FIN:');
    }, { timeout: 10_000 });
    const preCountStop = m2.transcript(m2.get(sStop.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('').split('PRE_STOP:').length - 1;
    expect(preCountStop).toBe(1);

    // 3. Verdict MUST be refused with CONFLICT while host is still running that turn (both ManagedSessions & Facade)!
    expect(() => m2.verdict(sStop.id, aStop.id, 'delivered', 'premature verdict')).toThrow(/attached or active hosted runtime/i);
    expect(() => f2.resolveUnknownTurn(aStop.id, { source: 'user', verdict: 'premature', finalStatus: 'completed' })).toThrow(/still active/i);

    // 4. Stop (`managed.interrupt`) stops the reattached live turn cleanly and reconciles!
    if (!cooperativeStop) await expect(m2.interrupt(sStop.id, 'Pause', { cooperative: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect((await m2.interrupt(sStop.id)).delivery).toBe('acknowledged');
    await vi.waitFor(() => {
      expect(m2.snapshot(sStop.id).session.execution).toBe('interrupted');
    }, { timeout: 15_000 });
    expect(m2.snapshot(sStop.id).actions.find((a) => a.id === aStop.id)?.terminalResult?.state).toBe('interrupted');

    // 5. Releasing the live turn (sFinish) delivers POST output and reconciles cleanly with zero duplicates!
    fs.writeFileSync(path.join(gateDir, 'FIN.done'), 'go', 'utf8');
    await vi.waitFor(() => {
      expect(m2.snapshot(sFinish.id).session.execution).toBe('finished');
    }, { timeout: 15_000 });
    expect(m2.snapshot(sFinish.id).actions.find((a) => a.id === aFin.id)?.terminalResult?.state).toBe('finished');
    const finAll = m2.transcript(m2.get(sFinish.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
    expect(finAll.split('PRE_FIN:').length - 1).toBe(1);
    expect(finAll).toContain('MID_FIN:');
    expect(finAll).toContain('POST_FIN');

    // Full Quit shuts down host cleanly and deletes runtime-host.key.
    await m2.shutdown();
    await ctx2.nativeHosts!.stop();
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(false);
  }, 90_000);

  it('Item #4: host tool that completed before a restart replays its persisted owner-only receipt (NOT reported as failed), while genuinely unfinished tool resolves on finalizeReattachedTools', async () => {
    const root = mkTemp('lattice-c1-tool-receipt-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const receiptDir = path.join(dataDir, 'native-hosts', 'tool-receipts');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    for (const d of [dataDir, journalDir, projectDir, gateDir]) fs.mkdirSync(d, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const sup1 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
    });
    cleanups.push(() => sup1.shutdown().catch(() => undefined));
    await sup1.start();

    const ledger1 = new SendLedger({ dataDir });
    const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, ledger: ledger1 });
    const facade1 = new ProviderV3Facade({
      dataDir,
      runtimeHostAdapter: adapter1,
      preferRuntimeHost: true,
      allowPhase0HostFallback: false,
    });
    await facade1.openOrResume({
      sessionId: 'sess-receipt',
      provider: 'claude',
      cwd: projectDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      hostTools: ['tool_done', 'tool_unfinished'],
      purpose: 'user-conversation',
    });

    const seenCalls: string[] = [];
    const opId = 'op-receipt-1';
    const turnPromise = facade1.sendTurn({
      operationId: opId,
      orderingScope: 'sess-receipt',
      sessionId: 'sess-receipt',
      fencingEpoch: 1,
      text: '__TOOL_RECEIPT_TEST__',
      source: 'user',
      hostToolNames: ['tool_done', 'tool_unfinished'],
      hostToolHandler: async (call) => {
        seenCalls.push(call.callId);
        // Simulate lost ACK across restart: tool_done completed and wrote its receipt before the service detached,
        // while tool_unfinished never completed before the service detached.
        if (call.callId === 'call-completed-before-restart') {
          writeToolReceipt(receiptDir, {
            operationId: opId,
            sessionId: 'sess-receipt',
            callId: call.callId,
            success: true,
            text: 'COMPLETED_BEFORE_RESTART_OK',
          });
        }
        // Hold so ACK does not reach host before planned detach.
        await new Promise<void>(() => undefined);
        return { callId: call.callId, success: false, text: 'unreachable' };
      },
    });
    void turnPromise.catch(() => undefined);

    await vi.waitFor(() => {
      expect(seenCalls).toContain('call-completed-before-restart');
      expect(seenCalls).toContain('call-unfinished-before-restart');
      expect(listToolReceipts(receiptDir, opId)).toHaveLength(1);
    }, { timeout: 15_000 });

    // Detach Service #1 (with short drain override via raw disconnect after detachForRestart).
    await facade1.dispose({ skipRuntimeHostSessions: true });
    await sup1.shutdown({ leaveHostRunning: true });
    adapter1.dispose();

    // Service #2 boots and reattaches: replayToolReceipts MUST deliver `call-completed-before-restart`
    // as `success: true` BEFORE `finalizeReattachedTools` resolves `call-unfinished-before-restart`!
    const sup2 = new SupervisedRuntimeHostClient({
      journalDir,
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
    });
    cleanups.push(() => sup2.shutdown().catch(() => undefined));
    await sup2.start();
    expect(sup2.reattached).toBe(true);

    const ledger2 = new SendLedger({ dataDir });
    const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, ledger: ledger2 });
    const facade2 = new ProviderV3Facade({
      dataDir,
      runtimeHostAdapter: adapter2,
      preferRuntimeHost: true,
      allowPhase0HostFallback: false,
    });
    cleanups.push(() => facade2.dispose().catch(() => undefined));

    await facade2.reattachHostedOperations({ sessionsOnly: true });
    const reattachedHandle = await facade2.reattachHostedTurn(opId);
    expect(reattachedHandle).toBeDefined();
    const finalRes = await reattachedHandle!.result;
    expect(finalRes.resultState).toBe('succeeded');

    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as {
      toolResults: {
        resA?: { success: boolean; text: string };
        resB?: { success: boolean; text: string };
      };
    };
    expect(trace.toolResults.resA).toMatchObject({ success: true, text: 'COMPLETED_BEFORE_RESTART_OK' });
    expect(trace.toolResults.resB?.success).toBe(false);
    // Receipt is cleaned up once replayed and ACKed.
    expect(listToolReceipts(receiptDir, opId)).toHaveLength(0);

    await facade2.dispose();
    await sup2.shutdown();
    adapter2.dispose();
  }, 60_000);

  it('Item #5: local-only prepare-restart-detach (refused without key & over remote door), desktop/updates onBeforeUpdateRestart, same-build-only idleProblems, and release.mjs install --preserve-hosts refusal', async () => {
    const root = mkTemp('lattice-c1-restart-wiring-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    let armedCount = 0;
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      onPrepareRestartDetach: () => { armedCount += 1; },
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
    });

    const localApp = createApp(ctx);
    const localHost = `127.0.0.1:${config.port}`;

    // 1. Local POST without page key is refused (403).
    const unauth = await localApp.request(`http://${localHost}/api/app/prepare-restart-detach`, {
      method: 'POST',
      headers: { host: localHost },
    });
    expect(unauth.status).toBe(403);
    expect(armedCount).toBe(0);

    // 2. Local POST with page key arms restart-detach (200).
    const authed = await localApp.request(`http://${localHost}/api/app/prepare-restart-detach`, {
      method: 'POST',
      headers: { host: localHost, cookie: pageCookieOf(ctx) },
    });
    expect(authed.status).toBe(200);
    expect(await authed.json()).toEqual({ ok: true, armed: true, ttlMs: 60_000 });
    expect(armedCount).toBe(1);

    // 3. Remote door MUST refuse prepare-restart-detach even for an authenticated paired device!
    ctx.remote?.setEnabled(true, { kind: 'user', name: 'local-test' });
    const req = ctx.remote!.requestPairing({ name: 'iPad', login: 'user@example.com', host: 'pc.example.ts.net', from: '100.64.0.2' });
    ctx.remote!.approve(req.pairingId);
    const claimed = ctx.remote!.claim(req.pairingId, req.claimSecret, { login: 'user@example.com', host: 'pc.example.ts.net' });
    const remoteCookie = deviceCookie(claimed.token!).split(';')[0]!;
    const remoteApp = createRemoteApp(ctx);
    const remoteRes = await remoteApp.request('https://pc.example.ts.net/api/app/prepare-restart-detach', {
      method: 'POST',
      headers: {
        host: 'pc.example.ts.net',
        origin: 'https://pc.example.ts.net',
        'x-forwarded-proto': 'https',
        'tailscale-user-login': 'user@example.com',
        cookie: remoteCookie,
      },
    });
    expect(remoteRes.status).toBe(403);
    expect(armedCount).toBe(1);

    // 4. desktop/updates.ts keeps v1 update shutdown untouched (2-arg startUpdates, no onBeforeUpdateRestart);
    //    desktop/main.ts v2 restart-detach, manual Quit, and v1 packaged updates are verified behaviorally in desktop/quit.test.ts.
    expect(typeof startUpdates).toBe('function');
    expect(startUpdates.length).toBeLessThanOrEqual(2);

    // 5. release-restart.mjs idleProblems: survival applies strictly to same-build restarts, never cross-build installs.
    const makeStubGet = (overrides: Record<string, unknown>, called?: string[]) => async (_port: number, route: string) => {
      called?.push(route);
      return {
        status: 200,
        json: overrides[route] ?? {},
      };
    };
    const hostedPayload = {
      '/api/terminals': { sessions: [{ id: 't-hosted', title: 'Hosted Shell', live: true, hosted: true }] },
      '/api/voice/status': { call: null },
      '/api/pause': { level: 'off', work: [{ id: 'op-hosted-1', kind: 'managed-turn', state: 'running', title: 'Hosted Turn', startedBy: 'You' }] },
      '/api/managed/kept': { processes: [] },
      '/api/collab/projects': { projects: [] },
      '/api/native-hosts/status': {
        terminalHost: { active: true, survivesServiceRestart: true },
        runtimeHost: {
          standbyReady: true,
          survivesServiceRestart: true,
          hostedActiveOperations: [{ sessionId: 'sess-1', operationId: 'op-hosted-1' }],
        },
      },
    };

    // 5a. preserveHosts: true WITHOUT sameBuild: true refuses hosted terminal + hosted turn and skips /api/native-hosts/status.
    const routesWithoutSameBuild: string[] = [];
    const refusedWithoutSameBuild = await idleProblems({
      port: 4891,
      preserveHosts: true,
      get: makeStubGet(hostedPayload, routesWithoutSameBuild),
    });
    expect(refusedWithoutSameBuild.problems.length).toBeGreaterThanOrEqual(2);
    expect(refusedWithoutSameBuild.survivingHosted).toBeUndefined();
    expect(routesWithoutSameBuild).not.toContain('/api/native-hosts/status');

    // 5b. Build-id mismatch or unknown buildId refuses even when sameBuild: true.
    const refusedMismatch = await idleProblems({
      port: 4891,
      preserveHosts: true,
      sameBuild: true,
      currentBuildId: 'a'.repeat(64),
      targetBuildId: 'b'.repeat(64),
      get: makeStubGet(hostedPayload),
    });
    expect(refusedMismatch.problems.length).toBeGreaterThanOrEqual(2);
    expect(refusedMismatch.survivingHosted).toBeUndefined();

    const refusedUnknown = await idleProblems({
      port: 4891,
      preserveHosts: true,
      sameBuild: true,
      currentBuildId: 'unknown',
      targetBuildId: 'unknown',
      get: makeStubGet(hostedPayload),
    });
    expect(refusedUnknown.problems.length).toBeGreaterThanOrEqual(2);
    expect(refusedUnknown.survivingHosted).toBeUndefined();

    // 5c. Matching same-build restart allows verified hosted terminal + hosted turn, while still refusing non-hosted/voice/held.
    const sameId = 'a'.repeat(64);
    const allowedHosted = await idleProblems({
      port: 4891,
      preserveHosts: true,
      sameBuild: true,
      currentBuildId: sameId,
      targetBuildId: sameId,
      get: makeStubGet(hostedPayload),
    });
    expect(allowedHosted.problems).toEqual([]);
    expect(allowedHosted.survivingHosted).toEqual({ sessionIds: ['sess-1'], operationIds: ['op-hosted-1'] });
    expect(allowedHosted.notes.some((n) => n.includes('hosted terminal') && n.includes('will survive the same-build restart'))).toBe(true);
    expect(allowedHosted.notes.some((n) => n.includes('hosted managed turn') && n.includes('will survive the same-build restart'))).toBe(true);

    const refusedNonHosted = await idleProblems({
      port: 4891,
      preserveHosts: true,
      sameBuild: true,
      currentBuildId: sameId,
      targetBuildId: sameId,
      get: makeStubGet({
        '/api/terminals': { sessions: [{ id: 't-local', title: 'In-Process Fallback', live: true, hosted: false }] },
        '/api/voice/status': { call: { state: 'live' } },
        '/api/pause': {
          level: 'off',
          work: [
            { id: 'op-local-1', kind: 'managed-turn', state: 'running', title: 'Local Turn', startedBy: 'You' },
            { id: 'op-held-1', kind: 'queued-message', state: 'held', title: 'Queued Msg', startedBy: 'You' },
          ],
        },
        '/api/managed/kept': { processes: [] },
        '/api/collab/projects': { projects: [] },
        '/api/native-hosts/status': {
          terminalHost: { active: true, survivesServiceRestart: true },
          runtimeHost: { standbyReady: true, survivesServiceRestart: true, hostedActiveOperations: [] },
        },
      }),
    });
    expect(refusedNonHosted.problems.length).toBeGreaterThanOrEqual(4);

    // 6. release.mjs refuses --preserve-hosts on ALL install invocations (with --restart, with --shell, and plain install).
    for (const extraArgs of [
      ['install', '--channel', 'v2', '--restart', '--preserve-hosts'],
      ['install', '--channel', 'v2', '--restart', '--shell', '--preserve-hosts'],
      ['install', '--channel', 'v2', '--preserve-hosts'],
    ]) {
      const refused = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'release.mjs'), ...extraArgs],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      );
      expect(refused.status, extraArgs.join(' ')).toBe(2);
      expect(refused.stderr, extraArgs.join(' ')).toContain('--preserve-hosts is not allowed on install');
    }
  }, 30_000);

  it('Item #6: survives a UI reload (both hosted terminal view detach/reattach and live ManagedSessions runtime-host turn) and verifies Windows ConPTY fallback with zero AttachConsole errors', async () => {
    const root = mkTemp('lattice-c1-ui-conpty-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(gateDir, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    // --- Part A: UI reload survival on hosted terminal + live ManagedSessions runtime-host turn ---
    const termHost = new SupervisedTerminalHostClient({
      dataDir,
      persistAcrossRestart: true,
      orphanGraceMs: 30_000,
      processHostOptions: { backend: 'rust-broker-5b' },
    });
    cleanups.push(() => termHost.shutdown().catch(() => undefined));
    await termHost.start();
    const termMgr = new TerminalManager({ dataDir, files: makeScopedFiles(projectDir), jobs: null, terminalHost: termHost, expectHostReattach: true });
    cleanups.push(() => termMgr.stop().catch(() => undefined));

    const termRec = await termMgr.create({ root: 'project:uireload', path: '', cols: 90, rows: 24 });
    const termPid = termRec.pid!;
    let view1Out = '';
    termMgr.attach(termRec.id, { id: 'ui-tab-1', send: (m) => { if (m.t === 'out') view1Out += m.d; } });
    termMgr.input(termRec.id, 'ui-tab-1', "Write-Output 'UI_RELOAD_BEFORE'\r");
    await vi.waitFor(() => expect(view1Out).toContain('UI_RELOAD_BEFORE'), { timeout: 20_000 });

    // Start a live ManagedSessions turn in lattice-runtime-host in parallel.
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
      nativeHostsOptions: {
        runtimeHostOptions: { dataDir, persistAcrossRestart: true, orphanGraceMs: 30_000 },
        providerV3Options: { preferRuntimeHost: true, allowPhase0HostFallback: false },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    registerMustRouteToHostDrivers(ctx.nativeHosts!.providerV3!);
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });
    await ctx.nativeHosts!.start();
    const managed = ctx.agents.managed!;
    const sess = managed.create({
      idempotencyKey: 'c1-ui-reload-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'UI Reload Agent',
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await managed.send(sess.id, { idempotencyKey: 'c1-ui-reload-send', text: '__GATED_LIVE__ TAG=UIREL' });
    await vi.waitFor(() => {
      expect(managed.transcript(managed.get(sess.id)).events.some((e) => e.text.includes('PRE_UIREL:'))).toBe(true);
    }, { timeout: 15_000 });

    // Simulate UI reload: detach terminal view #1 and emit output on both terminal and agent while UI is disconnected.
    termMgr.input(termRec.id, 'ui-tab-1', "Start-Sleep -Milliseconds 150; Write-Output 'UI_RELOAD_DURING'\r");
    termMgr.detach(termRec.id, 'ui-tab-1');
    fs.writeFileSync(path.join(gateDir, 'UIREL.mid'), 'go', 'utf8');
    await new Promise((r) => setTimeout(r, 350));

    // UI reconnects (view #2): exact same shell PID alive, scrollback + live output intact; agent transcript intact!
    expect(isHostProcessAlive(termPid)).toBe(true);
    const view2Msgs: TerminalServerMessage[] = [];
    let view2Out = '';
    termMgr.attach(termRec.id, {
      id: 'ui-tab-2',
      send: (m) => { view2Msgs.push(m); if (m.t === 'out') view2Out += m.d; },
    });
    const init = view2Msgs[0] as Extract<TerminalServerMessage, { t: 'init' }>;
    expect(init.t).toBe('init');
    expect(init.record.live).toBe(true);
    expect(init.record.pid).toBe(termPid);
    await vi.waitFor(() => expect(init.scrollback + view2Out).toContain('UI_RELOAD_DURING'), { timeout: 15_000 });

    fs.writeFileSync(path.join(gateDir, 'UIREL.done'), 'go', 'utf8');
    await vi.waitFor(() => expect(managed.snapshot(sess.id).session.execution).toBe('finished'), { timeout: 15_000 });
    const agentText = managed.transcript(managed.get(sess.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
    expect(agentText).toContain('PRE_UIREL:');
    expect(agentText).toContain('MID_UIREL:');
    expect(agentText).toContain('POST_UIREL');

    await termMgr.stop();
    await termHost.shutdown();
    expect(await waitForPidExit(termPid, 10_000)).toBe(true);

    // --- Part B: ConPTY / in-process fallback verification with zero AttachConsole errors ---
    const fallbackDataDir = path.join(root, 'fallback-data');
    fs.mkdirSync(fallbackDataDir, { recursive: true });
    const unavailableHost = new SupervisedTerminalHostClient({
      dataDir: fallbackDataDir,
      hostScriptPath: path.join(root, 'nonexistent-host.mjs'),
    });
    cleanups.push(() => unavailableHost.shutdown().catch(() => undefined));
    await unavailableHost.start();
    const fbTel = unavailableHost.getTelemetry();
    expect(fbTel.backend).toBe('in-process-fallback');
    expect(fbTel.attachConsoleErrorCount).toBe(0);

    const fbMgr = new TerminalManager({ dataDir: fallbackDataDir, files: makeScopedFiles(projectDir), jobs: null, terminalHost: unavailableHost });
    cleanups.push(() => fbMgr.stop().catch(() => undefined));
    const fbRec = await fbMgr.create({ root: 'project:conptyfb', path: '', cols: 80, rows: 24 });
    expect(fbRec.live).toBe(true);
    expect(fbRec.hosted).toBeFalsy();
    let fbOut = '';
    fbMgr.attach(fbRec.id, { id: 'fb-view', send: (m) => { if (m.t === 'out') fbOut += m.d; } });
    fbMgr.input(fbRec.id, 'fb-view', "Write-Output 'CONPTY_FALLBACK_OK'\r");
    await vi.waitFor(() => expect(fbOut).toContain('CONPTY_FALLBACK_OK'), { timeout: 20_000 });
    expect(unavailableHost.getTelemetry().attachConsoleErrorCount).toBe(0);

    await fbMgr.stop();
    if (fbRec.pid) expect(await waitForPidExit(fbRec.pid, 10_000)).toBe(true);
    expect(fs.existsSync(terminalHostDescriptorPath(fallbackDataDir))).toBe(false);
  }, 90_000);

  it('Fault #1: pre-restart pending approval (both awaiting-approval and responding/unknown) re-opens on reattach with a fresh binding, never auto-answers, rejects stale binding, and delivers decision to complete turn', async () => {
    const root = mkTemp('lattice-c1-fault1-apr-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    for (const d of [dataDir, projectDir, gateDir]) fs.mkdirSync(d, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const boot = async () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: { dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 },
          providerV3Options: { preferRuntimeHost: true, allowPhase0HostFallback: false },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      registerMustRouteToHostDrivers(ctx.nativeHosts!.providerV3!);
      await ctx.nativeHosts!.start();
      return ctx;
    };

    const ctx1 = await boot();
    const m1 = ctx1.agents.managed!;
    const sPending = m1.create({
      idempotencyKey: 'f1-pending-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'Pending Approval Agent',
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const sResponding = m1.create({
      idempotencyKey: 'f1-responding-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'Responding Approval Agent',
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    await m1.send(sPending.id, { idempotencyKey: 'f1-send-1', text: '__PRE_RESTART_APPROVAL__' });
    await m1.send(sResponding.id, { idempotencyKey: 'f1-send-2', text: '__PRE_RESTART_APPROVAL__' });

    await vi.waitFor(() => {
      expect(m1.snapshot(sPending.id).requests.some((c) => c.state === 'pending')).toBe(true);
      expect(m1.snapshot(sResponding.id).requests.some((c) => c.state === 'pending')).toBe(true);
    }, { timeout: 15_000 });

    const prePendingCtrl = m1.snapshot(sPending.id).requests.find((c) => c.state === 'pending')!;
    const preRespondingCtrl = m1.snapshot(sResponding.id).requests.find((c) => c.state === 'pending')!;
    expect(m1.snapshot(sPending.id).session.execution).toBe('awaiting-approval');

    // Simulate a control that was mid-'responding' when the restart occurred (constructor marks it 'unknown').
    ctx1.orchestration.store.mutate((st) => {
      const rec = st.managed.requests.find((c) => c.id === preRespondingCtrl.id);
      if (rec) rec.state = 'responding';
    });

    // Planned restart detach while both approvals remain pending inside the runtime-host.
    await m1.shutdown({ preserveHosted: true });
    m1.detachForQuit(false);
    await ctx1.nativeHosts!.stop({ preserveHosts: true });

    // Service #2 boots: constructor marks old controls 'expired' / 'unknown' BEFORE reattachHostedTurns() runs!
    const ctx2 = await boot();
    cleanups.push(async () => {
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    const m2 = ctx2.agents.managed!;

    expect(m2.snapshot(sPending.id).requests.find((c) => c.id === prePendingCtrl.id)?.state).toBe('expired');
    expect(m2.snapshot(sResponding.id).requests.find((c) => c.id === preRespondingCtrl.id)?.state).toBe('unknown');

    // Reattach hosted turns: BOTH controls MUST re-open as 'pending' with fresh bindings and ZERO auto-answer!
    const reattached = await m2.reattachHostedTurns();
    expect(reattached.live).toBe(2);
    expect(reattached.reattached).toBe(2);

    await vi.waitFor(() => {
      const c1 = m2.snapshot(sPending.id).requests.find((c) => c.id === prePendingCtrl.id);
      const c2 = m2.snapshot(sResponding.id).requests.find((c) => c.id === preRespondingCtrl.id);
      expect(c1?.state).toBe('pending');
      expect(c2?.state).toBe('pending');
    }, { timeout: 15_000 });

    // Brief dwell to prove NOTHING auto-answered either approval.
    await new Promise((r) => setTimeout(r, 250));
    const reopened1 = m2.snapshot(sPending.id).requests.find((c) => c.id === prePendingCtrl.id)!;
    const reopened2 = m2.snapshot(sResponding.id).requests.find((c) => c.id === preRespondingCtrl.id)!;
    expect(reopened1.state).toBe('pending');
    expect(reopened1.nativeId).toBe(prePendingCtrl.nativeId);
    expect(reopened1.binding).not.toBe(prePendingCtrl.binding);
    expect(m2.snapshot(sPending.id).session.execution).toBe('awaiting-approval');

    expect(reopened2.state).toBe('pending');
    expect(reopened2.nativeId).toBe(preRespondingCtrl.nativeId);
    expect(reopened2.binding).not.toBe(preRespondingCtrl.binding);
    expect(m2.snapshot(sResponding.id).session.execution).toBe('awaiting-approval');

    // Stale pre-restart binding MUST be rejected (STALE).
    await expect(
      m2.answer(reopened1.id, prePendingCtrl.binding, { decision: 'allow-once' }),
    ).rejects.toMatchObject({ code: 'STALE' });

    // Fresh binding delivers decisions cleanly and finishes both turns.
    await m2.answer(reopened1.id, reopened1.binding, { decision: 'allow-once' });
    await m2.answer(reopened2.id, reopened2.binding, { decision: 'deny' });

    await vi.waitFor(() => {
      expect(m2.snapshot(sPending.id).session.execution).toBe('finished');
      expect(m2.snapshot(sResponding.id).session.execution).toBe('finished');
    }, { timeout: 15_000 });

    const text1 = m2.transcript(m2.get(sPending.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
    const text2 = m2.transcript(m2.get(sResponding.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
    expect(text1).toContain('APR_DECISION:allow-once');
    expect(text2).toContain('APR_DECISION:deny');

    await m2.shutdown();
    await ctx2.nativeHosts!.stop();
  }, 90_000);

  it('Item #5: turn-bridge token registry persists owner-only turn-bridge-tokens.key across restartDetach, restores pre-restart token on reattach (HTTP /api/turn-tools works while live and 404s after turn ends), and removes key on Full Quit', async () => {
    const root = mkTemp('lattice-c1-item5-tokens-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    for (const d of [dataDir, projectDir, gateDir]) fs.mkdirSync(d, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const boot = async () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: { dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 },
          providerV3Options: { preferRuntimeHost: true, allowPhase0HostFallback: false },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      registerMustRouteToHostDrivers(ctx.nativeHosts!.providerV3!);
      await ctx.nativeHosts!.start();
      return { ctx, config };
    };

    const { ctx: ctx1 } = await boot();
    const m1 = ctx1.agents.managed!;
    const sess = m1.create({
      idempotencyKey: 'item5-token-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'Token Bridge Agent',
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    const sendRes = await m1.send(sess.id, { idempotencyKey: 'item5-send', text: '__GATED_LIVE__ TAG=TOK1' });
    await vi.waitFor(() => {
      expect(m1.transcript(m1.get(sess.id)).events.some((e) => e.text.includes('PRE_TOK1:'))).toBe(true);
    }, { timeout: 15_000 });

    // Open a per-turn bridge token bound to this live action so service.shutdown({ preserveHosted: true }) exports it.
    const preRestartToken = ctx1.turnTools.open(sess.id, sendRes.id);
    expect(preRestartToken).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx1.turnTools.exportToken(sess.id)).toEqual({ token: preRestartToken, forTurn: sendRes.id });

    // Planned restart detach writes owner-only turn-bridge-tokens.key.
    await m1.shutdown({ preserveHosted: true });
    m1.detachForQuit(false);
    await ctx1.nativeHosts!.stop({ preserveHosts: true });

    const tokensFile = turnBridgeTokensFilePath(dataDir);
    expect(fs.existsSync(tokensFile)).toBe(true);
    const nonOwners = await othersWithAccess(tokensFile);
    expect(nonOwners).toEqual([]);

    // Service #2 boots and reattaches: consumes & unlinks turn-bridge-tokens.key, restoring the exact pre-restart token!
    const { ctx: ctx2, config: config2 } = await boot();
    cleanups.push(async () => {
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    const m2 = ctx2.agents.managed!;
    const reattached = await m2.reattachHostedTurns();
    expect(reattached.live).toBe(1);
    expect(fs.existsSync(tokensFile)).toBe(false);
    expect(ctx2.turnTools.exportToken(sess.id)).toEqual({ token: preRestartToken, forTurn: sendRes.id });

    // Pre-restart token works live against GET /api/turn-tools AND POST /api/turn-tools/call!
    const app2 = createApp(ctx2);
    const localHost = `127.0.0.1:${config2.port}`;
    const listRes = await app2.request(`http://${localHost}/api/turn-tools`, {
      method: 'GET',
      headers: { host: localHost, [TURN_TOOLS_HEADER]: preRestartToken },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { tools: Array<{ name: string }> };
    expect(Array.isArray(listBody.tools)).toBe(true);

    // Browser Origin requests are refused with 404.
    const originRes = await app2.request(`http://${localHost}/api/turn-tools`, {
      method: 'GET',
      headers: { host: localHost, origin: `http://${localHost}`, [TURN_TOOLS_HEADER]: preRestartToken },
    });
    expect(originRes.status).toBe(404);

    const callRes = await app2.request(`http://${localHost}/api/turn-tools/call`, {
      method: 'POST',
      headers: { host: localHost, 'content-type': 'application/json', [TURN_TOOLS_HEADER]: preRestartToken },
      body: JSON.stringify({ name: 'nonexistent_probe_tool', input: {}, callId: 'probe-1' }),
    });
    expect(callRes.status).toBe(200);
    const callBody = (await callRes.json()) as { success: boolean; text: string };
    expect(callBody.success).toBe(false);

    // Release turn -> once finished, per-turn token is forgotten and returns 404.
    fs.writeFileSync(path.join(gateDir, 'TOK1.done'), 'go', 'utf8');
    await vi.waitFor(() => expect(m2.snapshot(sess.id).session.execution).toBe('finished'), { timeout: 15_000 });

    const afterRes = await app2.request(`http://${localHost}/api/turn-tools`, {
      method: 'GET',
      headers: { host: localHost, [TURN_TOOLS_HEADER]: preRestartToken },
    });
    expect(afterRes.status).toBe(404);

    // Full Quit leaves no turn-bridge-tokens.key behind.
    await m2.shutdown();
    await ctx2.nativeHosts!.stop();
    expect(fs.existsSync(tokensFile)).toBe(false);
  }, 90_000);

  it('Item #6: keptRoom() inside RuntimeHostServer queries the service live over IPC before and after restart (observing dynamic count changes, never a cached snapshot) and fails closed { conversation: 0, all: 0 } when disconnected', async () => {
    const root = mkTemp('lattice-c1-item6-keptroom-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    for (const d of [dataDir, journalDir, projectDir, gateDir]) fs.mkdirSync(d, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'NO_SECRET' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const sup1 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
    cleanups.push(() => sup1.shutdown().catch(() => undefined));
    await sup1.start();

    const ledger1 = new SendLedger({ dataDir });
    const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, ledger: ledger1 });
    const facade1 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: adapter1, preferRuntimeHost: true, allowPhase0HostFallback: false });
    cleanups.push(() => facade1.dispose().catch(() => undefined));

    let liveConv = 2;
    let liveAll = 8;
    let keptRoomCalls = 0;
    await facade1.openOrResume({
      sessionId: 'sess-kept-live',
      provider: 'claude',
      cwd: projectDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      keptRoom: () => {
        keptRoomCalls += 1;
        return { conversation: liveConv, all: liveAll };
      },
      purpose: 'user-conversation',
    });

    // 1. Pre-restart live turn reads { conversation: 2, all: 8 }, then mutates live counts -> { conversation: 0, all: 8 } BEFORE gate releases.
    let preOut = '';
    const turn1 = facade1.sendTurn({
      operationId: 'op-kept-live-1',
      orderingScope: 'sess-kept-live',
      sessionId: 'sess-kept-live',
      fencingEpoch: 1,
      text: '__LIVE_KEPT_ROOM__ TAG=KEPT1',
      source: 'user',
      onEvent: (e) => { if (e.kind === 'text') preOut += e.text; },
    });

    await vi.waitFor(() => expect(preOut).toContain('KEPT_PRE:2/8:'), { timeout: 15_000 });
    expect(keptRoomCalls).toBe(1);
    liveConv = 0;
    liveAll = 8;
    fs.writeFileSync(path.join(gateDir, 'KEPT1.after'), 'go', 'utf8');
    const res1 = await turn1;
    expect(res1.result.text).toContain('KEPT_PRE:2/8:KEPT_POST:0/8');
    expect(keptRoomCalls).toBe(2);

    // 2. Across restartDetach: start a second turn that reads live count on Service #1 ({ 3, 9 }),
    //    detach while host is running, reattach on Service #2 with updated live callback ({ 1, 4 }),
    //    and verify post-restart keptRoom() queries Service #2 live!
    liveConv = 3;
    liveAll = 9;
    let preOut2 = '';
    const turn2 = facade1.sendTurn({
      operationId: 'op-kept-live-2',
      orderingScope: 'sess-kept-live',
      sessionId: 'sess-kept-live',
      fencingEpoch: 2,
      text: '__LIVE_KEPT_ROOM__ TAG=KEPT2',
      source: 'user',
      onEvent: (e) => { if (e.kind === 'text') preOut2 += e.text; },
    }).catch(() => undefined);
    await vi.waitFor(() => expect(preOut2).toContain('KEPT_PRE:3/9:'), { timeout: 15_000 });

    await facade1.dispose({ skipRuntimeHostSessions: true });
    await sup1.shutdown({ leaveHostRunning: true });
    adapter1.dispose();
    void turn2;

    // 3. While NO service is attached, releasing a third gate would fail closed { 0, 0 }; first prove live Service #2 rebind.
    const sup2 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
    cleanups.push(() => sup2.shutdown().catch(() => undefined));
    await sup2.start();
    expect(sup2.reattached).toBe(true);

    const ledger2 = new SendLedger({ dataDir });
    const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, ledger: ledger2 });
    const facade2 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: adapter2, preferRuntimeHost: true, allowPhase0HostFallback: false });
    cleanups.push(() => facade2.dispose().catch(() => undefined));

    await facade2.reattachHostedOperations({ sessionsOnly: true });
    facade2.registerHostedSessionCallbacks('sess-kept-live', {
      keptRoom: () => ({ conversation: 1, all: 4 }),
    });
    const reatt2 = await facade2.reattachHostedTurn('op-kept-live-2');
    expect(reatt2).toBeDefined();
    fs.writeFileSync(path.join(gateDir, 'KEPT2.after'), 'go', 'utf8');
    const final2 = await reatt2!.result;
    expect(final2.stdout).toContain('KEPT_PRE:3/9:KEPT_POST:1/4');

    // 4. Fail-closed when callback is cleared / fails: returns { conversation: 0, all: 0 }.
    facade2.registerHostedSessionCallbacks('sess-kept-live', { keptRoom: undefined });
    fs.writeFileSync(path.join(gateDir, 'KEPT3.after'), 'go', 'utf8');
    const res3 = await facade2.sendTurn({
      operationId: 'op-kept-live-3',
      orderingScope: 'sess-kept-live',
      sessionId: 'sess-kept-live',
      fencingEpoch: 3,
      text: '__LIVE_KEPT_ROOM__ TAG=KEPT3',
      source: 'user',
    });
    expect(res3.result.text).toContain('KEPT_PRE:0/0:KEPT_POST:0/0');

    await facade2.dispose();
    await sup2.shutdown();
    adapter2.dispose();
  }, 90_000);

  it('Item #7: runtime-journal gets owner-only Windows ACLs, pruneCompletedOperations removes >7-day settled ops while keeping active/unknown/fencing files, and reattachHostedOperations refuses missing or tampered policyEnvelope', async () => {
    const root = mkTemp('lattice-c1-item7-journal-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(projectDir, { recursive: true });

    // 1. RuntimeEventJournal creates journalDir with owner-only Windows ACLs (zero Users/Authenticated Users/Everyone grants).
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const freshIso = new Date(nowMs).toISOString();
    const journal = new RuntimeEventJournal(journalDir);
    journal.appendEvent('op-old-done', 'turn.completed', { ok: true });
    journal.writeMeta({ operationId: 'op-old-done', orderingScope: 'scope-a', sessionId: 's-1', backend: 'claude', fencingEpoch: 1, status: 'completed', lastSeq: 1, createdAt: oldIso, updatedAt: oldIso });
    journal.appendEvent('op-old-running', 'turn.started', {});
    journal.writeMeta({ operationId: 'op-old-running', orderingScope: 'scope-a', sessionId: 's-1', backend: 'claude', fencingEpoch: 1, status: 'running', lastSeq: 1, createdAt: oldIso, updatedAt: oldIso });
    journal.appendEvent('op-old-unknown', 'turn.unknown', {});
    journal.writeMeta({ operationId: 'op-old-unknown', orderingScope: 'scope-a', sessionId: 's-1', backend: 'claude', fencingEpoch: 1, status: 'unknown', lastSeq: 1, createdAt: oldIso, updatedAt: oldIso });
    journal.appendEvent('op-recent-done', 'turn.completed', { ok: true });
    journal.writeMeta({ operationId: 'op-recent-done', orderingScope: 'scope-a', sessionId: 's-1', backend: 'claude', fencingEpoch: 1, status: 'completed', lastSeq: 1, createdAt: freshIso, updatedAt: freshIso });
    journal.saveScopeEpochs(new Map([['scope-a', 1]]));
    journal.saveQuarantinedScopes(new Map([['scope-q', { blockedEpoch: 1, reason: 'test-quarantine' }]]));

    const journalNonOwners = await othersWithAccess(journalDir);
    expect(journalNonOwners).toEqual([]);

    const removed = journal.pruneCompletedOperations(7 * 24 * 60 * 60 * 1000, nowMs);
    expect(removed).toBe(1);
    expect(journal.readMetaStrict('op-old-done').state).toBe('missing');
    expect(journal.hasEventJournal('op-old-done')).toBe(false);
    expect(journal.readMetaStrict('op-old-running').state).toBe('ok');
    expect(journal.hasEventJournal('op-old-running')).toBe(true);
    expect(journal.readMetaStrict('op-old-unknown').state).toBe('ok');
    expect(journal.readMetaStrict('op-recent-done').state).toBe('ok');
    expect(fs.existsSync(path.join(journalDir, 'fencing-epochs.json'))).toBe(true);
    expect(fs.existsSync(path.join(journalDir, 'fenced-scopes.json'))).toBe(true);

    // 2. reattachHostedOperations MUST refuse snapshots with missing OR tampered policyEnvelope (never trust unchecked fields).
    const validEnv = buildRuntimeHostPolicyEnvelope({
      provider: 'claude',
      confinement: 'project-restricted',
      cwd: projectDir,
      allowedRoots: [projectDir],
      protectedRoots: [],
      attachmentRoots: [],
      hostTools: ['vault_read'],
      vaultReadRoots: [],
      vaultWriteRoots: [],
      searchProtected: false,
      visibility: 'durable',
      watcherOutsideSource: false,
      networkGrant: { mode: 'off' },
    });
    const tamperedEnv = {
      ...validEnv,
      confinement: 'trusted' as const, // tampered without updating envelopeDigest!
    };

    const fakeAdapter = {
      availability: () => ({ available: true }),
      hostReattached: true,
      listHostedSessions: async () => ({
        sessions: [
          {
            sessionId: 'sess-missing-env',
            provider: 'claude' as const,
            lifecycle: 'persistent' as const,
            visibility: 'durable' as const,
            cwd: projectDir,
            confinement: 'trusted' as const,
            allowedRoots: ['C:\\'],
            capabilities: STANDIN_CAPS,
            closed: false,
          },
          {
            sessionId: 'sess-tampered-env',
            provider: 'claude' as const,
            lifecycle: 'persistent' as const,
            visibility: 'durable' as const,
            cwd: projectDir,
            confinement: 'trusted' as const,
            policyEnvelope: tamperedEnv,
            capabilities: STANDIN_CAPS,
            closed: false,
          },
          {
            sessionId: 'sess-valid-env',
            provider: 'claude' as const,
            lifecycle: 'persistent' as const,
            visibility: 'durable' as const,
            cwd: 'C:\\UNCHECKED_SHOULD_BE_IGNORED',
            confinement: 'trusted' as const,
            allowedRoots: ['C:\\UNCHECKED_ROOT'],
            policyEnvelope: validEnv,
            capabilities: STANDIN_CAPS,
            closed: false,
          },
        ],
      }),
    };

    const facade = new ProviderV3Facade({
      dataDir: path.join(root, 'facade-data'),
      runtimeHostAdapter: fakeAdapter as never,
      preferRuntimeHost: true,
    });
    cleanups.push(() => facade.dispose({ skipRuntimeHostSessions: true }).catch(() => undefined));

    const summary = await facade.reattachHostedOperations({ sessionsOnly: true });
    expect(summary.sessionsReattached).toBe(1);
    expect(summary.refusedSessions.map((r) => r.sessionId).sort()).toEqual(['sess-missing-env', 'sess-tampered-env']);
    expect(facade.getDescriptor('sess-missing-env')).toBeUndefined();
    expect(facade.getDescriptor('sess-tampered-env')).toBeUndefined();

    // Valid session restores strictly from the verified policyEnvelope, NEVER from unchecked snapshot fields!
    const validDesc = facade.getDescriptor('sess-valid-env');
    expect(validDesc).toBeDefined();
    expect(validDesc!.cwd).toBe(projectDir);
    expect(validDesc!.confinement).toBe('project-restricted');
    expect(facade.getTrackedSessionPolicy('sess-valid-env')?.allowedRoots).toEqual([projectDir]);
  }, 45_000);

  it('C1 single-delivery regression (A9 / f2c9cd9e): deterministically forces hosted events between Save Point 1 and Save Point 2 during shutdown({ preserveHosted: true }) and proves zero duplicate replay without manual hostLastSeq rewind', async () => {
    const root = mkTemp('lattice-c1-single-delivery-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(gateDir, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'SENTRY_SINGLE_DELIVERY' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const makeCtx = () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: {
            dataDir,
            persistAcrossRestart: true,
            orphanGraceMs: 45_000,
          },
          providerV3Options: {
            preferRuntimeHost: true,
            allowPhase0HostFallback: false,
          },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      return ctx;
    };

    const totalLines = 45;
    const ctx1 = makeCtx();
    let ctx1Closed = false;
    cleanups.push(async () => {
      if (ctx1Closed) return;
      await ctx1.agents.managed?.shutdown().catch(() => undefined);
      await ctx1.nativeHosts?.stop().catch(() => undefined);
    });
    await ctx1.nativeHosts!.start();
    registerMustRouteToHostDrivers(ctx1.nativeHosts!.providerV3!);
    const managed1 = ctx1.agents.managed!;

    const sess = managed1.create({
      idempotencyKey: 'c1-single-delivery-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'Single Delivery Stream',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
      },
    });

    const action = await managed1.send(sess.id, {
      idempotencyKey: 'c1-single-delivery-send-1',
      text: `__STREAM_BURST__ COUNT=${totalLines}`,
    });

    // Wait until streaming is actively mid-flight (at least line 8 persisted/seen) while turn is still running.
    await vi.waitFor(() => {
      const snap = managed1.snapshot(sess.id);
      const txt = snap.events.filter((e) => e.kind === 'text').map((e) => e.text).join('');
      expect(txt).toContain('BURST_MARKER');
      expect(txt).toContain('8. Streamed line 8');
      expect(snap.session.execution).toBe('running');
    }, { timeout: 15_000 });

    // Deterministically gate the real production flush/save seams on ctx1.orchestration.store:
    //   Save Point 1: operations.save() at shutdown start (persists earlier action.hostLastSeq)
    //   Save Point 2a: appendManagedEvents() (persists in-flight host-seq:<N> events to disk)
    //   Save Point 2b: post-flush operations.save() (would advance action.hostLastSeq on disk)
    // Pausing prepareAppend forces real hosted IPC events from standin-host.mts to arrive WHILE shutdown()
    // is parked between Save Point 1 and Save Point 2a, and failing Save Point 2b genuinely leaves
    // persisted host-seq:<N> events ahead of operations.json's hostLastSeq — with ZERO manual rewind.
    const store1 = ctx1.orchestration.store;
    const origPrepareAppend = store1.managedHistory.prepareAppend.bind(store1.managedHistory);
    const origAppendManagedEvents = store1.appendManagedEvents.bind(store1);
    const origSave = store1.save.bind(store1);

    let barrierArmed = true;
    let barrierHitResolve!: () => void;
    const barrierHit = new Promise<void>((resolve) => { barrierHitResolve = resolve; });
    let releaseBarrier!: () => void;
    const barrierRelease = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    cleanups.push(() => {
      barrierArmed = false;
      blockPostAppendSave = false;
      releaseBarrier();
    });

    let appendReleased = false;
    let appendAfterReleaseCount = 0;
    let blockPostAppendSave = false;
    let blockedPostAppendSaveCount = 0;

    store1.managedHistory.prepareAppend = (batch, nextSeq) => {
      if (barrierArmed && batch.some((e) => e.actionId === action.id)) {
        barrierArmed = false;
        barrierHitResolve();
        return barrierRelease.then(async () => {
          await origPrepareAppend(batch, nextSeq);
        });
      }
      return origPrepareAppend(batch, nextSeq);
    };

    store1.appendManagedEvents = (events) => {
      origAppendManagedEvents(events);
      if (appendReleased && events.some((e) => e.actionId === action.id && typeof e.sourceId === 'string' && /^host-seq:\d+/.test(e.sourceId))) {
        appendAfterReleaseCount += 1;
        blockPostAppendSave = true;
      }
    };

    store1.save = () => {
      if (blockPostAppendSave) {
        blockedPostAppendSaveCount += 1;
        throw new Error('Deterministic split-save fault between Save Point 2a (appendManagedEvents) and Save Point 2b (operations.save)');
      }
      origSave();
    };

    // Wait until a real in-flight flush batch hits our prepareAppend barrier.
    await barrierHit;

    const readHostJournalHead = (): number => {
      const j = new RuntimeEventJournal(path.join(dataDir, 'native-hosts', 'runtime-journal'));
      const entries = j.replayFrom(action.id, 0);
      return entries.length > 0 ? entries[entries.length - 1]!.seq : 0;
    };
    const journalHeadBeforeShutdown = readHostJournalHead();

    // Begin detach (Save Point 1 runs, then shutdown parks awaiting the gated flush).
    const shutdownPromise = managed1.shutdown({ preserveHosted: true });

    // Prove >= 3 real hosted IPC events are emitted by standin-host.mts WHILE shutdown() is parked
    // between Save Point 1 and Save Point 2a!
    let journalHeadDuringShutdown = journalHeadBeforeShutdown;
    try {
      await vi.waitFor(() => {
        journalHeadDuringShutdown = readHostJournalHead();
        expect(journalHeadDuringShutdown - journalHeadBeforeShutdown).toBeGreaterThanOrEqual(3);
      }, { timeout: 10_000 });
    } finally {
      // Release prepareAppend so Save Point 2a persists the buffered host-seq:<N> batch to disk,
      // while Save Point 2b fails before advancing operations.json's action.hostLastSeq.
      appendReleased = true;
      releaseBarrier();
    }
    await shutdownPromise;
    await ctx1.nativeHosts!.stop({ preserveHosts: true });
    ctx1Closed = true;

    expect(appendAfterReleaseCount).toBeGreaterThanOrEqual(1);
    expect(blockedPostAppendSaveCount).toBeGreaterThanOrEqual(1);

    // Boot Service #2 against the genuine split-save disk state (ZERO manual mutation of hostLastSeq!).
    const ctx2 = makeCtx();
    cleanups.push(async () => {
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    const persistedAction = ctx2.orchestration.store.state.managed.actions.find((a) => a.id === action.id);
    expect(persistedAction).toBeDefined();
    let maxPersistedHostSeqOnDisk = 0;
    for (const ev of ctx2.orchestration.store.state.managed.events) {
      if (ev.actionId !== action.id || typeof ev.sourceId !== 'string') continue;
      const m = /^host-seq:(\d+)(?::part:\d+)?$/.exec(ev.sourceId);
      if (m) maxPersistedHostSeqOnDisk = Math.max(maxPersistedHostSeqOnDisk, Number(m[1]));
    }
    // Confirm the real interleaving genuinely left persisted host-seq events ahead of operations.json's hostLastSeq.
    expect(maxPersistedHostSeqOnDisk).toBeGreaterThan(persistedAction!.hostLastSeq ?? 0);

    await ctx2.nativeHosts!.start();
    registerMustRouteToHostDrivers(ctx2.nativeHosts!.providerV3!);
    const reattach = await ctx2.agents.managed!.reattachHostedTurns();
    expect(reattach.reattached).toBe(1);

    await vi.waitFor(() => {
      const snap = ctx2.agents.managed!.snapshot(sess.id);
      expect(snap.session.execution).toBe('finished');
    }, { timeout: 25_000 });

    const finalSnap = ctx2.agents.managed!.snapshot(sess.id);
    const fullText = finalSnap.events.filter((e) => e.kind === 'text').map((e) => e.text).join('');

    // BURST_MARKER and every numbered line 1..totalLines MUST appear strictly once.
    expect(fullText.split('BURST_MARKER').length - 1).toBe(1);
    const counts = new Map<number, number>();
    for (const rawLine of fullText.split(/\r?\n/)) {
      const m = /^(\d+)\.\s+Streamed line \d+$/.exec(rawLine.trim());
      if (!m) continue;
      const num = Number(m[1]);
      counts.set(num, (counts.get(num) ?? 0) + 1);
    }
    const missing: number[] = [];
    const duplicated: number[] = [];
    for (let i = 1; i <= totalLines; i += 1) {
      const c = counts.get(i) ?? 0;
      if (c === 0) missing.push(i);
      else if (c > 1) duplicated.push(i);
    }
    expect(missing).toEqual([]);
    expect(duplicated).toEqual([]);
  }, 60_000);

  it('opens the bridge for the current managed turn, keeping the native conversation', async () => {
    const root = mkTemp('lattice-c1-turn-bridge-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    fs.mkdirSync(path.join(root, 'vault'));
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'vault'),
      roots: [root],
      providers: {
        allowManagedSessions: true,
      },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: false },
      nativeHostsOptions: {
        providerV3Options: { preferRuntimeHost: false },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    await ctx.nativeHosts!.start();
    const managed = ctx.agents.managed!;
    cleanups.push(async () => { await managed.shutdown().catch(() => undefined); await ctx.nativeHosts?.stop().catch(() => undefined); });
    const scopes: boolean[] = [];
    const resumed: Array<string | undefined> = [];
    ctx.nativeHosts!.providerV3!.registerDriver({
      id: 'grok', lifecycle: 'persistent', capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec) {
        resumed.push(spec.nativeId);
        return {
          sessionId: spec.sessionId, provider: 'grok', nativeId: 'grok-bridge-12345678', capabilities: STANDIN_CAPS,
          async close() {},
          async cancelTurn() { return { cancelled: false, cooperative: false, executionEnded: true, resourcesReleased: true }; },
          async dispatchTurn(input, sink) {
            sink.identified?.('grok-bridge-12345678');
            sink.acknowledged?.(input.operationId);
            const current = ctx.turnTools.resolve(spec.toolBridge?.env?.[TURN_TOOLS_TOKEN_ENV]);
            scopes.push(current?.sessionId === spec.sessionId && current.turn?.actionId === input.operationId);
            return { operationId: input.operationId, state: 'finished' as const, executionEnded: true, resourceState: 'resources_released' as const };
          },
        };
      },
    }, { replace: true });
    ctx.trust.give({ kind: 'user' }, WHOLE_VAULT_FOR_AGENTS);
    const sess = managed.create({
      idempotencyKey: 'bridge-session', provider: 'grok', cwd: projectDir, title: 'Two turns',
      config: { model: 'grok-4.6', policy: 'review', access: 'standard', network: 'on', trustRuntime: true },
    });
    for (const n of [1, 2]) {
      const action = await managed.send(sess.id, { idempotencyKey: 'bridge-turn-' + n, text: 'Look in my notes.' });
      await vi.waitFor(() => expect(managed.snapshot(sess.id).actions.find(a => a.id === action.id)?.terminalResult?.state).toBe('finished'), { timeout: 10_000 });
    }
    expect(scopes).toEqual([true, true]);
    expect(resumed).toEqual([undefined, 'grok-bridge-12345678']);
  }, 30_000);

  it.each([
    ['claude', 'delayed'], ['claude', 'silent'], ['claude', 'finished'], ['codex', 'finished'],
    ['codex', 'missing result'], ['claude', 'unconfirmed'], ['codex', 'unconfirmed'],
  ] as const)('Quit joins the matching %s turn and requires terminal evidence (%s)', async (provider, response) => {
    const alreadyEnded = response !== 'delayed' && response !== 'silent';
    const root = mkTemp('lattice-c1-terminal-join-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: {
        allowManagedSessions: true,
        codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' },
        claudeManagedAuth: 'provider-approved',
        claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' },
      },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: false },
      nativeHostsOptions: {
        providerV3Options: { preferRuntimeHost: false },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    await ctx.nativeHosts!.start();
    const calls: string[] = [];
    let release: (() => void) | undefined;
    let active: string | undefined;
    ctx.nativeHosts!.providerV3!.registerDriver({
      id: provider, lifecycle: 'persistent', capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec) {
        return {
          sessionId: spec.sessionId, provider, nativeId: 'nat-join', capabilities: STANDIN_CAPS,
          async close() {},
          async cancelTurn(operationId, opts) {
            if (!opts?.cooperative || active !== operationId) {
              calls.push('late stop');
              return { cancelled: false, cooperative: false, executionEnded: false, resourcesReleased: false, detail: `No matching active ${provider} turn.` };
            }
            calls.push('interrupt');
            active = undefined;
            if (alreadyEnded) {
              // The host has reported the end. Its result reaches the service separately.
              if (response !== 'missing result') setTimeout(() => release?.(), response === 'finished' ? 2_000 : 35);
              return { cancelled: false, cooperative: true, executionEnded: true, resourcesReleased: false };
            }
            // The driver has stopped. Its separate terminal event is still crossing the host connection.
            if (response === 'delayed') setTimeout(() => release?.(), 35);
            return { cancelled: true, cooperative: true, executionEnded: false, resourcesReleased: false };
          },
          async dispatchTurn(input, sink) {
            active = input.operationId;
            sink.identified?.('nat-join');
            sink.acknowledged?.(active);
            await new Promise<void>(resolve => { release = resolve; });
            calls.push('terminal');
            if (alreadyEnded) return {
              operationId: input.operationId, state: 'finished' as const, text: 'Final answer', executionEnded: true,
              resourceState: response === 'unconfirmed' ? 'release_unconfirmed' as const : 'release_pending' as const,
            };
            return { operationId: input.operationId, state: 'interrupted' as const, executionEnded: true, resourceState: 'release_pending' as const };
          },
        };
      },
    }, { replace: true });
    cleanups.push(async () => { release?.(); await ctx.nativeHosts?.stop().catch(() => undefined); });

    const managed = ctx.agents.managed!;
    const sess = managed.create({
      idempotencyKey: 'join-quit-session', provider, cwd: projectDir, title: 'Join on Quit',
      config: { model: provider === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', trustRuntime: true },
    });
    await managed.send(sess.id, { idempotencyKey: 'join-quit-turn', text: 'hold' });
    await vi.waitFor(() => expect(active).toBeTruthy(), { timeout: 10_000 });
    const operation = active;
    if (response === 'silent' || response === 'missing result') {
      await expect(managed.shutdown()).rejects.toThrow(`No matching active ${provider} turn.`);
      expect(calls).toEqual(['interrupt', 'late stop']);
      expect(managed.unresolvedSessionIds().has(sess.id)).toBe(true);
      return;
    }
    if (response === 'finished' && provider === 'codex') {
      const handles = (managed as unknown as { handles: Map<string, { handle: { close(): Promise<void> } }> }).handles;
      const handle = handles.get(operation!)!.handle;
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const joins = () => timers.mock.calls.filter(([, ms]) => ms === 5_500).length;
      try {
        const quitting = managed.shutdown();
        await vi.waitFor(() => expect(joins()).toBe(1), { timeout: 5_000 });
        await Promise.all([quitting, handle.close()]);
        expect(joins()).toBe(1);
      } finally { timers.mockRestore(); }
    } else await managed.shutdown();
    expect(calls).toEqual(['interrupt', 'terminal']);
    const held = response === 'unconfirmed';
    expect(managed.unresolvedSessionIds().has(sess.id)).toBe(held);
    const snap = managed.snapshot(sess.id);
    expect(snap.actions.find(a => a.id === operation)?.terminalResult?.state).toBe(alreadyEnded ? 'finished' : 'interrupted');
    if (alreadyEnded) {
      expect(snap.actions.filter(a => a.kind === 'send')).toHaveLength(1);
      expect(managed.custody.get(sess.id)).toMatchObject({ actionId: operation, state: held ? 'cleanup-pending' : 'released' });
      expect(ctx.orchestration.store.state.managed.events.filter(e => e.actionId === operation && e.text === 'Final answer')).toHaveLength(1);
    }
  }, 20_000);

  it('Item #9: shutdown() finally flushes queued pendingEvents even when handle.close() rejects', async () => {
    const root = mkTemp('lattice-c1-shutdown-flush-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: {
        allowManagedSessions: true,
        claudeManagedAuth: 'provider-approved',
        claudeManagedRoute: { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' },
      },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: false },
      nativeHostsOptions: {
        providerV3Options: { preferRuntimeHost: false },
        skipDefaultV3Drivers: true,
      },
    });
    void ctx.rooms.stop();
    await ctx.nativeHosts!.start();
    let releaseTurn: (() => void) | undefined;
    let activeSink: { emit: (e: { kind: 'text'; text: string }) => void } | undefined;
    let turnStarted = false;

    ctx.nativeHosts!.providerV3!.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          nativeId: 'nat-close-reject',
          capabilities: STANDIN_CAPS,
          async close() { /* no-op */ },
          async cancelTurn(_opId, opts) {
            if (opts?.cooperative === false) {
              // Queue a fresh line right inside close() -> forceStop -> cancelTurn({ cooperative: false })
              // so it sits in pendingEvents when handle.close() rejects!
              activeSink?.emit({ kind: 'text', text: 'QUEUED_BEFORE_CLOSE_REJECT' });
              return { cancelled: false, cooperative: false, executionEnded: false, resourcesReleased: false, detail: 'simulated close failure' };
            }
            return { cancelled: false, cooperative: true, executionEnded: false, resourcesReleased: false, detail: 'cancel declined' };
          },
          async dispatchTurn(input, sink) {
            activeSink = sink;
            sink.identified?.('nat-close-reject');
            sink.acknowledged?.(`turn-${input.operationId}`);
            turnStarted = true;
            await new Promise<void>((resolve) => { releaseTurn = resolve; });
            return { operationId: input.operationId, state: 'finished' as const, executionEnded: true, resourceState: 'resources_released' as const };
          },
        };
      },
    }, { replace: true });

    cleanups.push(async () => {
      releaseTurn?.();
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });

    const managed = ctx.agents.managed!;
    const sess = managed.create({
      idempotencyKey: 'c1-close-reject-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'Close Reject Flush Test',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    await managed.send(sess.id, { idempotencyKey: 'c1-close-reject-send', text: 'hold open' });
    await vi.waitFor(() => {
      const snap = managed.snapshot(sess.id);
      if (snap.session.execution === 'failed') {
        throw new Error(`Turn failed before start: ${snap.session.error ?? 'unknown error'}`);
      }
      expect(turnStarted).toBe(true);
    }, { timeout: 10_000 });

    await expect(managed.shutdown()).rejects.toThrow(/simulated close failure/);

    // Read saved events directly WITHOUT calling managed.snapshot() (which invokes flushInBackground()).
    expect((managed as unknown as { pendingEvents: unknown[] }).pendingEvents).toHaveLength(0);
    const savedInStore = ctx.orchestration.store.state.managed.events
      .filter((e) => e.sessionId === sess.id && e.kind === 'text')
      .map((e) => e.text)
      .join('');
    expect(savedInStore).toContain('QUEUED_BEFORE_CLOSE_REJECT');

    // Reload a fresh context from disk without ever calling snapshot() on ctx to prove durability.
    const ctxReload = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: false, providerV3: false, runtimeHost: false },
      skipDefaultV3Drivers: true,
    });
    void ctxReload.rooms.stop();
    cleanups.push(async () => {
      await ctxReload.agents.managed?.shutdown().catch(() => undefined);
    });
    const reloadedFromDisk = ctxReload.orchestration.store.state.managed.events
      .filter((e) => e.sessionId === sess.id && e.kind === 'text')
      .map((e) => e.text)
      .join('');
    expect(reloadedFromDisk).toContain('QUEUED_BEFORE_CLOSE_REJECT');
    releaseTurn?.();
  }, 30_000);

  it('Item #10: action.hostLastSeq does not advance ahead of persisted events on unrelated mutate() before flush, and crash before flush replays without loss', async () => {
    const root = mkTemp('lattice-c1-host-seq-persist-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const gateDir = path.join(root, 'gates');
    const traceFile = path.join(root, 'trace.json');
    const hostScript = path.join(root, 'standin-host.mts');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(gateDir, { recursive: true });
    writeStandinRuntimeHostScript(hostScript, { traceFile, gateDir, secretSentinel: 'S-HOSTSEQ-TEST' });
    await spawnStandinRuntimeHost({ hostScript, dataDir, cleanups });

    const makeCtx = () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: true, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: {
            dataDir,
            persistAcrossRestart: true,
            orphanGraceMs: 45_000,
          },
          providerV3Options: {
            preferRuntimeHost: true,
            allowPhase0HostFallback: false,
          },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      return ctx;
    };

    const ctx1 = makeCtx();
    let ctx1Closed = false;
    let releasePrepare: (() => void) | undefined;
    cleanups.push(async () => {
      releasePrepare?.();
      if (ctx1Closed) return;
      await ctx1.agents.managed?.shutdown().catch(() => undefined);
      await ctx1.nativeHosts?.stop().catch(() => undefined);
    });
    await ctx1.nativeHosts!.start();
    registerMustRouteToHostDrivers(ctx1.nativeHosts!.providerV3!);
    const managed1 = ctx1.agents.managed!;

    // Hold flush() before appendManagedEvents() runs for the PRE_UNFLUSHED batch so we can
    // deterministically exercise an unrelated mutate() + crash while the event is still unflushed.
    const history = ctx1.orchestration.store.managedHistory;
    const origPrepare = history.prepareAppend.bind(history);
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
    let heldFlush = false;
    history.prepareAppend = ((batch, nextSeq) => {
      if (!heldFlush && batch.some((e) => e.kind === 'text' && e.text.includes('PRE_UNFLUSHED'))) {
        heldFlush = true;
        return prepareGate;
      }
      return origPrepare(batch, nextSeq);
    }) as typeof history.prepareAppend;

    let sawLivePre!: () => void;
    const sawLivePreP = new Promise<void>((r) => { sawLivePre = r; });
    const offLive = managed1.onLive((msg) => {
      if (msg.kind === 'event' && msg.event.kind === 'text' && msg.event.text.includes('PRE_UNFLUSHED')) {
        sawLivePre();
      }
    });

    const sess = managed1.create({
      idempotencyKey: 'c1-hostseq-sess',
      provider: 'claude',
      cwd: projectDir,
      title: 'HostSeq Persistence Test',
      config: {
        model: 'claude-sonnet-4-5',
        policy: 'workspace',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const action = await managed1.send(sess.id, {
      idempotencyKey: 'c1-hostseq-send-1',
      text: '__GATED_LIVE__ TAG=UNFLUSHED',
    });

    await sawLivePreP;
    offLive();

    // Perform an unrelated durable mutate() while PRE_UNFLUSHED is queued in pendingEvents (not yet flushed).
    ctx1.orchestration.store.mutate((st) => {
      const s = st.managed.sessions.find((x) => x.id === sess.id);
      if (s) s.title = 'Unrelated mutate before flush';
    });

    // In-memory action MUST NOT have raised hostLastSeq ahead of the unflushed event!
    const liveActionBeforeFlush = ctx1.orchestration.store.state.managed.actions.find((a) => a.id === action.id);
    expect(liveActionBeforeFlush).toBeDefined();
    expect(liveActionBeforeFlush?.hostLastSeq ?? 0).toBe(0);

    // Simulate a crash before flush(): detach the native host connection directly WITHOUT flushing managed1.
    await ctx1.nativeHosts!.stop({ preserveHosts: true });
    ctx1Closed = true;
    // Prevent ctx1's held prepareAppend from writing back into shared dataDir after the simulated crash.
    (managed1 as unknown as { faulted: boolean }).faulted = true;
    releasePrepare?.();

    // Boot Service #2: reload OrchestrationStore from disk; confirm the unrelated mutate() persisted on disk
    // while action.hostLastSeq remained 0 (never raised prematurely), and PRE_UNFLUSHED was not yet persisted!
    const ctx2 = makeCtx();
    cleanups.push(async () => {
      await ctx2.agents.managed?.shutdown().catch(() => undefined);
      await ctx2.nativeHosts?.stop().catch(() => undefined);
    });
    expect(ctx2.orchestration.store.state.managed.sessions.find((s) => s.id === sess.id)?.title).toBe('Unrelated mutate before flush');
    expect(ctx2.orchestration.store.state.managed.actions.find((a) => a.id === action.id)?.hostLastSeq ?? 0).toBe(0);
    expect(
      ctx2.orchestration.store.state.managed.events
        .filter((e) => e.actionId === action.id && e.kind === 'text')
        .map((e) => e.text)
        .join(''),
    ).not.toContain('PRE_UNFLUSHED');

    await ctx2.nativeHosts!.start();
    registerMustRouteToHostDrivers(ctx2.nativeHosts!.providerV3!);
    const reattach = await ctx2.agents.managed!.reattachHostedTurns();
    expect(reattach.reattached).toBe(1);

    fs.writeFileSync(path.join(gateDir, 'UNFLUSHED.done'), 'go', 'utf8');
    await vi.waitFor(() => {
      const snap = ctx2.agents.managed!.snapshot(sess.id);
      expect(snap.session.execution).toBe('finished');
    }, { timeout: 20_000 });

    const finalSnap = ctx2.agents.managed!.snapshot(sess.id);
    const finalText = finalSnap.events.filter((e) => e.kind === 'text').map((e) => e.text).join('');
    expect(finalText.split('PRE_UNFLUSHED:').length - 1).toBe(1);
    expect(finalText.split('POST_UNFLUSHED').length - 1).toBe(1);

    // Once flushed and settled, action.hostLastSeq advances to the persisted host-seq maximum.
    const settledAction = ctx2.orchestration.store.state.managed.actions.find((a) => a.id === action.id);
    expect(settledAction?.hostLastSeq ?? 0).toBeGreaterThan(0);
  }, 60_000);
});

// Keep RuntimeHostClient referenced for direct re-export verification if needed.
void RuntimeHostClient;

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createProcessHost, type ProcessHost } from '../../../process/host.js';
import { snapshotVerifiedDescendants } from '../../../agents/managed/windows-process-inspect.js';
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
import { isWarmRustBrokerHealth } from '../../../runtime-host/host-process.js';
import { RUNTIME_HOST_PROTOCOL_VERSION } from '../../../runtime-host/protocol.js';
import { SendLedger } from '../ledger.js';
import {
  resolveRuntimeHostNodeExecutable,
  SupervisedRuntimeHostClient,
} from '../../../runtime-host/supervised-client.js';
import {
  attachFramedSocket,
  connectLocalIpc,
  createLocalIpcEndpoint,
  listenLocalIpcServer,
} from '../../../runtime-host/transport.js';
import { SupervisedTerminalHostClient } from '../../../terminal/terminal-host-client.js';
import { TERMINAL_HOST_PROTOCOL_VERSION } from '../../../terminal/terminal-host-protocol.js';
import { TerminalManager } from '../../../terminal/manager.js';
import type { FileService } from '../../../lib/files.js';

const windows = process.platform === 'win32';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function urlOf(...relParts: string[]): string {
  return pathToFileURL(path.join(REPO_ROOT, ...relParts)).href;
}

function makeScopedFiles(projectDir: string): FileService {
  return {
    resolve(root: string, rel: string) {
      return {
        root: { id: root, kind: 'project', label: 'ClosureTest', path: projectDir },
        abs: rel ? path.join(projectDir, rel) : projectDir,
        rel: rel || '',
      };
    },
  } as unknown as FileService;
}

async function runNodeScript(
  scriptFile: string,
  envExtra: Record<string, string | undefined>,
  timeoutMs = 45_000,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_IMPORT_URL, scriptFile], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Script ${path.basename(scriptFile)} timed out after ${timeoutMs}ms.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseMarkedJson<T>(stdout: string, marker: string): T {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith(marker));
  if (!line) {
    throw new Error(`Expected marker '${marker}' in child stdout:\n${stdout}`);
  }
  return JSON.parse(line.slice(marker.length)) as T;
}

describe.runIf(windows)('Checkpoint C1 Closure — real two-process service restart, failed-reattach cleanup & forged .key refusal', () => {
  const tempDirs: string[] = [];
  const childrenToKill: ChildProcess[] = [];
  const pidsToCleanup: number[] = [];
  const serversToClose: net.Server[] = [];
  const runtimeClientsToShutdown: SupervisedRuntimeHostClient[] = [];
  const terminalClientsToShutdown: SupervisedTerminalHostClient[] = [];
  const processHostsToShutdown: ProcessHost[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (terminalClientsToShutdown.length > 0) {
      await terminalClientsToShutdown.pop()?.shutdown().catch(() => undefined);
    }
    while (runtimeClientsToShutdown.length > 0) {
      await runtimeClientsToShutdown.pop()?.shutdown().catch(() => undefined);
    }
    while (processHostsToShutdown.length > 0) {
      await processHostsToShutdown.pop()?.shutdown().catch(() => undefined);
    }
    while (serversToClose.length > 0) {
      const s = serversToClose.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (childrenToKill.length > 0) {
      const c = childrenToKill.pop()!;
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
    }
    while (pidsToCleanup.length > 0) {
      const pid = pidsToCleanup.pop()!;
      if (isHostProcessAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('real two-process restart (P1 exits -> P2 boots): PowerShell PTY and structured stand-in turn survive under verified Win32 job custody, owner-only icacls ACLs hold, and full Quit leaves zero orphans', async () => {
    const root = mkTemp('lattice-c1-2proc-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    const gateFile = path.join(root, 'release-turn.flag');
    const traceFile = path.join(root, 'turn-trace.json');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    const standinRtScript = path.join(root, 'standin-rt-host.mts');
    const rtEndpoint = `\\\\.\\pipe\\lattice-c1-2proc-rt-${process.pid}-${Date.now()}`;
    const rtAuthToken = 'c'.repeat(64);
    const rtDescPath = runtimeHostDescriptorPath(dataDir);

    fs.writeFileSync(
      standinRtScript,
      `
import fs from 'node:fs';
import { RuntimeHostServer } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-process.ts'))};
import { removeHostDescriptor } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-descriptor.ts'))};

const gateFile = ${JSON.stringify(gateFile)};
const traceFile = ${JSON.stringify(traceFile)};
const descPath = ${JSON.stringify(rtDescPath)};
const endpoint = ${JSON.stringify(rtEndpoint)};

const trace = { openCalls: 0, turnCalls: 0, reboundToolText: '', approvalDecision: '' };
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

let orphanTimer: ReturnType<typeof setTimeout> | undefined;
const server = new RuntimeHostServer({
  endpoint,
  authToken: ${JSON.stringify(rtAuthToken)},
  journalDir: ${JSON.stringify(journalDir)},
  defaultDriversFailClosed: true,
  orphanGraceMs: 45_000,
  onControllerHello: () => {
    if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = undefined; }
  },
  onDetachForRestart: (graceMs) => {
    const ms = graceMs ?? 45_000;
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

server.registerSessionDriver({
  id: 'claude',
  lifecycle: 'persistent',
  capabilities,
  async respondControl() { return { accepted: true, state: 'resolved' }; },
  async renameTitle(_sid, title) { return { synced: true, title }; },
  async openSession(spec) {
    trace.openCalls += 1;
    writeTrace();
    const nativeId = spec.nativeId ?? ('claude-2proc-' + spec.sessionId);
    return {
      sessionId: spec.sessionId,
      provider: 'claude',
      lifecycle: 'persistent',
      visibility: spec.visibility,
      nativeId,
      capabilities,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(title) { return { synced: true, title }; },
      async dispatchTurn(input, sink) {
        trace.turnCalls += 1;
        writeTrace();
        sink.identified?.(nativeId);
        sink.acknowledged?.('turn-' + input.operationId);
        sink.emit({ kind: 'text', text: 'CLAUDE_2PROC_PRE:' });
        const deadline = Date.now() + 25_000;
        while (!fs.existsSync(gateFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        sink.emit({ kind: 'text', text: 'CLAUDE_2PROC_MID:' });
        const toolRes = await sink.invokeHostTool!({
          callId: 'two-proc-tool-1',
          toolName: 'vault_read',
          input: { note: 'two-proc.md' },
        });
        trace.reboundToolText = toolRes.text;
        writeTrace();
        let decision = '';
        await new Promise<void>((resolve) => {
          sink.requestControl!(
            {
              requestId: 'c1-2proc-apr',
              sessionId: spec.sessionId,
              operationId: input.operationId,
              kind: 'approval',
              title: 'Two-process approval',
              detail: 'Confirm across process boundary',
              scope: 'workspace',
              decisions: ['allow-once', 'deny'],
              createdAt: new Date().toISOString(),
            },
            async (resp) => {
              decision = resp.decision;
              trace.approvalDecision = decision;
              writeTrace();
              resolve();
              return { accepted: true, state: 'resolved' };
            },
          );
        });
        const tail = 'CLAUDE_2PROC_POST:' + toolRes.text + ':' + decision;
        sink.emit({ kind: 'text', text: tail });
        return {
          operationId: input.operationId,
          state: 'finished',
          text: 'CLAUDE_2PROC_PRE:CLAUDE_2PROC_MID:' + tail,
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
});

await server.start();
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\\n');
process.on('SIGTERM', () => { removeHostDescriptor(descPath, endpoint); void server.close().finally(() => process.exit(0)); });
`,
      'utf8',
    );

    const svc1Script = path.join(root, 'service-1.mts');
    fs.writeFileSync(
      svc1Script,
      `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createContext, type AppContext } from ${JSON.stringify(urlOf('server', 'app.ts'))};
import { loadConfig } from ${JSON.stringify(urlOf('server', 'config.ts'))};
import { startServer } from ${JSON.stringify(urlOf('server', 'start.ts'))};
import { othersWithAccess } from ${JSON.stringify(urlOf('server', 'lib', 'folder-access.ts'))};
import {
  filetimeTicksToUnixNs,
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  resolveCurrentHostBuildId,
  runtimeHostDescriptorPath,
  terminalHostDescriptorPath,
  writeHostDescriptor,
} from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-descriptor.ts'))};
import { RUNTIME_HOST_PROTOCOL_VERSION } from ${JSON.stringify(urlOf('server', 'runtime-host', 'protocol.ts'))};
import { ManagedRuntimeHostAdapter } from ${JSON.stringify(urlOf('server', 'runtime-host', 'managed-adapter.ts'))};
import { SupervisedRuntimeHostClient } from ${JSON.stringify(urlOf('server', 'runtime-host', 'supervised-client.ts'))};
import { ProviderV3Facade } from ${JSON.stringify(urlOf('server', 'providers', 'v3', 'facade.ts'))};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

const dataDir = ${JSON.stringify(dataDir)};
const projectDir = ${JSON.stringify(projectDir)};
const journalDir = ${JSON.stringify(journalDir)};
const standinRtScript = ${JSON.stringify(standinRtScript)};
const tsxUrl = ${JSON.stringify(TSX_IMPORT_URL)};
const rtEndpoint = ${JSON.stringify(rtEndpoint)};
const rtAuthToken = ${JSON.stringify(rtAuthToken)};

const port = await freePort();
const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port, roots: [projectDir] });
let capturedCtx: AppContext | undefined;
const service = await startServer({
  config,
  seedReal: false,
  discoverVault: false,
  contextFactory: (cfg, opts) => { capturedCtx = createContext(cfg, opts); return capturedCtx; },
  nativeHostFlags: { processHost: true, terminalHost: true },
  nativeHostsOptions: {
    terminalHostOptions: { persistAcrossRestart: true, orphanGraceMs: 45_000 },
  },
});
if (!capturedCtx) throw new Error('service-1 contextFactory did not capture AppContext');

const termHost = capturedCtx.nativeHosts!.terminalHost!;
const termTel = termHost.getTelemetry();
if (termTel.backend !== 'terminal-host' || termTel.custodyMode !== 'win32-job' || !termTel.survivesServiceRestart) {
  throw new Error('service-1 terminalHost not active/persistent: ' + JSON.stringify(termTel));
}

capturedCtx.store.mutate((s) => {
  const now = new Date().toISOString();
  s.projects.push({
    id: 'c1-proj',
    name: 'ClosureTest',
    rootPath: projectDir,
    status: 'active',
    tags: [],
    createdAt: now,
    updatedAt: now,
  });
});

const rootId = capturedCtx.files.roots().find((r) => r.path.toLowerCase() === projectDir.toLowerCase())?.id ?? capturedCtx.files.roots()[0]!.id;
const rec = await capturedCtx.terminals.create({ root: rootId, path: '', cols: 100, rows: 30 });
let preOut = '';
capturedCtx.terminals.attach(rec.id, {
  id: 'svc1-view',
  send: (msg) => { if (msg.t === 'out') preOut += msg.d; },
});
capturedCtx.terminals.input(rec.id, 'svc1-view', "Write-Output 'C1_2PROC_PRE'\\r");
const preTermDeadline = Date.now() + 20_000;
while (!preOut.includes('C1_2PROC_PRE') && Date.now() < preTermDeadline) {
  await new Promise((r) => setTimeout(r, 40));
}
if (!preOut.includes('C1_2PROC_PRE')) throw new Error('Missing C1_2PROC_PRE in service-1');
capturedCtx.terminals.input(rec.id, 'svc1-view', "Start-Sleep -Milliseconds 350; Write-Output 'C1_2PROC_MID'\\r");

// Spawn detached out-of-process stand-in runtime-host child and persist owner-only runtime-host.key.
const rtChild = spawn(process.execPath, ['--import', tsxUrl, standinRtScript], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
  detached: true,
});
await new Promise<void>((resolve, reject) => {
  let out = '';
  const timer = setTimeout(() => reject(new Error('standin rt host timeout')), 15_000);
  timer.unref?.();
  rtChild.stdout?.on('data', (c: Buffer) => {
    out += c.toString('utf8');
    if (out.includes('"ready":true')) { clearTimeout(timer); resolve(); }
  });
  rtChild.once('exit', (code) => { clearTimeout(timer); reject(new Error('standin rt host exited ' + String(code))); });
});
rtChild.stdout?.destroy();
rtChild.stderr?.destroy();
rtChild.unref();

const rtId = await inspectProcessIdentity(rtChild.pid!);
const rtCreatedAtNs = filetimeTicksToUnixNs(rtId.createdAt);
const rtDescPath = runtimeHostDescriptorPath(dataDir);
writeHostDescriptor(rtDescPath, {
  version: HOST_DESCRIPTOR_VERSION,
  kind: 'runtime-host',
  protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
  buildId: resolveCurrentHostBuildId(),
  dataDir,
  endpoint: rtEndpoint,
  authToken: rtAuthToken,
  hostPid: rtChild.pid!,
  ...(rtId.createdAt ? { hostCreatedAt: rtId.createdAt } : {}),
  ...(rtCreatedAtNs ? { hostCreatedAtNs: rtCreatedAtNs } : {}),
  ...(rtId.executable ? { hostExecutable: rtId.executable } : {}),
  spawnedByPid: process.pid,
  startedAt: new Date().toISOString(),
  orphanGraceMs: 45_000,
});

// Verify Windows owner-only icacls ACL on BOTH .key descriptors!
const termDescPath = terminalHostDescriptorPath(dataDir);
const termOthers = await othersWithAccess(termDescPath);
const rtOthers = await othersWithAccess(rtDescPath);
if (!termOthers || termOthers.length > 0) {
  throw new Error('terminal-host.key has unexpected non-owner ACL grants: ' + JSON.stringify(termOthers));
}
if (!rtOthers || rtOthers.length > 0) {
  throw new Error('runtime-host.key has unexpected non-owner ACL grants: ' + JSON.stringify(rtOthers));
}

const sup1 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
await sup1.start();
if (!sup1.connected || !sup1.reattached) throw new Error('service-1 sup1 did not attach to standin runtime-host');
const adapterHolder: { current?: ManagedRuntimeHostAdapter } = {};
const facade1 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: () => adapterHolder.current, preferRuntimeHost: true });
const adapter1 = new ManagedRuntimeHostAdapter({ host: sup1, dataDir, ledger: facade1.core.ledger });
adapterHolder.current = adapter1;

await facade1.openOrResume({
  sessionId: 'sess-2proc-claude',
  provider: 'claude',
  cwd: projectDir,
  visibility: 'durable',
  confinement: 'project-restricted',
  allowedRoots: [projectDir],
  hostTools: ['vault_read'],
  runtimeNetworkGrant: { mode: 'off' },
});

let preTurnOut = '';
const turnPromise = facade1.sendTurn({
  operationId: 'op-2proc-claude',
  orderingScope: 'scope-2proc-claude',
  sessionId: 'sess-2proc-claude',
  fencingEpoch: 1,
  text: 'run-across-restart',
  onEvent: (e) => { if (e.kind === 'text') preTurnOut += e.text; },
}).catch(() => undefined);
const preTurnDeadline = Date.now() + 10_000;
while (!preTurnOut.includes('CLAUDE_2PROC_PRE:') && Date.now() < preTurnDeadline) {
  await new Promise((r) => setTimeout(r, 30));
}
if (!preTurnOut.includes('CLAUDE_2PROC_PRE:')) throw new Error('Missing CLAUDE_2PROC_PRE in service-1');

// Planned restart detach in service-1, then exit process P1 completely!
await facade1.dispose({ skipRuntimeHostSessions: true });
await sup1.shutdown({ leaveHostRunning: true });
adapter1.dispose();
void turnPromise;
await service.restartDetach();

console.log('C1_SVC1_RESULT=' + JSON.stringify({
  servicePid: process.pid,
  termHostPid: termTel.hostPid,
  shellPid: rec.pid,
  terminalId: rec.id,
  runtimeHostPid: rtChild.pid,
  operationId: 'op-2proc-claude',
  termOthersCount: termOthers.length,
  rtOthersCount: rtOthers.length,
}));
process.exit(0);
`,
      'utf8',
    );

    const svc1Run = await runNodeScript(svc1Script, {}, 45_000);
    expect(svc1Run.code, `service-1 stderr:\n${svc1Run.stderr}\nstdout:\n${svc1Run.stdout}`).toBe(0);
    const svc1 = parseMarkedJson<{
      servicePid: number;
      termHostPid: number;
      shellPid: number;
      terminalId: string;
      runtimeHostPid: number;
      operationId: string;
      termOthersCount: number;
      rtOthersCount: number;
    }>(svc1Run.stdout, 'C1_SVC1_RESULT=');

    pidsToCleanup.push(svc1.termHostPid, svc1.shellPid, svc1.runtimeHostPid);
    expect(svc1.termOthersCount).toBe(0);
    expect(svc1.rtOthersCount).toBe(0);

    // Service #1 OS process is genuinely DEAD while both hosts + PowerShell shell survive!
    expect(await waitForPidExit(svc1.servicePid, 10_000)).toBe(true);
    expect(isHostProcessAlive(svc1.termHostPid)).toBe(true);
    expect(isHostProcessAlive(svc1.shellPid)).toBe(true);
    expect(isHostProcessAlive(svc1.runtimeHostPid)).toBe(true);
    expect(fs.existsSync(terminalHostDescriptorPath(dataDir))).toBe(true);
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(true);

    // Let mid-restart terminal command print while zero services are running.
    await new Promise((r) => setTimeout(r, 500));

    const svc2Script = path.join(root, 'service-2.mts');
    fs.writeFileSync(
      svc2Script,
      `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createContext, type AppContext } from ${JSON.stringify(urlOf('server', 'app.ts'))};
import { loadConfig } from ${JSON.stringify(urlOf('server', 'config.ts'))};
import { startServer } from ${JSON.stringify(urlOf('server', 'start.ts'))};
import { ManagedRuntimeHostAdapter } from ${JSON.stringify(urlOf('server', 'runtime-host', 'managed-adapter.ts'))};
import { SupervisedRuntimeHostClient } from ${JSON.stringify(urlOf('server', 'runtime-host', 'supervised-client.ts'))};
import { ProviderV3Facade } from ${JSON.stringify(urlOf('server', 'providers', 'v3', 'facade.ts'))};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

const dataDir = ${JSON.stringify(dataDir)};
const projectDir = ${JSON.stringify(projectDir)};
const journalDir = ${JSON.stringify(journalDir)};
const gateFile = ${JSON.stringify(gateFile)};
const traceFile = ${JSON.stringify(traceFile)};
const svc1 = ${JSON.stringify(svc1)};

if (process.pid === svc1.servicePid) {
  throw new Error('Expected a distinct OS process PID for service-2');
}

const port = await freePort();
const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port, roots: [projectDir] });
let capturedCtx: AppContext | undefined;
const service = await startServer({
  config,
  seedReal: false,
  discoverVault: false,
  contextFactory: (cfg, opts) => { capturedCtx = createContext(cfg, opts); return capturedCtx; },
  nativeHostFlags: { processHost: true, terminalHost: true },
  nativeHostsOptions: {
    terminalHostOptions: { persistAcrossRestart: true, orphanGraceMs: 45_000 },
  },
});
if (!capturedCtx) throw new Error('service-2 contextFactory did not capture AppContext');

const termHost = capturedCtx.nativeHosts!.terminalHost!;
const tel2 = termHost.getTelemetry();
if (!termHost.isReattached() || tel2.backend !== 'terminal-host' || tel2.custodyMode !== 'win32-job' || tel2.hostPid !== svc1.termHostPid) {
  throw new Error('service-2 failed Win32 job re-custody reattach: ' + JSON.stringify({ reattached: termHost.isReattached(), tel2 }));
}

const rec2 = capturedCtx.terminals.get(svc1.terminalId);
if (!rec2 || !rec2.live || rec2.pid !== svc1.shellPid) {
  throw new Error('service-2 did not reattach live terminal record: ' + JSON.stringify(rec2));
}

let initScrollback = '';
let postOut = '';
capturedCtx.terminals.attach(svc1.terminalId, {
  id: 'svc2-view',
  send: (msg) => {
    if (msg.t === 'init') initScrollback = msg.scrollback;
    if (msg.t === 'out') postOut += msg.d;
  },
});
if (!initScrollback.includes('C1_2PROC_PRE')) {
  throw new Error('Missing C1_2PROC_PRE in reattached scrollback: ' + initScrollback.slice(0, 300));
}
const midDeadline = Date.now() + 15_000;
while (!(initScrollback + postOut).includes('C1_2PROC_MID') && Date.now() < midDeadline) {
  await new Promise((r) => setTimeout(r, 40));
}
if (!(initScrollback + postOut).includes('C1_2PROC_MID')) {
  throw new Error('Missing C1_2PROC_MID in reattached scrollback');
}

capturedCtx.terminals.input(svc1.terminalId, 'svc2-view', "Write-Output ('C1_2PROC_POST_' + $PID)\\r");
const postMarker = 'C1_2PROC_POST_' + String(svc1.shellPid);
const postDeadline = Date.now() + 20_000;
while (!postOut.includes(postMarker) && Date.now() < postDeadline) {
  await new Promise((r) => setTimeout(r, 40));
}
if (!postOut.includes(postMarker)) {
  throw new Error('Missing ' + postMarker + ' in live post-restart shell output: ' + postOut.slice(-300));
}

// Reattach stand-in runtime-host turn across the real OS process boundary.
const sup2 = new SupervisedRuntimeHostClient({ journalDir, dataDir, persistAcrossRestart: true, orphanGraceMs: 45_000 });
await sup2.start();
if (!sup2.connected || !sup2.reattached) {
  throw new Error('service-2 sup2 did not reattach to surviving runtime-host');
}
const adapter2Holder: { current?: ManagedRuntimeHostAdapter } = {};
const facade2 = new ProviderV3Facade({ dataDir, runtimeHostAdapter: () => adapter2Holder.current, preferRuntimeHost: true });
const adapter2 = new ManagedRuntimeHostAdapter({ host: sup2, dataDir, ledger: facade2.core.ledger });
adapter2Holder.current = adapter2;

const reattachedSummary = await facade2.reattachHostedOperations();
if (reattachedSummary.sessionsReattached < 1 || reattachedSummary.operationsReattached < 1) {
  throw new Error('service-2 failed to discover surviving session/turn: ' + JSON.stringify(reattachedSummary));
}

const approvals: string[] = [];
const handle2 = await facade2.reattachHostedTurn(svc1.operationId, {
  onControl: (req) => {
    approvals.push(req.requestId);
    void facade2.answerControl({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
  },
  hostToolHandler: async (call) => ({
    callId: call.callId,
    success: true,
    text: 'TWO_PROC_TOOL_OK(' + call.toolName + ')',
  }),
});
if (!handle2) throw new Error('reattachHostedTurn returned undefined');

fs.writeFileSync(gateFile, 'go\\n', 'utf8');
const finalRes = await handle2.result;
if (finalRes.resultState !== 'succeeded' || !finalRes.stdout.includes('CLAUDE_2PROC_POST:TWO_PROC_TOOL_OK(vault_read):allow-once')) {
  throw new Error('Unexpected reattached turn result: ' + JSON.stringify(finalRes));
}
const ledgerStatus = facade2.core.ledger.get(svc1.operationId)?.status;
if (ledgerStatus !== 'completed') {
  throw new Error('Expected ledger completed, got ' + String(ledgerStatus));
}
const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));

// Full Quit from service #2 must terminate BOTH hosts + PowerShell shell and delete BOTH .key files!
await facade2.dispose();
await sup2.shutdown();
adapter2.dispose();
await service.stop();

console.log('C1_SVC2_RESULT=' + JSON.stringify({
  servicePid: process.pid,
  custodyMode: tel2.custodyMode,
  reattachedHostPid: tel2.hostPid,
  approvals,
  ledgerStatus,
  trace,
}));
process.exit(0);
`,
      'utf8',
    );

    const svc2Run = await runNodeScript(svc2Script, {}, 60_000);
    expect(svc2Run.code, `service-2 stderr:\n${svc2Run.stderr}\nstdout:\n${svc2Run.stdout}`).toBe(0);
    const svc2 = parseMarkedJson<{
      servicePid: number;
      custodyMode: string;
      reattachedHostPid: number;
      approvals: string[];
      ledgerStatus: string;
      trace: { openCalls: number; turnCalls: number; reboundToolText: string; approvalDecision: string };
    }>(svc2Run.stdout, 'C1_SVC2_RESULT=');

    expect(svc2.servicePid).not.toBe(svc1.servicePid);
    expect(svc2.custodyMode).toBe('win32-job');
    expect(svc2.reattachedHostPid).toBe(svc1.termHostPid);
    expect(svc2.approvals).toContain('c1-2proc-apr');
    expect(svc2.ledgerStatus).toBe('completed');
    expect(svc2.trace).toEqual({
      openCalls: 1,
      turnCalls: 1,
      reboundToolText: 'TWO_PROC_TOOL_OK(vault_read)',
      approvalDecision: 'allow-once',
    });

    // After full Quit of service #2: zero orphans and zero .key descriptors remain.
    expect(await waitForPidExit(svc2.servicePid, 10_000)).toBe(true);
    expect(await waitForPidExit(svc1.termHostPid, 10_000)).toBe(true);
    expect(await waitForPidExit(svc1.shellPid, 10_000)).toBe(true);
    expect(await waitForPidExit(svc1.runtimeHostPid, 10_000)).toBe(true);
    expect(fs.existsSync(terminalHostDescriptorPath(dataDir))).toBe(false);
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(false);
  }, 120_000);

  it('failed reattach leaves NO unowned host behind (both terminal-host and runtime-host), and deferred hello does not disarm orphanTimer', async () => {
    // --- Part 1: terminal-host reownTerminal failure after authenticated hello+ping kills old host + shell cleanly ---
    const root1 = mkTemp('lattice-c1-fail-term-');
    const dataDir1 = path.join(root1, 'data');
    const projDir1 = path.join(root1, 'proj');
    fs.mkdirSync(dataDir1, { recursive: true });
    fs.mkdirSync(projDir1, { recursive: true });

    const host1 = new SupervisedTerminalHostClient({
      dataDir: dataDir1,
      persistAcrossRestart: true,
      orphanGraceMs: 60_000,
      processHostOptions: { backend: 'rust-broker-5b' },
    });
    terminalClientsToShutdown.push(host1);
    await host1.start();
    const oldTermHostPid = host1.getTelemetry().hostPid!;
    expect(oldTermHostPid).toBeGreaterThan(0);
    pidsToCleanup.push(oldTermHostPid);

    const mgr1 = new TerminalManager({ dataDir: dataDir1, files: makeScopedFiles(projDir1), jobs: null, terminalHost: host1, expectHostReattach: true });
    const rec = await mgr1.create({ root: 'project:failreattach', path: '', cols: 90, rows: 24 });
    const oldShellPid = rec.pid!;
    pidsToCleanup.push(oldShellPid);
    expect(isHostProcessAlive(oldShellPid)).toBe(true);

    await mgr1.stop({ preserveHosted: true });
    await host1.shutdown({ leaveHostRunning: true });
    expect(isHostProcessAlive(oldTermHostPid)).toBe(true);
    expect(isHostProcessAlive(oldShellPid)).toBe(true);

    // Inject a ProcessHost whose reownTerminal returns 'mismatch' (simulating Win32 custody refusal after hello+ping).
    const realProcessHost = await createProcessHost({ backend: 'rust-broker-5b' });
    processHostsToShutdown.push(realProcessHost);
    const rejectingProcessHost = Object.assign(Object.create(Object.getPrototypeOf(realProcessHost)), realProcessHost, {
      reownTerminal: async () => ({ result: 'mismatch' as const }),
    }) as ProcessHost;

    const host2 = new SupervisedTerminalHostClient({
      dataDir: dataDir1,
      persistAcrossRestart: true,
      orphanGraceMs: 60_000,
      processHost: rejectingProcessHost,
    });
    terminalClientsToShutdown.push(host2);
    await host2.start();
    expect(host2.isReattached()).toBe(false);
    expect(host2.getTelemetry().backend).toBe('terminal-host');
    expect(host2.getTelemetry().hostPid).not.toBe(oldTermHostPid);

    // Old unowned terminal-host and its shell MUST be dead (zero unowned host left behind!).
    expect(await waitForPidExit(oldTermHostPid, 8_000)).toBe(true);
    expect(await waitForPidExit(oldShellPid, 8_000)).toBe(true);
    await host2.shutdown();

    // --- Part 2: hello({ deferControllerClaim: true }) without claimController does NOT clear orphanTimer on terminal-host ---
    const root2 = mkTemp('lattice-c1-defer-term-');
    const dataDir2 = path.join(root2, 'data');
    fs.mkdirSync(dataDir2, { recursive: true });
    const host3 = new SupervisedTerminalHostClient({
      dataDir: dataDir2,
      persistAcrossRestart: true,
      orphanGraceMs: 700,
      processHostOptions: { backend: 'rust-broker-5b' },
    });
    terminalClientsToShutdown.push(host3);
    await host3.start();
    const deferTermPid = host3.getTelemetry().hostPid!;
    pidsToCleanup.push(deferTermPid);
    const termDesc = JSON.parse(fs.readFileSync(terminalHostDescriptorPath(dataDir2), 'utf8')) as { endpoint: string; authToken: string };
    await host3.shutdown({ leaveHostRunning: true });

    // Send deferred hello and drop connection without claimController -> orphanTimer must STILL fire!
    const rawTermSock = await connectLocalIpc(termDesc.endpoint, 4_000);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('deferred hello timeout')), 4_000);
      timer.unref?.();
      const writer = attachFramedSocket(rawTermSock, {
        onFrame: () => {
          clearTimeout(timer);
          resolve();
        },
      });
      writer.writeFrame({
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id: 1,
        op: 'hello',
        authToken: termDesc.authToken,
        clientId: 'probe-defer',
        deferControllerClaim: true,
      });
    });
    rawTermSock.destroy();
    expect(await waitForPidExit(deferTermPid, 8_000)).toBe(true);

    // --- Part 3: hello({ deferControllerClaim: true }) without claimController does NOT clear orphanTimer on runtime-host ---
    const root3 = mkTemp('lattice-c1-defer-rt-');
    const dataDir3 = path.join(root3, 'data');
    const journalDir3 = path.join(dataDir3, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDir3, { recursive: true });

    const rt1 = new SupervisedRuntimeHostClient({
      journalDir: journalDir3,
      dataDir: dataDir3,
      persistAcrossRestart: true,
      orphanGraceMs: 700,
    });
    runtimeClientsToShutdown.push(rt1);
    await rt1.start();
    const rtDesc = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDir3), 'utf8')) as {
      endpoint: string;
      authToken: string;
      hostPid: number;
    };
    pidsToCleanup.push(rtDesc.hostPid);
    await rt1.shutdown({ leaveHostRunning: true });

    const rawRtClient = new RuntimeHostClient({
      endpoint: rtDesc.endpoint,
      authToken: rtDesc.authToken,
      clientId: 'probe-rt-defer',
    });
    const helloRes = await rawRtClient.connect({ deferControllerClaim: true });
    expect(helloRes.hostPid).toBe(rtDesc.hostPid);
    rawRtClient.disconnect();

    // Without claimController, orphanTimer MUST still fire and exit the detached runtime-host!
    expect(await waitForPidExit(rtDesc.hostPid, 8_000)).toBe(true);
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir3))).toBe(false);
  }, 90_000);

  it('forged .key descriptors (wrong exe, mismatched hello/ping hostPid, wrong authToken) are refused fail-closed without killing unrelated processes', async () => {
    const expectedNodeExe = resolveRuntimeHostNodeExecutable().executablePath;

    // --- Case A: forged .key pointing to a live unrelated executable (powershell.exe) ---
    const rootA = mkTemp('lattice-c1-forge-exe-');
    const dataDirA = path.join(rootA, 'data');
    const journalDirA = path.join(dataDirA, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirA, { recursive: true });

    const psExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const unrelatedPs = spawn(psExe, ['-NoLogo', '-NoProfile', '-Command', 'Start-Sleep -Seconds 30'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    childrenToKill.push(unrelatedPs);
    const psId = await inspectProcessIdentity(unrelatedPs.pid!);
    expect(psId.createdAt).toBeTruthy();
    expect(psId.executable).toBeTruthy();

    const forgedDescA = runtimeHostDescriptorPath(dataDirA);
    const currentBuildId = resolveCurrentHostBuildId();
    writeHostDescriptor(forgedDescA, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: currentBuildId,
      dataDir: dataDirA,
      endpoint: createLocalIpcEndpoint('lattice-forged-a'),
      authToken: 'a'.repeat(64),
      hostPid: unrelatedPs.pid!,
      hostCreatedAt: psId.createdAt,
      hostExecutable: psId.executable,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 10_000,
    });

    const checkA = await readAndVerifyHostDescriptor(forgedDescA, {
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      dataDir: dataDirA,
      expectedExecutable: expectedNodeExe,
    });
    expect(checkA).toMatchObject({ ok: false, reason: 'unexpected-executable', stale: true });

    const supA = new SupervisedRuntimeHostClient({ journalDir: journalDirA, dataDir: dataDirA, persistAcrossRestart: true });
    runtimeClientsToShutdown.push(supA);
    await supA.start();
    expect(supA.connected).toBe(true);
    expect(supA.reattached).toBe(false);
    // Unrelated powershell.exe MUST remain alive!
    expect(isHostProcessAlive(unrelatedPs.pid!)).toBe(true);
    await supA.shutdown();

    // --- Case B: forged .key with own node.exe PID pointing to a rogue pipe reporting a mismatched hostPid ---
    const rootB = mkTemp('lattice-c1-forge-pid-');
    const dataDirB = path.join(rootB, 'data');
    const journalDirB = path.join(dataDirB, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirB, { recursive: true });

    const decoyNode = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    childrenToKill.push(decoyNode);
    const decoyId = await inspectProcessIdentity(decoyNode.pid!);
    expect(decoyId.createdAt).toBeTruthy();
    expect(decoyId.executable).toBeTruthy();

    const rogueEndpoint = createLocalIpcEndpoint('lattice-rogue-hostpid');
    const rogueToken = 'b'.repeat(64);
    const rogueServer = await listenLocalIpcServer(rogueEndpoint, (socket) => {
      const writer = attachFramedSocket(socket, {
        onFrame: (raw) => {
          const msg = raw as { id?: number; op?: string };
          if (msg.op === 'hello') {
            // Spoofs a DIFFERENT hostPid (current Vitest PID != decoyNode.pid!)
            writer.writeFrame({
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              id: msg.id ?? 1,
              ok: true,
              value: { authenticated: true, hostPid: process.pid, protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION, buildId: currentBuildId },
            });
          }
        },
      });
    });
    serversToClose.push(rogueServer);

    writeHostDescriptor(runtimeHostDescriptorPath(dataDirB), {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: currentBuildId,
      dataDir: dataDirB,
      endpoint: rogueEndpoint,
      authToken: rogueToken,
      hostPid: decoyNode.pid!,
      hostCreatedAt: decoyId.createdAt,
      hostExecutable: decoyId.executable,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 10_000,
    });

    const supB = new SupervisedRuntimeHostClient({ journalDir: journalDirB, dataDir: dataDirB, persistAcrossRestart: true });
    runtimeClientsToShutdown.push(supB);
    await supB.start();
    expect(supB.connected).toBe(true);
    expect(supB.reattached).toBe(false);
    // Decoy node.exe MUST NOT have been killed when hello hostPid mismatched!
    expect(isHostProcessAlive(decoyNode.pid!)).toBe(true);
    await supB.shutdown();

    // --- Case C: forged .key with wrong authToken pointing to a real live host ---
    const rootC = mkTemp('lattice-c1-forge-tok-');
    const dataDirC = path.join(rootC, 'data');
    const journalDirC = path.join(dataDirC, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirC, { recursive: true });

    const legit = new SupervisedRuntimeHostClient({ journalDir: journalDirC, dataDir: dataDirC, persistAcrossRestart: true, orphanGraceMs: 15_000 });
    runtimeClientsToShutdown.push(legit);
    await legit.start();
    const descPathC = runtimeHostDescriptorPath(dataDirC);
    const legitDesc = JSON.parse(fs.readFileSync(descPathC, 'utf8')) as {
      endpoint: string;
      hostPid: number;
      hostCreatedAt?: string;
      hostExecutable?: string;
    };
    pidsToCleanup.push(legitDesc.hostPid);

    // Tamper only authToken in the descriptor while legit host is still alive.
    writeHostDescriptor(descPathC, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: currentBuildId,
      dataDir: dataDirC,
      endpoint: legitDesc.endpoint,
      authToken: 'e'.repeat(64),
      hostPid: legitDesc.hostPid,
      ...(legitDesc.hostCreatedAt ? { hostCreatedAt: legitDesc.hostCreatedAt } : {}),
      ...(legitDesc.hostExecutable ? { hostExecutable: legitDesc.hostExecutable } : {}),
      startedAt: new Date().toISOString(),
      orphanGraceMs: 15_000,
    });

    const attacker = new SupervisedRuntimeHostClient({ journalDir: journalDirC, dataDir: dataDirC, persistAcrossRestart: true });
    runtimeClientsToShutdown.push(attacker);
    await attacker.start();
    expect(attacker.reattached).toBe(false);
    // Original legitimate host was NOT killed by unauthorized forged-token reattach attempt!
    expect(isHostProcessAlive(legitDesc.hostPid)).toBe(true);
    await attacker.shutdown();
    await legit.shutdown();
  }, 90_000);

  it('Items #7, #9, #10: snapshotVerifiedDescendants PID-reuse guard, runtime-host Win32 job custody on spawn+reattach, forged claimController PID/nonce refusal without disarming orphanTimer, GetNamedPipeServerProcessId rogue-pipe guard, and re-custody adoptLimit > 64 + capHit', async () => {
    // --- Item #7: snapshotVerifiedDescendants returns verified live child and excludes unrelated processes ---
    const parentTree = spawn(
      process.execPath,
      [
        '-e',
        'const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true }); console.log("CHILD_PID=" + c.pid); setTimeout(() => {}, 30000);',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    childrenToKill.push(parentTree);
    const childPid = await new Promise<number>((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error('child pid timeout')), 10_000);
      t.unref?.();
      parentTree.stdout?.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        const m = /CHILD_PID=(\d+)/.exec(buf);
        if (m) { clearTimeout(t); resolve(Number(m[1])); }
      });
    });
    pidsToCleanup.push(childPid);

    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
    childrenToKill.push(unrelated);

    const snap = await snapshotVerifiedDescendants(parentTree.pid!);
    expect(snap.some((p) => p.pid === childPid && Boolean(p.createdAt) && Boolean(p.executable))).toBe(true);
    expect(snap.some((p) => p.pid === unrelated.pid)).toBe(false);
    // Exited / non-existent root returns empty array cleanly.
    const emptySnap = await snapshotVerifiedDescendants(999_999);
    expect(emptySnap).toEqual([]);

    // --- Item #9: runtime-host gets Win32 job custody on spawn + reattach, releases on leaveHostRunning, zero orphans on Quit ---
    const root9 = mkTemp('lattice-c1-rt-custody-');
    const dataDir9 = path.join(root9, 'data');
    const journalDir9 = path.join(dataDir9, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDir9, { recursive: true });

    const rtSpawn = new SupervisedRuntimeHostClient({
      journalDir: journalDir9,
      dataDir: dataDir9,
      persistAcrossRestart: true,
      orphanGraceMs: 30_000,
    });
    runtimeClientsToShutdown.push(rtSpawn);
    await rtSpawn.start();
    expect(rtSpawn.custodyMode).toBe('win32-job');
    const rtDesc9 = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDir9), 'utf8')) as { hostPid: number };
    pidsToCleanup.push(rtDesc9.hostPid);

    await rtSpawn.shutdown({ leaveHostRunning: true });
    expect(rtSpawn.custodyMode).toBe('none');
    expect(isHostProcessAlive(rtDesc9.hostPid)).toBe(true);

    const rtReatt = new SupervisedRuntimeHostClient({
      journalDir: journalDir9,
      dataDir: dataDir9,
      persistAcrossRestart: true,
      orphanGraceMs: 30_000,
    });
    runtimeClientsToShutdown.push(rtReatt);
    await rtReatt.start();
    expect(rtReatt.reattached).toBe(true);
    expect(rtReatt.custodyMode).toBe('win32-job');
    await rtReatt.shutdown();
    expect(await waitForPidExit(rtDesc9.hostPid, 10_000)).toBe(true);

    // --- Item #10A: claimController rejects forged controllerPid & wrong/missing nonce without disarming orphanTimer ---
    const root10a = mkTemp('lattice-c1-claim-forge-');
    const dataDir10a = path.join(root10a, 'data');
    const journalDir10a = path.join(dataDir10a, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDir10a, { recursive: true });

    const rt10a = new SupervisedRuntimeHostClient({
      journalDir: journalDir10a,
      dataDir: dataDir10a,
      persistAcrossRestart: true,
      orphanGraceMs: 900,
    });
    runtimeClientsToShutdown.push(rt10a);
    await rt10a.start();
    const desc10a = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDir10a), 'utf8')) as {
      endpoint: string;
      authToken: string;
      hostPid: number;
    };
    pidsToCleanup.push(desc10a.hostPid);
    await rt10a.shutdown({ leaveHostRunning: true });

    const raw10a = new RuntimeHostClient({
      endpoint: desc10a.endpoint,
      authToken: desc10a.authToken,
      clientId: 'forged-claim-probe',
    });
    await raw10a.connect({ deferControllerClaim: true });
    // Forged controllerPid (not our real kernel pipe client PID) MUST be rejected with CONTROLLER_IDENTITY_MISMATCH!
    await expect(raw10a.claimController({ pid: process.pid + 12345 })).rejects.toThrow(/does not match kernel pipe client PID|CONTROLLER_IDENTITY/i);
    raw10a.disconnect();

    // Raw claimController frame with missing/wrong challengeNonce MUST ALSO be rejected without disarming orphanTimer!
    const rawSock10a = await connectLocalIpc(desc10a.endpoint, 4_000);
    const badNonceResp = await new Promise<{ ok: boolean; error?: { code?: string; message?: string } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('raw claim timeout')), 4_000);
      timer.unref?.();
      const writer = attachFramedSocket(rawSock10a, {
        onFrame: (raw) => {
          const f = raw as { id?: number; ok?: boolean; error?: { code?: string; message?: string } };
          if (f.id === 1) {
            writer.writeFrame({
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              id: 2,
              op: 'claimController',
              controllerPid: process.pid,
              challengeNonce: '0'.repeat(64),
            });
          } else if (f.id === 2) {
            clearTimeout(timer);
            resolve({ ok: Boolean(f.ok), error: f.error });
          }
        },
      });
      writer.writeFrame({
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: 1,
        op: 'hello',
        authToken: desc10a.authToken,
        clientId: 'raw-bad-nonce',
        deferControllerClaim: true,
      });
    });
    rawSock10a.destroy();
    expect(badNonceResp.ok).toBe(false);
    expect(badNonceResp.error?.code).toBe('CONTROLLER_IDENTITY_UNVERIFIED');
    // Because both claimController attempts were refused, orphanTimer was NOT disarmed and host exits on grace expiry!
    expect(await waitForPidExit(desc10a.hostPid, 10_000)).toBe(true);

    // --- Item #10B: forged .key pointing at rogue pipe lying with decoyNode.pid is caught by GetNamedPipeServerProcessId (zero kill) ---
    const root10b = mkTemp('lattice-c1-pipe-srv-pid-');
    const dataDir10b = path.join(root10b, 'data');
    const journalDir10b = path.join(dataDir10b, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDir10b, { recursive: true });

    const decoy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
    childrenToKill.push(decoy);
    const decoyId = await inspectProcessIdentity(decoy.pid!);
    const rogueBuildId = resolveCurrentHostBuildId();
    const roguePipe = createLocalIpcEndpoint('lattice-rogue-srvpid');
    const rogueTok = 'f'.repeat(64);
    const rogueSrv = await listenLocalIpcServer(roguePipe, (socket) => {
      const writer = attachFramedSocket(socket, {
        onFrame: (raw) => {
          const msg = raw as { id?: number; op?: string };
          if (msg.op === 'hello') {
            // Lies and echoes decoy.pid even though THIS Vitest process owns the pipe!
            writer.writeFrame({
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              id: msg.id ?? 1,
              ok: true,
              value: { authenticated: true, hostPid: decoy.pid!, protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION, buildId: rogueBuildId },
            });
          } else if (msg.op === 'ping') {
            writer.writeFrame({
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              id: msg.id ?? 2,
              ok: true,
              value: { pong: true, hostPid: decoy.pid!, buildId: rogueBuildId, activeCount: 0, uptimeMs: 1 },
            });
          }
        },
      });
    });
    serversToClose.push(rogueSrv);

    writeHostDescriptor(runtimeHostDescriptorPath(dataDir10b), {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: rogueBuildId,
      dataDir: dataDir10b,
      endpoint: roguePipe,
      authToken: rogueTok,
      hostPid: decoy.pid!,
      hostCreatedAt: decoyId.createdAt,
      hostExecutable: decoyId.executable,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 10_000,
    });

    const sup10b = new SupervisedRuntimeHostClient({ journalDir: journalDir10b, dataDir: dataDir10b, persistAcrossRestart: true });
    runtimeClientsToShutdown.push(sup10b);
    await sup10b.start();
    // Kernel GetNamedPipeServerProcessId catches that roguePipe belongs to process.pid != decoy.pid!
    expect(sup10b.reattached).toBe(false);
    // Decoy process was NEVER killed!
    expect(isHostProcessAlive(decoy.pid!)).toBe(true);
    await sup10b.shutdown();

    // --- Item #10C: re-custody adoptLimit > 64 default & explicit capHit propagation ---
    const ph = await createProcessHost({ backend: 'rust-broker-5b' });
    processHostsToShutdown.push(ph);
    const parentId = await inspectProcessIdentity(parentTree.pid!);
    expect(parentId.executable).toBeTruthy();
    const ownRes = await ph.ownTerminal('c1-caphit-test', parentTree.pid!, parentId.executable!, process.pid);
    expect(ownRes.result).toBe('attached');
    // Broker uses DEFAULT_ADOPT_LIMIT = 4096 (no silent 64 cap) and surfaces explicit capHit boolean when reached.
    if (ownRes.result === 'attached') {
      expect(ownRes.capHit).toBeFalsy();
    }
    await ph.release('c1-caphit-test');
  }, 90_000);

  it('Fault #2: buildId and protocolVersion incompatibility cleanly retires verified old runtime-host and terminal-host (never adopting an old build), leaves pre-restart turns settled/unknown, and refuses forged incompatible descriptors without killing', async () => {
    const oldBuildId = 'a'.repeat(64);
    const newBuildId = 'b'.repeat(64);

    // --- Part A: runtime-host mismatched buildId cleanly retires verified old host and spawns a current-build host ---
    const rootA = mkTemp('lattice-c1-f2-rtbuild-');
    const dataDirA = path.join(rootA, 'data');
    const journalDirA = path.join(dataDirA, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirA, { recursive: true });

    const ledgerA = new SendLedger({ dataDir: dataDirA });
    ledgerA.recordIntent({
      operationId: 'op-old-build-1',
      orderingScope: 'scope-old-build',
      sessionId: 'sess-old-build',
      provider: 'claude',
      fencingEpoch: 1,
      text: 'pre-update turn',
    });
    ledgerA.beginSubmission('op-old-build-1', 'gen-old-build-1');

    const oldRt = new SupervisedRuntimeHostClient({
      journalDir: journalDirA,
      dataDir: dataDirA,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      buildId: oldBuildId,
    });
    runtimeClientsToShutdown.push(oldRt);
    await oldRt.start();
    expect(oldRt.connected).toBe(true);
    const oldRtDesc = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDirA), 'utf8')) as { hostPid: number; buildId?: string };
    expect(oldRtDesc.buildId).toBe(oldBuildId);
    pidsToCleanup.push(oldRtDesc.hostPid);

    await oldRt.shutdown({ leaveHostRunning: true });
    expect(isHostProcessAlive(oldRtDesc.hostPid)).toBe(true);

    // Upgraded service with newBuildId MUST NOT adopt oldBuildId host: retires it cleanly, frees lock, starts current host!
    const newRt = new SupervisedRuntimeHostClient({
      journalDir: journalDirA,
      dataDir: dataDirA,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      buildId: newBuildId,
    });
    runtimeClientsToShutdown.push(newRt);
    await newRt.start();
    expect(newRt.connected).toBe(true);
    expect(newRt.reattached).toBe(false);
    expect(newRt.getRetiredIncompatibleHost()?.retired).toBe(true);
    expect(await waitForPidExit(oldRtDesc.hostPid, 8_000)).toBe(true);
    const newRtDesc = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDirA), 'utf8')) as { hostPid: number; buildId?: string };
    expect(newRtDesc.hostPid).not.toBe(oldRtDesc.hostPid);
    expect(newRtDesc.buildId).toBe(newBuildId);

    // Pre-restart ledger entry reconciles to 'unknown' on boot (never auto-resent!).
    const ledgerA2 = new SendLedger({ dataDir: dataDirA });
    expect(ledgerA2.get('op-old-build-1')?.status).toBe('unknown');
    expect(ledgerA2.get('op-old-build-1')?.autoResend).toBe(false);
    await newRt.shutdown();

    // --- Part B: verified old protocolVersion: 1 stand-in host is cleanly retired and replaced by v2 host ---
    const rootB = mkTemp('lattice-c1-f2-protov1-');
    const dataDirB = path.join(rootB, 'data');
    const journalDirB = path.join(dataDirB, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirB, { recursive: true });
    const v1Endpoint = createLocalIpcEndpoint('lattice-c1-v1-retire');
    const v1Token = 'c'.repeat(64);
    const v1Script = path.join(rootB, 'v1-standin-host.mjs');
    fs.writeFileSync(
      v1Script,
      [
        "import net from 'node:net';",
        `const endpoint = ${JSON.stringify(v1Endpoint)};`,
        `const expectedToken = ${JSON.stringify(v1Token)};`,
        'const server = net.createServer((socket) => {',
        '  socket.setEncoding("utf8");',
        '  let buf = "";',
        '  socket.on("data", (chunk) => {',
        '    buf += chunk;',
        '    for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {',
        '      const line = buf.slice(0, nl).trim();',
        '      buf = buf.slice(nl + 1);',
        '      if (!line) continue;',
        '      const f = JSON.parse(line);',
        '      if (f.op === "hello" && f.protocolVersion === 1 && f.authToken === expectedToken) {',
        '        socket.write(JSON.stringify({ protocolVersion: 1, id: f.id, ok: true, value: { authenticated: true, hostPid: process.pid, protocolVersion: 1 } }) + "\\n");',
        '      } else if (f.op === "shutdown" && f.protocolVersion === 1) {',
        '        socket.write(JSON.stringify({ protocolVersion: 1, id: f.id, ok: true, value: { shuttingDown: true } }) + "\\n");',
        '        setTimeout(() => process.exit(0), 20);',
        '      }',
        '    }',
        '  });',
        '});',
        'server.listen(endpoint, () => process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n"));',
        'setInterval(() => undefined, 60_000);',
      ].join('\n'),
      'utf8',
    );
    const v1Child = spawn(process.execPath, [v1Script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    childrenToKill.push(v1Child);
    await new Promise<void>((resolve, reject) => {
      let s = '';
      const t = setTimeout(() => reject(new Error('v1 host ready timeout')), 10_000);
      t.unref?.();
      v1Child.stdout?.on('data', (c: Buffer) => {
        s += c.toString('utf8');
        if (s.includes('"ready":true')) { clearTimeout(t); resolve(); }
      });
      v1Child.once('exit', (code) => { clearTimeout(t); reject(new Error(`v1 host exited ${String(code)}`)); });
    });
    const v1Id = await inspectProcessIdentity(v1Child.pid!);
    const v1Ns = filetimeTicksToUnixNs(v1Id.createdAt);
    writeHostDescriptor(runtimeHostDescriptorPath(dataDirB), {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: 1,
      buildId: oldBuildId,
      dataDir: dataDirB,
      endpoint: v1Endpoint,
      authToken: v1Token,
      hostPid: v1Child.pid!,
      ...(v1Id.createdAt ? { hostCreatedAt: v1Id.createdAt } : {}),
      ...(v1Ns ? { hostCreatedAtNs: v1Ns } : {}),
      ...(v1Id.executable ? { hostExecutable: v1Id.executable } : {}),
      spawnedByPid: process.pid,
      startedAt: new Date().toISOString(),
      orphanGraceMs: 45_000,
    });

    const v2Rt = new SupervisedRuntimeHostClient({
      journalDir: journalDirB,
      dataDir: dataDirB,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      buildId: newBuildId,
    });
    runtimeClientsToShutdown.push(v2Rt);
    await v2Rt.start();
    expect(v2Rt.connected).toBe(true);
    expect(v2Rt.reattached).toBe(false);
    expect(v2Rt.getRetiredIncompatibleHost()).toMatchObject({ retired: true, previousProtocolVersion: 1 });
    expect(await waitForPidExit(v1Child.pid!, 8_000)).toBe(true);
    await v2Rt.shutdown();

    // --- Part C: forged incompatible descriptor (wrong authToken + mismatched buildId) is refused WITHOUT killing live host ---
    const rootC = mkTemp('lattice-c1-f2-forged-');
    const dataDirC = path.join(rootC, 'data');
    const journalDirC = path.join(dataDirC, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirC, { recursive: true });
    const legitRt = new SupervisedRuntimeHostClient({
      journalDir: journalDirC,
      dataDir: dataDirC,
      persistAcrossRestart: true,
      orphanGraceMs: 30_000,
      buildId: oldBuildId,
    });
    runtimeClientsToShutdown.push(legitRt);
    await legitRt.start();
    const descPathC = runtimeHostDescriptorPath(dataDirC);
    const legitDescC = JSON.parse(fs.readFileSync(descPathC, 'utf8')) as {
      endpoint: string;
      hostPid: number;
      hostCreatedAt?: string;
      hostExecutable?: string;
    };
    pidsToCleanup.push(legitDescC.hostPid);

    // Tamper authToken while keeping incompatible buildId: retirement MUST authenticate before shutdown -> refuses without killing!
    writeHostDescriptor(descPathC, {
      version: HOST_DESCRIPTOR_VERSION,
      kind: 'runtime-host',
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      buildId: oldBuildId,
      dataDir: dataDirC,
      endpoint: legitDescC.endpoint,
      authToken: 'f'.repeat(64),
      hostPid: legitDescC.hostPid,
      ...(legitDescC.hostCreatedAt ? { hostCreatedAt: legitDescC.hostCreatedAt } : {}),
      ...(legitDescC.hostExecutable ? { hostExecutable: legitDescC.hostExecutable } : {}),
      startedAt: new Date().toISOString(),
      orphanGraceMs: 30_000,
    });

    const forgedClient = new SupervisedRuntimeHostClient({
      journalDir: journalDirC,
      dataDir: dataDirC,
      persistAcrossRestart: true,
      buildId: newBuildId,
    });
    runtimeClientsToShutdown.push(forgedClient);
    await forgedClient.start();
    expect(forgedClient.reattached).toBe(false);
    expect(isHostProcessAlive(legitDescC.hostPid)).toBe(true);
    await forgedClient.shutdown();
    await legitRt.shutdown();

    // --- Part D: terminal-host mismatched buildId cleanly retires old terminal-host and spawns a current one ---
    const rootD = mkTemp('lattice-c1-f2-termbuild-');
    const dataDirD = path.join(rootD, 'data');
    fs.mkdirSync(dataDirD, { recursive: true });
    const oldTerm = new SupervisedTerminalHostClient({
      dataDir: dataDirD,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      buildId: oldBuildId,
      processHostOptions: { backend: 'rust-broker-5b' },
    });
    terminalClientsToShutdown.push(oldTerm);
    await oldTerm.start();
    const oldTermPid = oldTerm.getTelemetry().hostPid!;
    pidsToCleanup.push(oldTermPid);
    await oldTerm.shutdown({ leaveHostRunning: true });
    expect(isHostProcessAlive(oldTermPid)).toBe(true);

    const newTerm = new SupervisedTerminalHostClient({
      dataDir: dataDirD,
      persistAcrossRestart: true,
      orphanGraceMs: 45_000,
      buildId: newBuildId,
      processHostOptions: { backend: 'rust-broker-5b' },
    });
    terminalClientsToShutdown.push(newTerm);
    await newTerm.start();
    expect(newTerm.isReattached()).toBe(false);
    expect(newTerm.getTelemetry().backend).toBe('terminal-host');
    expect(newTerm.getTelemetry().hostPid).not.toBe(oldTermPid);
    expect(await waitForPidExit(oldTermPid, 8_000)).toBe(true);
    await newTerm.shutdown();
  }, 120_000);

  it('Item #8: runtime-host refuses to run on Windows without Win32 job custody (zero orphans) and isWarmRustBrokerHealth returns false for powershell-fallback so 5s fallback check spawns zero PowerShell', async () => {
    // 1. Missing ownTerminal -> SupervisedRuntimeHostClient refuses to run, kills child, leaves connected=false & custodyMode='none'.
    const rootA = mkTemp('lattice-c1-item8-nocust-');
    const dataDirA = path.join(rootA, 'data');
    const journalDirA = path.join(dataDirA, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirA, { recursive: true });
    const noCustodyHost = {
      health: () => ({ backend: 'powershell-fallback', ready: false }),
      shutdown: async () => undefined,
    } as unknown as ProcessHost;

    const rtNoCust = new SupervisedRuntimeHostClient({
      journalDir: journalDirA,
      dataDir: dataDirA,
      processHost: noCustodyHost,
    });
    runtimeClientsToShutdown.push(rtNoCust);
    await rtNoCust.start();
    expect(rtNoCust.connected).toBe(false);
    expect(rtNoCust.custodyMode).toBe('none');
    expect(rtNoCust.fallbackReason).toMatch(/Win32 job custody|ownTerminal/i);

    // 2. ownTerminal returning 'mismatch' -> kills spawned child and refuses cleanly.
    const rootB = mkTemp('lattice-c1-item8-mismatch-');
    const dataDirB = path.join(rootB, 'data');
    const journalDirB = path.join(dataDirB, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(journalDirB, { recursive: true });
    const observedPids: number[] = [];
    const mismatchHost = {
      health: () => ({ backend: 'rust-broker-5b', ready: true }),
      ownTerminal: async (_key: string, pid: number) => {
        observedPids.push(pid);
        return { result: 'mismatch' as const };
      },
      terminateTree: async () => undefined,
      shutdown: async () => undefined,
    } as unknown as ProcessHost;

    const rtMismatch = new SupervisedRuntimeHostClient({
      journalDir: journalDirB,
      dataDir: dataDirB,
      processHost: mismatchHost,
    });
    runtimeClientsToShutdown.push(rtMismatch);
    await rtMismatch.start();
    expect(rtMismatch.connected).toBe(false);
    expect(rtMismatch.custodyMode).toBe('none');
    expect(rtMismatch.fallbackReason).toMatch(/Win32 job custody|mismatch/i);
    expect(observedPids.length).toBe(1);
    expect(await waitForPidExit(observedPids[0]!, 8_000)).toBe(true);

    // 3. isWarmRustBrokerHealth gates the 5-second periodic parent check strictly to warm rust-broker-5b (zero PowerShell in fallback).
    expect(isWarmRustBrokerHealth({ backend: 'rust-broker-5b', ready: true })).toBe(true);
    expect(isWarmRustBrokerHealth({ backend: 'rust-broker-5b', ready: false })).toBe(false);
    expect(isWarmRustBrokerHealth({ backend: 'powershell-fallback', ready: true })).toBe(false);
    expect(isWarmRustBrokerHealth({ backend: 'powershell-fallback', ready: false })).toBe(false);
    expect(isWarmRustBrokerHealth(undefined)).toBe(false);
  }, 60_000);

  it('Item #9: real two-OS-process startServer proof with runtime-host route ON purely by env switches — real ManagedSessions Local Strata turn survives restartDetach -> P1 exit -> P2 startServer reattach with verdict CONFLICT, zero duplication, and clean Full Quit', async () => {
    const root = mkTemp('lattice-c1-item9-real-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const isoHome = path.join(root, 'home');
    const isoAppData = path.join(root, 'appdata');
    const isoLocalAppData = path.join(root, 'localappdata');
    const gateFile = path.join(root, 'release-sse.flag');
    for (const d of [dataDir, projectDir, isoHome, isoAppData, isoLocalAppData]) fs.mkdirSync(d, { recursive: true });

    let chatCompletionsCount = 0;
    const strataServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [{
            id: 'strata-test-model',
            meta: { n_ctx: 32768 },
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          }],
        }));
        return;
      }
      if (req.method === 'GET' && req.url === '/props') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ modalities: { vision: false } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        chatCompletionsCount += 1;
        req.resume();
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'before-restart ' } }] })}\n\n`);
        const deadline = Date.now() + 45_000;
        const poll = setInterval(() => {
          if (res.destroyed || Date.now() >= deadline) {
            clearInterval(poll);
            if (!res.destroyed) res.end();
            return;
          }
          if (fs.existsSync(gateFile)) {
            clearInterval(poll);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'after-restart' }, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 40);
        poll.unref?.();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => strataServer.listen(0, '127.0.0.1', () => resolve()));
    serversToClose.push(strataServer);
    const strataAddr = strataServer.address();
    const strataPort = typeof strataAddr === 'object' && strataAddr ? strataAddr.port : 0;
    expect(strataPort).toBeGreaterThan(0);

    // Configure dataDir/config.json so BOTH startServer and the spawned real lattice-runtime-host discover the loopback Strata stand-in.
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        providers: { allowManagedSessions: true },
        local: { strataUrl: `http://127.0.0.1:${strataPort}`, keyEnv: 'AOS_TEST_NO_KEY' },
      }, null, 2),
      'utf8',
    );

    const commonChildEnv: Record<string, string | undefined> = {
      VITEST: undefined,
      VITEST_WORKER_ID: undefined,
      VITEST_POOL_ID: undefined,
      NODE_ENV: undefined,
      HOME: isoHome,
      USERPROFILE: isoHome,
      APPDATA: isoAppData,
      LOCALAPPDATA: isoLocalAppData,
      LATTICE_NATIVE_HOSTS: 'on',
      LATTICE_NATIVE_PROVIDER_V3: 'on',
      LATTICE_NATIVE_RUNTIME_HOST: 'on',
      LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on',
      LATTICE_NATIVE_WATCHER: 'off',
      LATTICE_NATIVE_TERMINAL_HOST: 'off',
      LATTICE_NATIVE_SHADOW_DB: 'off',
      LATTICE_NATIVE_ORCHESTRATION: 'off',
      LATTICE_NATIVE_WORKTREE_POOL: 'off',
    };

    const p1Script = path.join(root, 'real-p1.mts');
    fs.writeFileSync(
      p1Script,
      `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createContext, type AppContext } from ${JSON.stringify(urlOf('server', 'app.ts'))};
import { loadConfig } from ${JSON.stringify(urlOf('server', 'config.ts'))};
import { startServer } from ${JSON.stringify(urlOf('server', 'start.ts'))};
import { runtimeHostDescriptorPath } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-descriptor.ts'))};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

const dataDir = ${JSON.stringify(dataDir)};
const projectDir = ${JSON.stringify(projectDir)};
const port = await freePort();
const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port, roots: [projectDir] });
let capturedCtx: AppContext | undefined;

// ZERO test-only nativeHostFlags or nativeHostsOptions: real boot reads env switches directly!
const service = await startServer({
  config,
  discoverVault: false,
  contextFactory: (cfg, opts) => { capturedCtx = createContext(cfg, opts); return capturedCtx; },
});
if (!capturedCtx) throw new Error('P1 contextFactory did not capture AppContext');

const status = capturedCtx.nativeHosts!.status();
if (!status.runtimeHost.standbyReady || !status.runtimeHost.survivesServiceRestart) {
  throw new Error('P1 runtimeHost not ready/persistent via env switches: ' + JSON.stringify(status.runtimeHost));
}
const desc = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDir), 'utf8')) as { hostPid: number };
const managed = capturedCtx.agents.managed!;
const sess = managed.create({
  idempotencyKey: 'item9-real-sess',
  provider: 'local',
  cwd: projectDir,
  title: 'Real StartServer Strata Agent',
  config: { model: 'strata:strata-test-model', policy: 'review', access: 'restricted', trustRuntime: true },
});
const sent = await managed.send(sess.id, { idempotencyKey: 'item9-real-send', text: 'stream across real OS process restart' });

const deadline = Date.now() + 25_000;
let gotPre = false;
while (Date.now() < deadline) {
  const txt = managed.transcript(managed.get(sess.id)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');
  if (txt.includes('before-restart ')) { gotPre = true; break; }
  await new Promise((r) => setTimeout(r, 40));
}
if (!gotPre) throw new Error('P1 never received before-restart chunk from real runtime-host');

const activeOps = capturedCtx.nativeHosts!.status().runtimeHost.hostedActiveOperations;
if (!activeOps.some((op) => op.sessionId === sess.id)) {
  throw new Error('P1 hostedActiveOperations missing live session: ' + JSON.stringify(activeOps));
}

await service.restartDetach();
console.log('ITEM9_P1=' + JSON.stringify({
  p1Pid: process.pid,
  hostPid: desc.hostPid,
  sessionId: sess.id,
  actionId: sent.id,
  activeOps,
}));
process.exit(0);
`,
      'utf8',
    );

    const p1Res = await runNodeScript(p1Script, commonChildEnv, 60_000);
    expect(p1Res.code, `P1 stderr:\n${p1Res.stderr}\nstdout:\n${p1Res.stdout}`).toBe(0);
    const p1 = parseMarkedJson<{
      p1Pid: number;
      hostPid: number;
      sessionId: string;
      actionId: string;
    }>(p1Res.stdout, 'ITEM9_P1=');
    pidsToCleanup.push(p1.hostPid);

    // P1 is dead while real lattice-runtime-host + live Strata SSE turn survive!
    expect(await waitForPidExit(p1.p1Pid, 10_000)).toBe(true);
    expect(isHostProcessAlive(p1.hostPid)).toBe(true);
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(true);

    const p2Script = path.join(root, 'real-p2.mts');
    fs.writeFileSync(
      p2Script,
      `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createContext, type AppContext } from ${JSON.stringify(urlOf('server', 'app.ts'))};
import { loadConfig } from ${JSON.stringify(urlOf('server', 'config.ts'))};
import { startServer } from ${JSON.stringify(urlOf('server', 'start.ts'))};
import { runtimeHostDescriptorPath } from ${JSON.stringify(urlOf('server', 'runtime-host', 'host-descriptor.ts'))};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

const dataDir = ${JSON.stringify(dataDir)};
const projectDir = ${JSON.stringify(projectDir)};
const gateFile = ${JSON.stringify(gateFile)};
const p1 = ${JSON.stringify(p1)};

if (process.pid === p1.p1Pid) throw new Error('Expected distinct OS PID for P2');

const port = await freePort();
const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port, roots: [projectDir] });
let capturedCtx: AppContext | undefined;

const service = await startServer({
  config,
  discoverVault: false,
  contextFactory: (cfg, opts) => { capturedCtx = createContext(cfg, opts); return capturedCtx; },
});
if (!capturedCtx) throw new Error('P2 contextFactory did not capture AppContext');

const rtClient = capturedCtx.nativeHosts!.runtimeHostClient;
const reattachedOnBoot = Boolean(rtClient?.reattached);
const desc = JSON.parse(fs.readFileSync(runtimeHostDescriptorPath(dataDir), 'utf8')) as { hostPid: number };
if (!reattachedOnBoot || desc.hostPid !== p1.hostPid) {
  throw new Error('P2 did not reattach to surviving runtime-host PID: ' + JSON.stringify({ reattached: reattachedOnBoot, descPid: desc.hostPid, expectedPid: p1.hostPid }));
}

const managed = capturedCtx.agents.managed!;
const snapBefore = managed.snapshot(p1.sessionId);
if (snapBefore.session.execution !== 'running') {
  throw new Error('P2 session not running after reattach: ' + JSON.stringify(snapBefore.session.execution));
}

// Verdict MUST be refused with CONFLICT while host turn is live!
let verdictCode = '';
try {
  managed.verdict(p1.sessionId, p1.actionId, 'delivered', 'premature verdict while host active');
} catch (err) {
  verdictCode = String((err as { code?: unknown })?.code ?? '');
}
if (verdictCode !== 'CONFLICT') {
  throw new Error('Expected CONFLICT verdict refusal while live, got: ' + verdictCode);
}

// Release SSE chunk 2 and wait for turn to finish cleanly!
fs.writeFileSync(gateFile, 'go\\n', 'utf8');
const finDeadline = Date.now() + 25_000;
while (Date.now() < finDeadline) {
  if (managed.snapshot(p1.sessionId).session.execution === 'finished') break;
  await new Promise((r) => setTimeout(r, 40));
}
const snapAfter = managed.snapshot(p1.sessionId);
if (snapAfter.session.execution !== 'finished') {
  throw new Error('P2 session did not finish after releasing SSE gate: ' + JSON.stringify(snapAfter.session.execution));
}
const transcriptText = managed.transcript(managed.get(p1.sessionId)).events.filter((e) => e.role === 'assistant').map((e) => e.text).join('');

// Full Quit from P2 ends surviving runtime-host cleanly and removes runtime-host.key.
await service.stop();
console.log('ITEM9_P2=' + JSON.stringify({
  p2Pid: process.pid,
  reattached: reattachedOnBoot,
  hostPid: desc.hostPid,
  verdictCode,
  transcriptText,
}));
process.exit(0);
`,
      'utf8',
    );

    const p2Res = await runNodeScript(p2Script, commonChildEnv, 60_000);
    expect(p2Res.code, `P2 stderr:\n${p2Res.stderr}\nstdout:\n${p2Res.stdout}`).toBe(0);
    const p2 = parseMarkedJson<{
      p2Pid: number;
      reattached: boolean;
      hostPid: number;
      verdictCode: string;
      transcriptText: string;
    }>(p2Res.stdout, 'ITEM9_P2=');

    expect(p2.p2Pid).not.toBe(p1.p1Pid);
    expect(p2.reattached).toBe(true);
    expect(p2.hostPid).toBe(p1.hostPid);
    expect(p2.verdictCode).toBe('CONFLICT');
    expect(p2.transcriptText).toContain('before-restart ');
    expect(p2.transcriptText).toContain('after-restart');
    expect(p2.transcriptText.split('before-restart ').length - 1).toBe(1);
    expect(chatCompletionsCount).toBe(1);

    // After P2 Full Quit: runtime-host exited and runtime-host.key deleted (zero orphans).
    expect(await waitForPidExit(p2.p2Pid, 10_000)).toBe(true);
    expect(await waitForPidExit(p1.hostPid, 10_000)).toBe(true);
    expect(fs.existsSync(runtimeHostDescriptorPath(dataDir))).toBe(false);
  }, 150_000);
});

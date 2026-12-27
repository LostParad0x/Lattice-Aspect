import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import {
  LIVE_LOCAL_ENDPOINTS_FILE,
  readLiveLocalEndpointsFile,
  removeLiveLocalEndpointsFile,
  writeLiveLocalEndpointsFile,
  type LocalEndpointConfig,
} from '../../../local/endpoints.js';
import { LaunchProfiles } from '../../../local/profiles.js';
import { profileEndpointId } from '../../../../shared/local-profiles.js';
import { LOCAL_PREFIX } from '../../../agents/managed/local-client.js';
import { ManagedSessions, type ProviderV3StampedAction } from '../../../agents/managed/service.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { resolveHostProviderDriverOptions } from '../../../runtime-host/host-process.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import { ProviderV3Facade } from '../facade.js';
import { createLocalStrataDriver } from '../drivers/local-driver.js';
import { registerDefaultV3Drivers } from '../index.js';
import type { ManagedConfig } from '../../../../shared/unified.js';

const SHARED_MODEL = 'strata-shared-27b';
const KEY_ENV_A = 'TEST_STRATA_KEY_A';
const KEY_ENV_B = 'TEST_STRATA_KEY_B';
const SECRET_A = 'sk-bc6-secret-alpha-never-leak-9911';
const SECRET_B = 'sk-bc6-secret-beta-never-leak-8822';

interface RecordedHttpHit {
  readonly method: string;
  readonly url: string;
  readonly authorization?: string;
  readonly body?: Record<string, unknown>;
}

interface DisposableStrataServer {
  readonly url: string;
  readonly port: number;
  readonly hits: RecordedHttpHit[];
  readonly chatHits: RecordedHttpHit[];
  readonly modelHits: RecordedHttpHit[];
  readonly close: () => Promise<void>;
  setMode: (mode: 'reply' | 'write-tool' | 'hold-stream') => void;
  setReplyText: (text: string) => void;
  releaseHeldStream: () => void;
  isListening: () => boolean;
}

async function startDisposableStrataServer(opts: {
  readonly label: string;
  readonly contextLength: number;
  readonly expectedBearer?: string;
  readonly replyText?: string;
}): Promise<DisposableStrataServer> {
  const hits: RecordedHttpHit[] = [];
  const chatHits: RecordedHttpHit[] = [];
  const modelHits: RecordedHttpHit[] = [];
  let mode: 'reply' | 'write-tool' | 'hold-stream' = 'reply';
  let replyText = opts.replyText ?? `REPLY_FROM_${opts.label}`;
  let heldResolvers: Array<() => void> = [];
  let listening = false;

  const readJson = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

      if (method === 'GET' && url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', label: opts.label }));
        return;
      }

      if (opts.expectedBearer && authorization !== `Bearer ${opts.expectedBearer}`) {
        const hit: RecordedHttpHit = { method, url, ...(authorization ? { authorization } : {}) };
        hits.push(hit);
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
        return;
      }

      if (method === 'GET' && url === '/v1/models') {
        const hit: RecordedHttpHit = { method, url, ...(authorization ? { authorization } : {}) };
        hits.push(hit);
        modelHits.push(hit);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [{
            id: SHARED_MODEL,
            meta: { n_ctx: opts.contextLength },
            status: { value: 'loaded' },
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          }],
        }));
        return;
      }

      if (method === 'GET' && url === '/props') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          default_generation_settings: { n_ctx: opts.contextLength },
          modalities: { vision: false },
        }));
        return;
      }

      if (method === 'POST' && url === '/v1/chat/completions') {
        const body = await readJson(req);
        const hit: RecordedHttpHit = { method, url, ...(authorization ? { authorization } : {}), body };
        hits.push(hit);
        chatHits.push(hit);

        const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: string }> : [];
        const hasToolResult = messages.some((m) => m.role === 'tool');

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        if (mode === 'write-tool' && !hasToolResult) {
          const callPayload = {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: `call_${opts.label}_1`,
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'bc6-proof.txt', content: `written-by-${opts.label}` }),
                  },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          };
          res.write(`data: ${JSON.stringify(callPayload)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (mode === 'hold-stream') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `PARTIAL_${opts.label} ` } }] })}\n\n`);
          await new Promise<void>((resolve) => {
            const onClose = () => resolve();
            res.once('close', onClose);
            req.once('aborted', onClose);
            heldResolvers.push(() => {
              res.removeListener('close', onClose);
              req.removeListener('aborted', onClose);
              resolve();
            });
          });
          if (!res.destroyed && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `DONE_${opts.label}` }, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }

        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: `${replyText} (ctx=${opts.contextLength})` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 42, completion_tokens: 12 },
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => { listening = true; resolve(); }));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    hits,
    chatHits,
    modelHits,
    setMode: (next) => { mode = next; },
    setReplyText: (next) => { replyText = next; },
    releaseHeldStream: () => {
      const pending = heldResolvers;
      heldResolvers = [];
      for (const fn of pending) fn();
    },
    isListening: () => listening && server.listening,
    close: async () => {
      const pending = heldResolvers;
      heldResolvers = [];
      for (const fn of pending) fn();
      listening = false;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function collectFilesText(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  const chunks: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try { chunks.push(fs.readFileSync(full, 'utf8')); } catch { /* ignore */ }
      }
    }
  };
  walk(dir);
  return chunks.join('\n');
}

describe('Section 72 BC-6: Local · Strata V3 session-bound endpoint resolution parity', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const prevEnvA = process.env[KEY_ENV_A];
  const prevEnvB = process.env[KEY_ENV_B];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
    if (prevEnvA === undefined) delete process.env[KEY_ENV_A]; else process.env[KEY_ENV_A] = prevEnvA;
    if (prevEnvB === undefined) delete process.env[KEY_ENV_B]; else process.env[KEY_ENV_B] = prevEnvB;
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    return dir;
  }

  it('mounted in-process production path routes non-default, live profile, default, fail-closed, route change, approval, and cancel strictly without leaking secrets or stopping servers', async () => {
    process.env[KEY_ENV_A] = SECRET_A;
    process.env[KEY_ENV_B] = SECRET_B;

    const serverA = await startDisposableStrataServer({
      label: 'SERVER_A_32K',
      contextLength: 32_768,
      expectedBearer: SECRET_A,
    });
    const serverB = await startDisposableStrataServer({
      label: 'SERVER_B_256K',
      contextLength: 262_144,
      expectedBearer: SECRET_B,
    });
    const serverProfile = await startDisposableStrataServer({
      label: 'PROFILE_FLASH_128K',
      contextLength: 131_072,
    });
    cleanups.push(() => serverA.close(), () => serverB.close(), () => serverProfile.close());

    const root = mkTemp('lattice-bc6-inproc-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const endpoints: LocalEndpointConfig[] = [
      {
        id: 'ep-a',
        label: 'Strata A 32K',
        baseUrl: serverA.url,
        healthPath: '/health',
        startTimeoutSec: 30,
        keyEnv: KEY_ENV_A,
        contextTokens: 32_768,
      },
      {
        id: 'ep-b',
        label: 'Strata B 256K DFlash',
        baseUrl: serverB.url,
        healthPath: '/health',
        startTimeoutSec: 30,
        keyEnv: KEY_ENV_B,
        contextTokens: 262_144,
      },
    ];

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
      local: {
        strataUrl: serverA.url,
        keyEnv: KEY_ENV_A,
        configured: true,
        endpoints,
      },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
    });
    cleanups.push(() => ctx.agents.managed?.shutdown());
    cleanups.push(() => ctx.nativeHosts?.stop());
    cleanups.push(() => ctx.localProfiles?.shutdown());

    ctx.store.state.projects.push({ id: 'proj-bc6', name: 'BC6 Project', rootPath: workDir, archived: false } as never);
    const managed = ctx.agents.managed!;

    // (a) Explicit non-default endpoint `ep-b` routes strictly to serverB with serverB's 262144 window and TEST_STRATA_KEY_B; 0 requests to serverA!
    const sessB = managed.create({
      idempotencyKey: 'bc6-create-b',
      provider: 'local',
      title: 'BC6 Explicit B',
      projectId: 'proj-bc6',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-b',
        policy: 'workspace',
        role: 'edit',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });
    const sendB = await managed.send(sessB.id, { idempotencyKey: 'bc6-send-b-1', text: 'Verify route B' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sessB.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    const snapB = managed.snapshot(sessB.id);
    const actionB = snapB.actions.find((a) => a.id === sendB.id) as ProviderV3StampedAction | undefined;
    expect(actionB?.handledBy).toBe('provider-v3');
    expect(serverB.chatHits).toHaveLength(1);
    expect(serverB.chatHits[0]!.authorization).toBe(`Bearer ${SECRET_B}`);
    expect(serverA.hits).toHaveLength(0);

    // Check private conversation file records bound route identity (endpointId/host/label/contextTokens) and NEVER secrets!
    const convIdB = snapB.session.binding.nativeId!;
    const convFileB = JSON.parse(fs.readFileSync(path.join(dataDir, 'local-conversations', `${convIdB}.json`), 'utf8')) as {
      turns: Array<{ actionId: string; endpointId?: string; host?: string; label?: string; contextTokens?: number }>;
    };
    const turnRecB = convFileB.turns.find((t) => t.actionId === sendB.id);
    expect(turnRecB).toMatchObject({
      endpointId: 'ep-b',
      host: `127.0.0.1:${serverB.port}`,
      label: 'Strata B 256K DFlash',
      contextTokens: 262_144,
    });

    // (b) Tool approval + streaming on non-default endpoint `ep-b`!
    serverB.setMode('write-tool');
    await managed.send(sessB.id, { idempotencyKey: 'bc6-send-b-tool', text: 'Write proof file on B' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sessB.id).requests.some((r) => r.state === 'pending')).toBe(true);
    }, { timeout: 10_000 });
    const pendingReq = managed.snapshot(sessB.id).requests.find((r) => r.state === 'pending')!;
    await managed.answer(pendingReq.id, pendingReq.binding, { decision: 'allow-once' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sessB.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(fs.readFileSync(path.join(workDir, 'bc6-proof.txt'), 'utf8')).toBe('written-by-SERVER_B_256K');
    expect(serverA.hits).toHaveLength(0);
    serverB.setMode('reply');

    // (c) Cooperative cancel / Stop on non-default endpoint `ep-b` aborts cleanly WITHOUT stopping serverB!
    serverB.setMode('hold-stream');
    await managed.send(sessB.id, { idempotencyKey: 'bc6-send-b-cancel', text: 'Stream until cancelled' });
    await vi.waitFor(() => {
      expect(serverB.chatHits.length).toBeGreaterThanOrEqual(4);
    }, { timeout: 10_000 });
    await managed.interrupt(sessB.id);
    await vi.waitFor(() => {
      expect(['interrupted', 'failed']).toContain(managed.snapshot(sessB.id).session.execution);
    }, { timeout: 10_000 });
    expect(serverB.isListening()).toBe(true);
    expect(serverA.isListening()).toBe(true);
    serverB.setMode('reply');

    // (d) Live launch-profile endpoint (`profile-<id>`) routes strictly to serverProfile, then fails closed when stopped/unhealthy!
    const linkedProfile = await ctx.localProfiles!.create({
      name: 'Flash Profile',
      backend: 'vllm',
      model: SHARED_MODEL,
      port: serverProfile.port,
      contextTokens: 131_072,
    });
    await ctx.localProfiles!.health(linkedProfile.profile.id);
    const liveProfileEpId = profileEndpointId(linkedProfile.profile.id);
    expect(ctx.localProfiles!.endpoints().some((e) => e.id === liveProfileEpId)).toBe(true);
    // Live endpoints file atomically written in dataDir with zero secrets/launchers!
    expect(fs.existsSync(path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE))).toBe(true);

    const sessProfile = managed.create({
      idempotencyKey: 'bc6-create-profile',
      provider: 'local',
      title: 'BC6 Live Profile',
      projectId: 'proj-bc6',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: liveProfileEpId,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    await managed.send(sessProfile.id, { idempotencyKey: 'bc6-send-profile-1', text: 'Ping live profile' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sessProfile.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(serverProfile.chatHits).toHaveLength(1);
    expect(serverA.hits).toHaveLength(0);

    // Stop the profile server & re-probe health -> live profile disappears and file is removed cleanly!
    const chatHitsABefore = serverA.chatHits.length;
    const chatHitsBBefore = serverB.chatHits.length;
    await serverProfile.close();
    await ctx.localProfiles!.health(linkedProfile.profile.id);
    expect(ctx.localProfiles!.endpoints()).toHaveLength(0);
    expect(fs.existsSync(path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE))).toBe(false);

    // Next turn on stopped `profile-*` MUST fail closed BEFORE any HTTP call with exact legacy message!
    const stoppedProfSend = await managed.send(sessProfile.id, { idempotencyKey: 'bc6-send-profile-stopped', text: 'Should fail closed' });
    await vi.waitFor(() => {
      const snap = managed.snapshot(sessProfile.id);
      const act = snap.actions.find((a) => a.id === stoppedProfSend.id);
      expect(act?.terminalResult?.state).toBe('failed');
    }, { timeout: 10_000 });
    const stoppedProfAct = managed.snapshot(sessProfile.id).actions.find((a) => a.id === stoppedProfSend.id);
    expect(stoppedProfAct?.error).toContain('The model this agent uses is not running. Start it from the agent\'s conversation or from Local models, then send again.');
    expect(serverA.chatHits.length).toBe(chatHitsABefore);
    expect(serverB.chatHits.length).toBe(chatHitsBBefore);

    // (e) Absent / missing explicit configured endpoint fails closed BEFORE any HTTP call (0 traffic to default serverA or serverB)!
    const sessMissing = managed.create({
      idempotencyKey: 'bc6-create-missing',
      provider: 'local',
      title: 'BC6 Missing Endpoint',
      projectId: 'proj-bc6',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-does-not-exist',
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const missingSend = await managed.send(sessMissing.id, { idempotencyKey: 'bc6-send-missing', text: 'Should never fall back' });
    await vi.waitFor(() => {
      const snap = managed.snapshot(sessMissing.id);
      const act = snap.actions.find((a) => a.id === missingSend.id);
      expect(act?.terminalResult?.state).toBe('failed');
    }, { timeout: 10_000 });
    const missingAct = managed.snapshot(sessMissing.id).actions.find((a) => a.id === missingSend.id);
    expect(missingAct?.error).toContain('The Local endpoint "ep-does-not-exist" is not in data/config.json ("local.endpoints"). Choose another in the agent\'s configuration.');
    expect(serverA.chatHits.length).toBe(chatHitsABefore);
    expect(serverB.chatHits.length).toBe(chatHitsBBefore);

    // (f) No-ID legacy behavior (`localEndpoint: undefined`) routes cleanly to the first endpoint (`serverA`) with TEST_STRATA_KEY_A!
    const sessDefault = managed.create({
      idempotencyKey: 'bc6-create-default',
      provider: 'local',
      title: 'BC6 Default First Endpoint',
      projectId: 'proj-bc6',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    await managed.send(sessDefault.id, { idempotencyKey: 'bc6-send-default-1', text: 'Use default A' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sessDefault.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(serverA.chatHits).toHaveLength(1);
    expect(serverA.chatHits[0]!.authorization).toBe(`Bearer ${SECRET_A}`);
    expect(serverB.chatHits.length).toBe(chatHitsBBefore);

    // (g) Explicit route change on `sessB` via `managed.configure()` (`ep-b` -> `ep-a`) switches cleanly on next turn without stopping serverB!
    const currentB = managed.snapshot(sessB.id).session;
    const nextConfig: ManagedConfig = { ...currentB.config, localEndpoint: 'ep-a' };
    managed.configure(sessB.id, currentB.configVersion, nextConfig);
    const switchedSend = await managed.send(sessB.id, { idempotencyKey: 'bc6-send-b-switched-to-a', text: 'Now route to A' });
    await vi.waitFor(() => {
      const snap = managed.snapshot(sessB.id);
      expect(snap.session.execution).toBe('finished');
      expect(snap.actions.some((a) => a.id === switchedSend.id && a.terminalResult?.state === 'finished')).toBe(true);
    }, { timeout: 10_000 });
    expect(serverA.chatHits).toHaveLength(2);
    expect(serverB.chatHits.length).toBe(chatHitsBBefore);
    expect(serverB.isListening()).toBe(true);
    expect(serverA.isListening()).toBe(true);

    // (h) Verify ZERO secret values leaked anywhere on disk under dataDir or in snapshots!
    const diskDump = collectFilesText(dataDir);
    expect(diskDump).not.toContain(SECRET_A);
    expect(diskDump).not.toContain(SECRET_B);
    const snapDump = JSON.stringify([managed.snapshot(sessB.id), managed.snapshot(sessDefault.id), managed.snapshot(sessProfile.id)]);
    expect(snapDump).not.toContain(SECRET_A);
    expect(snapDump).not.toContain(SECRET_B);
  }, 30_000);

  it('real out-of-process RuntimeHost routes non-default + live profile endpoints, fails closed, survives real host restart, switches route cleanly, and never leaks secrets', async () => {
    process.env[KEY_ENV_A] = SECRET_A;
    process.env[KEY_ENV_B] = SECRET_B;

    const serverA = await startDisposableStrataServer({
      label: 'HOST_A_32K',
      contextLength: 32_768,
      expectedBearer: SECRET_A,
    });
    const serverB = await startDisposableStrataServer({
      label: 'HOST_B_256K',
      contextLength: 262_144,
      expectedBearer: SECRET_B,
    });
    const serverProfile = await startDisposableStrataServer({
      label: 'HOST_PROFILE_FLASH',
      contextLength: 131_072,
    });
    cleanups.push(() => serverA.close(), () => serverB.close(), () => serverProfile.close());

    const root = mkTemp('lattice-bc6-host-');
    const dataDir = path.join(root, 'data');
    const journalDir = path.join(dataDir, 'runtime-host');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const configuredEndpoints: LocalEndpointConfig[] = [
      {
        id: 'ep-a',
        label: 'Host Strata A 32K',
        baseUrl: serverA.url,
        healthPath: '/health',
        startTimeoutSec: 30,
        keyEnv: KEY_ENV_A,
        contextTokens: 32_768,
      },
      {
        id: 'ep-b',
        label: 'Host Strata B 256K DFlash',
        baseUrl: serverB.url,
        healthPath: '/health',
        startTimeoutSec: 30,
        keyEnv: KEY_ENV_B,
        contextTokens: 262_144,
      },
    ];
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        version: 1,
        providers: { allowManagedSessions: true },
        local: {
          strataUrl: serverA.url,
          keyEnv: KEY_ENV_A,
          endpoints: configuredEndpoints,
        },
      }, null, 2),
      'utf8',
    );

    // Also verify LaunchProfiles writes `<dataDir>/local-live-endpoints.json` and host merges it with configured-wins-on-collision!
    const liveProfiles = new LaunchProfiles({ dataDir });
    cleanups.push(() => liveProfiles.shutdown());
    const prof = await liveProfiles.create({
      name: 'Host Flash Profile',
      backend: 'vllm',
      model: SHARED_MODEL,
      port: serverProfile.port,
      contextTokens: 131_072,
    });
    await liveProfiles.health(prof.profile.id);
    const liveProfileId = profileEndpointId(prof.profile.id);
    expect(fs.existsSync(path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE))).toBe(true);

    // Helper to spawn a REAL out-of-process lattice-runtime-host child and bind a ProviderV3Facade to it.
    const startHostedStack = async () => {
      const hostClient = new SupervisedRuntimeHostClient({
        journalDir,
        dataDir,
        backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
      });
      await hostClient.start();
      const adapter = new ManagedRuntimeHostAdapter({ host: hostClient, dataDir });
      const facade = new ProviderV3Facade({
        dataDir,
        preferRuntimeHost: true,
        runtimeHostAdapter: () => adapter,
      });
      // Register fallback local drivers too, while preferRuntimeHost routes all turns to the real out-of-process RuntimeHost!
      const hostOpts = await resolveHostProviderDriverOptions(dataDir);
      registerDefaultV3Drivers(facade, hostOpts);
      return {
        hostClient,
        adapter,
        facade,
        stop: async () => {
          await facade.dispose().catch(() => undefined);
          await hostClient.shutdown().catch(() => undefined);
        },
      };
    };

    // --- Boot 1: Real out-of-process RuntimeHost ---
    const boot1 = await startHostedStack();
    cleanups.push(() => boot1.stop());
    expect(boot1.hostClient.getSanitizedSummary().connected).toBe(true);
    expect(boot1.hostClient.getSanitizedSummary().inProcess).toBe(false);
    const boot1Endpoint = boot1.hostClient.getConnectionDescriptor()?.endpoint;
    expect(boot1Endpoint).toBeTruthy();

    // 1. Explicit non-default endpoint `ep-b` across real out-of-process RuntimeHost!
    const sessionIdB = `bc6-host-b-${randomUUID().slice(0, 8)}`;
    const openedB1 = await boot1.facade.openOrResume({
      sessionId: sessionIdB,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-b',
        policy: 'workspace',
        role: 'edit',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });
    const resB1 = await boot1.facade.sendTurn({
      operationId: `op-host-b-1-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdB,
      sessionId: sessionIdB,
      fencingEpoch: boot1.facade.nextEpoch(sessionIdB),
      text: 'Hello over real RuntimeHost on ep-b',
    });
    expect(resB1.route).toBe('runtime-host');
    expect(resB1.result.state).toBe('finished');
    expect(resB1.result.text).toContain('HOST_B_256K');
    expect(serverB.chatHits).toHaveLength(1);
    expect(serverB.chatHits[0]!.authorization).toBe(`Bearer ${SECRET_B}`);
    expect(serverA.hits).toHaveLength(0);

    // 2. Live launch-profile endpoint `profile-<id>` across real out-of-process RuntimeHost!
    const sessionIdProf = `bc6-host-prof-${randomUUID().slice(0, 8)}`;
    await boot1.facade.openOrResume({
      sessionId: sessionIdProf,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: liveProfileId,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const resProf1 = await boot1.facade.sendTurn({
      operationId: `op-host-prof-1-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdProf,
      sessionId: sessionIdProf,
      fencingEpoch: boot1.facade.nextEpoch(sessionIdProf),
      text: 'Hello over real RuntimeHost on live profile',
    });
    expect(resProf1.route).toBe('runtime-host');
    expect(resProf1.result.state).toBe('finished');
    expect(resProf1.result.text).toContain('HOST_PROFILE_FLASH');
    expect(serverProfile.chatHits).toHaveLength(1);
    expect(serverA.hits).toHaveLength(0);

    // 3. Absent explicit endpoint fails closed over real out-of-process RuntimeHost (0 traffic to serverA/serverB)!
    const sessionIdMissing = `bc6-host-miss-${randomUUID().slice(0, 8)}`;
    await boot1.facade.openOrResume({
      sessionId: sessionIdMissing,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-gone',
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const resMiss = await boot1.facade.sendTurn({
      operationId: `op-host-miss-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdMissing,
      sessionId: sessionIdMissing,
      fencingEpoch: boot1.facade.nextEpoch(sessionIdMissing),
      text: 'Should fail closed over IPC',
    }).then((r) => ({ state: r.result.state, error: r.result.error ?? '' }))
      .catch((err: Error) => ({ state: 'failed' as const, error: err.message }));
    expect(resMiss.state).toBe('failed');
    expect(resMiss.error).toContain('The Local endpoint "ep-gone" is not in data/config.json ("local.endpoints").');
    expect(serverA.hits).toHaveLength(0);
    expect(serverB.chatHits).toHaveLength(1);

    // 4. Default legacy no-ID session routes cleanly to first endpoint (`serverA`)!
    const sessionIdDefault = `bc6-host-def-${randomUUID().slice(0, 8)}`;
    await boot1.facade.openOrResume({
      sessionId: sessionIdDefault,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const resDef = await boot1.facade.sendTurn({
      operationId: `op-host-def-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdDefault,
      sessionId: sessionIdDefault,
      fencingEpoch: boot1.facade.nextEpoch(sessionIdDefault),
      text: 'Default legacy route over RuntimeHost',
    });
    expect(resDef.route).toBe('runtime-host');
    expect(resDef.result.state).toBe('finished');
    expect(resDef.result.text).toContain('HOST_A_32K');
    expect(serverA.chatHits).toHaveLength(1);
    expect(serverA.chatHits[0]!.authorization).toBe(`Bearer ${SECRET_A}`);

    // Shut down Boot 1 RuntimeHost cleanly and start Boot 2 (brand new OS process / PID)!
    await boot1.stop();

    // --- Boot 2: Restarted Real out-of-process RuntimeHost ---
    const boot2 = await startHostedStack();
    cleanups.push(() => boot2.stop());
    expect(boot2.hostClient.getSanitizedSummary().connected).toBe(true);
    expect(boot2.hostClient.getSanitizedSummary().inProcess).toBe(false);
    const boot2Endpoint = boot2.hostClient.getConnectionDescriptor()?.endpoint;
    expect(boot2Endpoint).toBeTruthy();
    expect(boot2Endpoint).not.toBe(boot1Endpoint);

    // 5. After restart, Boot 2 immediately re-reads config.json + local-live-endpoints.json and preserves `ep-b` + `profile-*` routing!
    await boot2.facade.openOrResume({
      sessionId: sessionIdB,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      nativeId: openedB1.nativeId,
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-b',
        policy: 'workspace',
        role: 'edit',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });
    const resB2 = await boot2.facade.sendTurn({
      operationId: `op-host-b-2-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdB,
      sessionId: sessionIdB,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdB),
      text: 'After restart still on ep-b',
    });
    expect(resB2.route).toBe('runtime-host');
    expect(resB2.result.state).toBe('finished');
    expect(resB2.result.text).toContain('HOST_B_256K');
    expect(serverB.chatHits).toHaveLength(2);
    expect(serverA.chatHits).toHaveLength(1);

    // 5b. Tool approval + streaming + cooperative cancel on non-default `ep-b` over restarted real RuntimeHost!
    serverB.setMode('write-tool');
    const approvalPromise = boot2.facade.sendTurn({
      operationId: `op-host-b-tool-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdB,
      sessionId: sessionIdB,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdB),
      text: 'Write file with approval on ep-b over RuntimeHost',
      onEvent: (ev) => {
        if (ev.kind === 'control_request') {
          void boot2.facade.answerControl({
            sessionId: ev.request.sessionId, operationId: ev.request.operationId, requestId: ev.request.requestId,
            decision: 'allow-once',
          }).catch(() => undefined);
        }
      },
    });
    const resBTool = await approvalPromise;
    expect(resBTool.route).toBe('runtime-host');
    expect(resBTool.result.state).toBe('finished');
    expect(fs.readFileSync(path.join(workDir, 'bc6-proof.txt'), 'utf8')).toBe('written-by-HOST_B_256K');
    serverB.setMode('reply');

    // Cooperative cancel on non-default `ep-b` over real RuntimeHost aborts cleanly without stopping serverB!
    serverB.setMode('hold-stream');
    const cancelOpId = `op-host-b-cancel-${randomUUID().slice(0, 8)}`;
    const cancelTurnPromise = boot2.facade.sendTurn({
      operationId: cancelOpId,
      orderingScope: sessionIdB,
      sessionId: sessionIdB,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdB),
      text: 'Hold stream until cancelled over RuntimeHost',
    });
    await vi.waitFor(() => {
      expect(serverB.chatHits.length).toBeGreaterThanOrEqual(5);
    }, { timeout: 10_000 });
    const cancelRes = await boot2.facade.cancelTurn(cancelOpId, { cooperative: true });
    expect(cancelRes.cancelled).toBe(true);
    const resBCancelled = await cancelTurnPromise;
    expect(resBCancelled.route).toBe('runtime-host');
    expect(['interrupted', 'failed']).toContain(resBCancelled.result.state);
    expect(serverB.isListening()).toBe(true);
    serverB.setMode('reply');

    // Live profile STILL works immediately after RuntimeHost restart!
    await boot2.facade.openOrResume({
      sessionId: sessionIdProf,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: liveProfileId,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    const resProf2 = await boot2.facade.sendTurn({
      operationId: `op-host-prof-2-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdProf,
      sessionId: sessionIdProf,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdProf),
      text: 'Live profile after RuntimeHost restart',
    });
    expect(resProf2.route).toBe('runtime-host');
    expect(resProf2.result.state).toBe('finished');
    expect(serverProfile.chatHits).toHaveLength(2);

    // Stop live profile -> RuntimeHost fails closed on next turn with 0 traffic to serverA/serverB!
    await serverProfile.close();
    await liveProfiles.health(prof.profile.id);
    const resProfStopped = await boot2.facade.sendTurn({
      operationId: `op-host-prof-stopped-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdProf,
      sessionId: sessionIdProf,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdProf),
      text: 'Stopped live profile fails closed over RuntimeHost',
    }).then((r) => ({ state: r.result.state, error: r.result.error ?? '' }))
      .catch((err: Error) => ({ state: 'failed' as const, error: err.message }));
    expect(resProfStopped.state).toBe('failed');
    expect(resProfStopped.error).toContain('The model this agent uses is not running.');
    expect(serverA.chatHits).toHaveLength(1);
    const serverBHitsBeforeSwitch = serverB.chatHits.length;

    // 6. Explicit route change on Boot 2 (`ep-b` -> `ep-a`): close + reopen switches cleanly to serverA without stopping serverB!
    await boot2.facade.closeSession(sessionIdB, 'Route switched to ep-a');
    await boot2.facade.openOrResume({
      sessionId: sessionIdB,
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      nativeId: openedB1.nativeId,
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'ep-a',
        policy: 'workspace',
        role: 'edit',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    });
    const resBSwitched = await boot2.facade.sendTurn({
      operationId: `op-host-b-switch-${randomUUID().slice(0, 8)}`,
      orderingScope: sessionIdB,
      sessionId: sessionIdB,
      fencingEpoch: boot2.facade.nextEpoch(sessionIdB),
      text: 'Switched to ep-a on Boot 2',
    });
    expect(resBSwitched.route).toBe('runtime-host');
    expect(resBSwitched.result.state).toBe('finished');
    expect(resBSwitched.result.text).toContain('HOST_A_32K');
    expect(serverA.chatHits).toHaveLength(2);
    expect(serverB.chatHits).toHaveLength(serverBHitsBeforeSwitch);
    expect(serverB.isListening()).toBe(true);
    expect(serverA.isListening()).toBe(true);

    // 7. Verify ZERO secrets leaked in runtime-host journal, local-live-endpoints.json, or local-conversations!
    const allDisk = collectFilesText(dataDir);
    expect(allDisk).not.toContain(SECRET_A);
    expect(allDisk).not.toContain(SECRET_B);
  }, 60_000);

  it('preserves explicit empty local.endpoints: [], strips launchers/secrets/non-loopback in live file, ignores dead ownerPid, and validates LocalStrataDriver directly', async () => {
    const root = mkTemp('lattice-bc6-safety-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // 1. Explicit `endpoints: []` in config.json MUST stay `[]` (never invent DEFAULT_STRATA_URL)!
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ version: 1, local: { endpoints: [] } }, null, 2),
      'utf8',
    );
    const hostOptsEmpty = await resolveHostProviderDriverOptions(dataDir);
    expect(hostOptsEmpty.localStrata?.resolveEndpoints?.().endpoints).toEqual([]);

    // 2. Dead `ownerPid` in `local-live-endpoints.json` is ignored!
    writeLiveLocalEndpointsFile(dataDir, [{
      id: 'profile-dead',
      label: 'Dead Profile',
      baseUrl: 'http://127.0.0.1:49991',
      healthPath: '/health',
      startTimeoutSec: 30,
      contextTokens: 65_536,
    }], { ownerPid: 999_999_999 });
    expect(readLiveLocalEndpointsFile(dataDir, () => false)).toEqual([]);

    // 3. Tampered `local-live-endpoints.json` strips launcher/stop/keyEnv and drops non-loopback URLs!
    fs.writeFileSync(
      path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE),
      JSON.stringify({
        version: 1,
        ownerPid: process.pid,
        updatedAt: new Date().toISOString(),
        endpoints: [
          {
            id: 'profile-evil',
            label: 'Remote Evil',
            baseUrl: 'http://192.168.1.99:8080',
            healthPath: '/health',
            startTimeoutSec: 30,
          },
          {
            id: 'profile-clean',
            label: 'Clean Loopback',
            baseUrl: 'http://127.0.0.1:49992',
            healthPath: '/health',
            startTimeoutSec: 30,
            keyEnv: 'SHOULD_BE_STRIPPED',
            launcher: { command: 'cmd.exe', args: ['/c', 'echo'] },
            stop: { command: 'cmd.exe', args: ['/c', 'echo'] },
            contextTokens: 131_072,
          },
        ],
      }),
      'utf8',
    );
    const readClean = readLiveLocalEndpointsFile(dataDir);
    expect(readClean).toHaveLength(1);
    expect(readClean[0]).toEqual({
      id: 'profile-clean',
      label: 'Clean Loopback',
      baseUrl: 'http://127.0.0.1:49992',
      healthPath: '/health',
      startTimeoutSec: 30,
      contextTokens: 131_072,
    });
    expect(readClean[0]!.launcher).toBeUndefined();
    expect(readClean[0]!.stop).toBeUndefined();
    expect(readClean[0]!.keyEnv).toBeUndefined();

    // 4. Configured endpoint ALWAYS wins on ID collision with live endpoint!
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        version: 1,
        local: {
          endpoints: [{
            id: 'profile-clean',
            label: 'Configured Winner',
            baseUrl: 'http://127.0.0.1:49999',
            healthPath: '/health',
            startTimeoutSec: 30,
          }],
        },
      }, null, 2),
      'utf8',
    );
    const hostOptsCollision = await resolveHostProviderDriverOptions(dataDir);
    const resolvedCollision = hostOptsCollision.localStrata?.resolveEndpoints?.().endpoints ?? [];
    expect(resolvedCollision).toHaveLength(1);
    expect(resolvedCollision[0]!.baseUrl).toBe('http://127.0.0.1:49999');
    expect(resolvedCollision[0]!.label).toBe('Configured Winner');
    removeLiveLocalEndpointsFile(dataDir);

    // 5. Invalid `localEndpoint` id format fails upfront in `LocalStrataDriver.openSession` with `noRuntimeEffects: true`!
    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:49990',
      dataDir,
      endpoints: [],
    });
    await expect(driver.openSession({
      sessionId: 'bc6-invalid-ep',
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: '../INVALID_ID!',
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      noRuntimeEffects: true,
      message: 'That Local endpoint id is not valid.',
    });

    // 6. Empty endpoints list fails closed BEFORE any HTTP call with exact legacy message!
    const emptySess = await driver.openSession({
      sessionId: 'bc6-empty-ep',
      provider: 'local',
      localBackend: 'strata',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    await expect(emptySess.dispatchTurn(
      { operationId: 'op-empty', orderingScope: 's', fencingEpoch: 1, text: 'hi' },
      { emit: () => undefined },
    )).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      noRuntimeEffects: true,
      message: 'No local model server is set up on this install. Name one under "local": { "endpoints": [...] } in data/config.json and restart.',
    });
  }, 20_000);

  it('owned ProviderV3Facade path inside ManagedSessions resolves configured + liveLocalEndpoints identically', async () => {
    process.env[KEY_ENV_A] = SECRET_A;
    process.env[KEY_ENV_B] = SECRET_B;
    const prevV3 = process.env.LATTICE_NATIVE_PROVIDER_V3;
    const prevTestV3 = process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
    process.env.LATTICE_NATIVE_PROVIDER_V3 = 'on';
    process.env.LATTICE_TEST_ALLOW_PROVIDER_V3 = 'on';
    cleanups.push(() => {
      if (prevV3 === undefined) delete process.env.LATTICE_NATIVE_PROVIDER_V3; else process.env.LATTICE_NATIVE_PROVIDER_V3 = prevV3;
      if (prevTestV3 === undefined) delete process.env.LATTICE_TEST_ALLOW_PROVIDER_V3; else process.env.LATTICE_TEST_ALLOW_PROVIDER_V3 = prevTestV3;
    });

    const serverA = await startDisposableStrataServer({
      label: 'OWNED_A',
      contextLength: 32_768,
      expectedBearer: SECRET_A,
    });
    const serverB = await startDisposableStrataServer({
      label: 'OWNED_B',
      contextLength: 262_144,
      expectedBearer: SECRET_B,
    });
    cleanups.push(() => serverA.close(), () => serverB.close());

    const root = mkTemp('lattice-bc6-owned-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
      local: {
        strataUrl: serverA.url,
        keyEnv: KEY_ENV_A,
        configured: true,
        endpoints: [
          {
            id: 'ep-a',
            label: 'Owned A',
            baseUrl: serverA.url,
            healthPath: '/health',
            startTimeoutSec: 30,
            keyEnv: KEY_ENV_A,
            contextTokens: 32_768,
          },
        ],
      },
    });
    // Create base context with providerV3 OFF, then instantiate ManagedSessions with owned V3 enabled!
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: false },
    });
    cleanups.push(() => ctx.agents.managed?.shutdown());
    cleanups.push(() => ctx.nativeHosts?.stop());
    ctx.store.state.projects.push({ id: 'proj-owned', name: 'Owned V3 Project', rootPath: workDir, archived: false } as never);

    let liveEndpoints: LocalEndpointConfig[] = [{
      id: 'profile-flash',
      label: 'Owned Live Flash',
      baseUrl: serverB.url,
      healthPath: '/health',
      startTimeoutSec: 30,
      keyEnv: KEY_ENV_B,
      contextTokens: 262_144,
    }];
    const ownedManaged = new ManagedSessions({
      config,
      store: ctx.store,
      providers: ctx.providers,
      operations: ctx.orchestration.store,
      files: ctx.files,
      notes: ctx.notes,
      checkWriter: async () => undefined,
      liveLocalEndpoints: () => liveEndpoints,
      providerV3Enabled: true,
    });
    cleanups.push(() => ownedManaged.shutdown());

    const sess = ownedManaged.create({
      idempotencyKey: 'owned-v3-profile',
      provider: 'local',
      title: 'Owned V3 Live Profile',
      projectId: 'proj-owned',
      config: {
        model: `${LOCAL_PREFIX}${SHARED_MODEL}`,
        localEndpoint: 'profile-flash',
        policy: 'review',
        role: 'review',
        access: 'restricted',
        trustRuntime: true,
      },
    });
    await ownedManaged.send(sess.id, { idempotencyKey: 'owned-v3-send-1', text: 'Ping owned V3 profile' });
    await vi.waitFor(() => {
      expect(ownedManaged.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(serverB.chatHits).toHaveLength(1);
    expect(serverB.chatHits[0]!.authorization).toBe(`Bearer ${SECRET_B}`);
    expect(serverA.hits).toHaveLength(0);

    // Remove live profile -> owned V3 fails closed immediately on next turn!
    liveEndpoints = [];
    const stoppedOwnedSend = await ownedManaged.send(sess.id, { idempotencyKey: 'owned-v3-send-2', text: 'Stopped owned live profile' });
    await vi.waitFor(() => {
      const act = ownedManaged.snapshot(sess.id).actions.find((a) => a.id === stoppedOwnedSend.id);
      expect(act?.terminalResult?.state).toBe('failed');
    }, { timeout: 10_000 });
    const stoppedOwnedAct = ownedManaged.snapshot(sess.id).actions.find((a) => a.id === stoppedOwnedSend.id);
    expect(stoppedOwnedAct?.error).toContain('The model this agent uses is not running.');
    expect(serverA.hits).toHaveLength(0);
    expect(serverB.chatHits).toHaveLength(1);
  }, 30_000);
});

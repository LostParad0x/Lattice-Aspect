import { execFileSync } from 'node:child_process';
import { turnTokens, V3_USAGE_TEXT } from '../../../../shared/usage-tokens.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderControlRequest, ProviderTurnEvent, ProviderTurnSink } from '../contract.js';
import { CardAndApprovalManager, IdentityRules } from '../core.js';
import { ProviderRegistry } from '../registry.js';
import { subscriptionProfile } from '../../../agents/managed/codex-profile.js';
import { FixtureCodexDriver as CodexV3Driver } from './codex-inventory.js';
import {
  CODEX_FULL_ACCESS,
  CODEX_HOST_TOOL_PREFIX,
  CODEX_TOOL_BRIDGE_NAME,
  buildCodexPoolKeyFields,
  codexQuiet,
  codexVaultWriteDir,
} from '../drivers/codex-driver.js';
import {
  CodexRpcError,
  CodexServerPool,
  computeCodexPoolKey,
  buildCodexPoolEnvironment,
  hashCanonicalConfig,
  hashCanonicalList,
  type CodexPoolDiagnosticEvent,
  type CodexRpcConnection,
  type CodexTransportFactory,
  type CodexTransportSpawnSpec,
} from '../drivers/codex-pool.js';
import { GIT_TOOL_NAMES, hostGit } from '../../../agents/managed/git-broker.js';
import { NODE_SANDBOX_OPTIONS } from '../../../agents/managed/codex-toolchain.js';
import { RESTRICTED_PROFILE, restrictedEntries } from '../../../agents/managed/codex-access.js';
import { ELICITATION_METHOD } from '../../../agents/managed/codex-elicitation.js';

interface RecordedRpcCall {
  readonly poolKey: string;
  readonly pid: number;
  readonly method: string;
  readonly params: any;
}

interface StandInCodexServerControl {
  readonly pid: number;
  readonly poolKey: string;
  readonly spec: CodexTransportSpawnSpec;
  readonly emitNotification: (method: string, params: any) => void;
  readonly emitExit: (code?: number | null, signal?: string | null) => void;
  readonly sendServerRequest: (id: number, method: string, params: any) => Promise<{ readonly result?: any; readonly error?: { readonly code: number; readonly message: string } }>;
  readonly isClosed: () => boolean;
}

function createStandInCodexHarness(opts: {
  readonly fault?: string;
  readonly backend?: string;
  readonly noSavedThreadIds?: Set<string>;
  readonly writers?: Map<string, number>;
  readonly attachmentFolders?: readonly string[];
  readonly beforeResumeReply?: () => Promise<void>;
  readonly discoveredMcp?: readonly { readonly name: string; readonly configured?: boolean }[];
  readonly mcpInventory?: (threadId?: string) => unknown;
  readonly delayTurnMs?: (threadId: string, text: string) => number;
  readonly failThreadNameSet?: boolean;
  readonly ignoreAttachment?: boolean;
  readonly failTurnStart?: (params: any) => Error | undefined;
  readonly hangTurnInterrupt?: boolean;
  readonly interruptReplyFirst?: boolean;
  readonly beforeStartReply?: (control: StandInCodexServerControl, threadId: string, turnId: string) => Promise<void>;
  readonly onTurnStart?: (ctx: {
    readonly server: StandInCodexServerControl;
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
    readonly complete: (status?: string, text?: string) => void;
  }) => Promise<void> | void;
} = {}) {
  let nextPid = 70_000;
  let nextThreadSeq = 0;
  let nextTurnSeq = 0;
  const calls: RecordedRpcCall[] = [];
  const servers = new Map<number, StandInCodexServerControl>();

  const transportFactory: CodexTransportFactory = async (spawnSpec) => {
    const pid = ++nextPid;
    let closed = false;
    const notifHandlers = new Set<(method: string, params: any) => void>();
    const reqHandlers = new Set<(id: string | number, method: string, params: any) => void>();
    const exitHandlers = new Set<(info: { readonly code: number | null; readonly signal: string | null }) => void>();
    const serverReqWaiters = new Map<string | number, (res: { readonly result?: any; readonly error?: { readonly code: number; readonly message: string } }) => void>();
    const activeTurnCompleters = new Map<string, (status?: string, text?: string) => void>();

    const emitNotification = (method: string, params: any) => {
      for (const h of [...notifHandlers]) h(method, params);
    };

    const sendServerRequest = (id: number, method: string, params: any) =>
      new Promise<{ readonly result?: any; readonly error?: { readonly code: number; readonly message: string } }>((resolve) => {
        serverReqWaiters.set(id, resolve);
        for (const h of [...reqHandlers]) h(id, method, params);
      });

    const emitExit = (code: number | null = 0, signal: string | null = null) => {
      if (closed) return;
      closed = true;
      for (const h of [...exitHandlers]) h({ code, signal });
    };

    const control: StandInCodexServerControl = {
      pid,
      poolKey: spawnSpec.poolKey,
      spec: spawnSpec,
      emitNotification,
      emitExit,
      sendServerRequest,
      isClosed: () => closed,
    };
    servers.set(pid, control);

    const buildThreadPolicyResponse = (params: any) => {
      if (params.permissions === RESTRICTED_PROFILE) {
        return {
          activePermissionProfile: { id: RESTRICTED_PROFILE },
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
          model: params.model,
          modelProvider: params.modelProvider,
        };
      }
      if (params.sandbox === CODEX_FULL_ACCESS.sandbox) {
        return {
          sandbox: { type: CODEX_FULL_ACCESS.reported },
          approvalPolicy: CODEX_FULL_ACCESS.approvalPolicy,
          approvalsReviewer: 'user',
          model: params.model,
          modelProvider: params.modelProvider,
        };
      }
      const isWrite = params.sandbox === 'workspace-write';
      return {
        sandbox: { type: isWrite ? 'workspaceWrite' : 'readOnly', networkAccess: params.config?.sandbox_workspace_write?.network_access ?? false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        ...(params.permissions ? { activePermissionProfile: { id: params.permissions } } : {}),
        model: params.model,
        modelProvider: params.modelProvider,
      };
    };

    const conn: CodexRpcConnection = {
      pid,
      poolKey: spawnSpec.poolKey,
      async request(method: string, params?: any) {
        calls.push({ poolKey: spawnSpec.poolKey, pid, method, params });
        if (method === 'initialize') {
          return { userAgent: 'codex-app-server/0.167.0 (Windows)' };
        }
        const fault = opts.fault;
        if (method === 'model/list') return { data: ['gpt-5.4', 'gpt-5', 'gpt-5-mini', 'gpt-5-codex', 'standin'].map(model => ({
          id: model, model, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], inputModalities: fault === 'image' ? ['text'] : ['text', 'image'],
        })), nextCursor: null };
        if (method === 'hooks/list') return { data: [{ cwd: params.cwds[0], hooks: fault === 'hook' ? [{ enabled: true }] : [], errors: [], warnings: [] }] };
        if (method === 'skills/list') return { data: [{ cwd: params.cwds[0], skills: opts.backend ? [{ enabled: true, name: opts.backend.split('@')[0] + ':main' }] : fault === 'skill' ? [{ enabled: true, name: 'personal' }] : [], errors: [] }] };
        if (method === 'plugin/installed') return { marketplaceLoadErrors: [], marketplaces: [{ plugins: opts.backend || fault === 'plugin' ? [{ installed: true, enabled: true, id: opts.backend ?? 'personal' }] : [] }] };
        if (method === 'app/installed') return { apps: fault === 'app' ? [{ callable: true }] : [] };
        if (method === 'experimentalFeature/list') {
          const data = spawnSpec.launchArgs.filter(a => a.startsWith('features.')).map(arg => {
            const [name, value] = arg.slice(9).split('=');
            return { name, enabled: fault === 'feature' && name === 'multi_agent' ? true : fault === 'grant' && name === 'image_generation' ? false : value === 'true' };
          });
          return { data, nextCursor: fault === 'incomplete' ? 'stuck' : null };
        }
        if (method === 'config/read') {
          const isRestricted = spawnSpec.fields.confinementMode === 'project-restricted';
          const configuredMap = Object.fromEntries(
            (opts.discoveredMcp ?? []).filter((m) => m.configured !== false).map((m) => [m.name, { enabled: true }]),
          );
          if (isRestricted) {
            return {
              config: {
                windows: { sandbox: 'mxc' },
                ...(opts.fault !== 'options' && spawnSpec.launchArgs.includes('shell_environment_policy.set.NODE_OPTIONS=' + JSON.stringify(NODE_SANDBOX_OPTIONS))
                  ? { shell_environment_policy: { set: { NODE_OPTIONS: NODE_SANDBOX_OPTIONS } } } : {}),
                default_permissions: RESTRICTED_PROFILE,
                permissions: {
                  [RESTRICTED_PROFILE]: {
                    filesystem: restrictedEntries(true, opts.attachmentFolders?.filter(folder =>
                      spawnSpec.launchArgs.some(arg => arg.includes(JSON.stringify(folder) + '="read"')))),
                    network: { enabled: spawnSpec.launchArgs.includes('permissions.' + RESTRICTED_PROFILE + '.network={enabled=true}') },
                  },
                },
                mcp_servers: configuredMap,
              },
            };
          }
          return { config: { mcp_servers: configuredMap } };
        }
        if (method === 'mcpServerStatus/list') {
          if (opts.mcpInventory) return opts.mcpInventory(params.threadId);
          return {
            data: (opts.discoveredMcp ?? []).map((m) => ({ name: m.name, runtimeStatus: params.threadId ? 'disabled' : 'connected' })),
            nextCursor: null,
          };
        }
        if (method === 'thread/start' && !params.ephemeral) {
          return { thread: { id: `source-${nextThreadSeq + 1}`, historyMode: params.historyMode, ephemeral: false, turns: [] } };
        }
        if (method === 'thread/unsubscribe') {
          if (opts.writers?.get(params.threadId) === pid) {
            emitNotification('thread/closed', { threadId: 'another-thread' });
            setTimeout(() => {
              opts.writers?.delete(params.threadId);
              emitNotification('thread/closed', { threadId: params.threadId });
            }, 20);
          } else {
            emitNotification('thread/closed', { threadId: params.threadId });
          }
          return { status: 'unsubscribed' };
        }
        if (method === 'thread/start' || method === 'thread/fork') {
          const id = `codex-thread-${++nextThreadSeq}`;
          opts.writers?.set(id, pid);
          return {
            thread: { id, ephemeral: !!params.ephemeral, historyMode: 'paginated', forkedFromId: params.threadId,
              attachedToThreadId: params.attachToSource && !opts.ignoreAttachment ? params.threadId : null },
            ...buildThreadPolicyResponse(params),
          };
        }
        if (method === 'thread/resume') {
          if (opts.noSavedThreadIds?.has(params.threadId)) {
            throw new CodexRpcError('thread/resume', -32600, 'thread not loaded: no rollout found');
          }
          const writer = opts.writers?.get(params.threadId);
          if (writer !== undefined && writer !== pid) {
            throw new CodexRpcError('thread/resume', -32600, 'thread already has an active writer');
          }
          opts.writers?.set(params.threadId, pid);
          await opts.beforeResumeReply?.();
          return {
            thread: { id: params.threadId },
            ...buildThreadPolicyResponse(params),
          };
        }
        if (method === 'thread/name/set') {
          if (opts.failThreadNameSet && !params.threadId.startsWith('source-')) {
            throw new CodexRpcError('thread/name/set', -32601, 'method thread/name/set not implemented');
          }
          return { ok: true };
        }
        if (method === 'turn/start') {
          const forcedErr = opts.failTurnStart?.(params);
          if (forcedErr) {
            throw forcedErr;
          }
          const turnId = `codex-turn-${++nextTurnSeq}`;
          const threadId = String(params.threadId);
          const text = String(params.input?.[0]?.text ?? '');
          let done = false;
          const complete = (status = 'completed', replyText = `Echo(${threadId}): ${text}`) => {
            if (done) return;
            done = true;
            activeTurnCompleters.delete(`${threadId}:${turnId}`);
            if (status === 'completed') {
              emitNotification('item/agentMessage/delta', { threadId, turnId, itemId: `item-${turnId}`, delta: replyText });
            }
            emitNotification('turn/completed', { threadId, turn: { id: turnId, status } });
          };
          activeTurnCompleters.set(`${threadId}:${turnId}`, complete);
          await opts.beforeStartReply?.(control, threadId, turnId);

          if (opts.onTurnStart) {
            setTimeout(() => void opts.onTurnStart!({ server: control, threadId, turnId, text, complete }), 5);
          } else {
            const ms = opts.delayTurnMs?.(threadId, text) ?? 5;
            setTimeout(() => complete('completed'), ms);
          }
          return { turn: { id: turnId } };
        }
        if (method === 'turn/interrupt') {
          if (opts.hangTurnInterrupt) {
            return new Promise(() => undefined);
          }
          const key = `${String(params.threadId)}:${String(params.turnId)}`;
          const complete = activeTurnCompleters.get(key);
          if (!opts.interruptReplyFirst) complete?.('interrupted');
          return { interrupted: true };
        }
        return {};
      },
      async notify(method: string, params?: any) {
        calls.push({ poolKey: spawnSpec.poolKey, pid, method, params });
      },
      async respond(id: string | number, result: unknown) {
        const w = serverReqWaiters.get(id);
        serverReqWaiters.delete(id);
        w?.({ result });
      },
      async respondError(id: string | number, code: number, message: string) {
        const w = serverReqWaiters.get(id);
        serverReqWaiters.delete(id);
        w?.({ error: { code, message } });
      },
      onNotification(h) { notifHandlers.add(h); return () => notifHandlers.delete(h); },
      onServerRequest(h) { reqHandlers.add(h); return () => reqHandlers.delete(h); },
      onExit(h) { exitHandlers.add(h); return () => exitHandlers.delete(h); },
      isClosed: () => closed,
      async close() {
        closed = true;
      },
    };
    return conn;
  };

  return { transportFactory, calls, servers };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup */ }
  }
});

describe('CodexV3Driver & CodexServerPool (Wave 2)', () => {
  it('launches the subscription pool in the same custom home as discovery, without ambient keys', () => {
    vi.stubEnv('CODEX_HOME', ' chosen profile/.codex ');
    vi.stubEnv('OPENAI_API_KEY', 'fixture');
    vi.stubEnv('OPENAI_BASE_URL', 'fixture');
    try {
      const route = { account: 'chatgpt', modelProvider: 'openai' } as const;
      const env = buildCodexPoolEnvironment(undefined, route);
      expect(env.CODEX_HOME).toBe(subscriptionProfile().home);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
      expect(buildCodexPoolEnvironment(undefined, { ...route, account: 'apiKey' }).CODEX_HOME).toBeUndefined();
      expect(buildCodexPoolEnvironment(undefined).CODEX_HOME).toBeUndefined();
      vi.stubEnv('CODEX_HOME', ' ');
      expect(buildCodexPoolEnvironment(undefined, route).CODEX_HOME).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it('registers cleanly in ProviderRegistry with zero unimplemented capabilities', () => {
    const registry = new ProviderRegistry();
    const driver = new CodexV3Driver();
    const key = registry.register(driver);

    expect(key).toBe('codex');
    expect(driver.lifecycle).toBe('pooled');
    expect(driver.capabilities.nativeTitleSync).toBe(true);
    expect(driver.capabilities.ephemeralHelperMode).toBe(true);
    expect(driver.capabilities.fork).toBe(false);
    expect(driver.capabilities.rewind).toBe(false);
    expect(driver.capabilities.compact).toBe(false);
  });

  it.each(['project-restricted', 'standard-local', 'trusted'] as const)('OR-2 applies grants at launch and before each turn for %s', async confinement => {
    const { transportFactory, calls, servers } = createStandInCodexHarness();
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }),
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [] }) });
    const config = { model: 'gpt-5.4', policy: 'workspace' as const, trustRuntime: true, grants: ['images' as const] };
    try {
      const session = await driver.openSession({ sessionId: 'grants', cwd: process.cwd(), provider: 'codex', visibility: 'durable', confinement, config });
      for (const n of [1, 2]) {
        const result = await session.dispatchTurn({ operationId: 'grant-' + n, orderingScope: 'grants', fencingEpoch: n, text: 'fixture' }, { emit: () => undefined });
        expect(result.state, result.error).toBe('finished');
      }
      const args = [...servers.values()][0]!.spec.launchArgs;
      const thread = calls.find(c => c.method === 'thread/start')!.params.config;
      if (confinement === 'trusted') {
        expect(args.some(a => /^(features|skills|plugins|agents|model_catalog_json)/.test(a))).toBe(false);
        expect(thread.features).toBeUndefined();
        expect(thread.browser_use).toBeUndefined();
      } else {
        expect(args).toEqual(expect.arrayContaining(['features.image_generation=true', 'features.multi_agent=false', 'features.hooks=false',
          'skills.bundled.enabled=false', 'agents.max_depth=0', expect.stringMatching(/^model_catalog_json=/)]));
        expect(thread).toMatchObject({ agents: { max_depth: 0 }, notify: [], features: { image_generation: true, multi_agent: false, plugins: false, hooks: false },
          browser_use: { allow_history_access: false, default_origin_policy: { access: 'deny' } }, computer_use: { default_app_access: 'deny' } });
        for (const method of ['hooks/list', 'skills/list', 'plugin/installed', 'experimentalFeature/list', 'app/installed']) {
          expect(calls.filter(c => c.method === method), method).toHaveLength(2);
        }
      }
    } finally { await driver.dispose(); }
  });

  it.each(['hook', 'skill', 'plugin', 'app', 'feature', 'grant', 'incomplete', 'model', 'effort', 'image'] as const)(
    'OR-2 OR-10 refuses an unconfirmed %s before sending input', async fault => {
      const { transportFactory, calls } = createStandInCodexHarness({ fault });
      const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) });
      try {
        const session = await driver.openSession({ sessionId: 'refuse', cwd: process.cwd(), provider: 'codex', visibility: 'durable', confinement: 'standard-local',
          config: { model: fault === 'model' ? 'invented-model' : 'gpt-5.4', policy: 'workspace', trustRuntime: true,
            ...(fault === 'effort' ? { effort: 'high' } : {}), grants: fault === 'grant' ? ['images'] : [] } });
        const result = await session.dispatchTurn({ operationId: 'refuse-' + fault, orderingScope: 'refuse', fencingEpoch: 1, text: 'fixture',
          ...(fault === 'image' ? { images: ['picture.png'] } : {}) }, { emit: () => undefined });
        expect(result.state).toBe('failed');
        expect(result.error).toMatch(({ hook: /hook/i, skill: /skill/i, plugin: /plugin/i, app: /app/i, feature: /multi_agent/i,
          grant: /image_generation/i, incomplete: /feature/i, model: /model/i, effort: /effort/i, image: /image/i })[fault]);
        expect(calls.some(c => c.method === 'turn/start')).toBe(false);
      } finally { await driver.dispose(); }
    });

  it.each(['browser', 'computer', 'subagents', 'skills', 'plugins'] as const)('OR-2 enables only the requested %s tools and their dependencies', async grant => {
    const backend = grant === 'browser' ? 'browser@openai-bundled' : grant === 'computer' ? 'computer-use@openai-bundled' : undefined;
    const feature = { browser: 'browser_use', computer: 'computer_use', subagents: 'multi_agent', skills: 'skill_search', plugins: 'plugins' }[grant];
    const shown: ProviderControlRequest[] = [];
    const replies: unknown[] = [];
    const { transportFactory, calls, servers } = createStandInCodexHarness({
      backend, discoveredMcp: backend ? [{ name: 'node_repl' }] : [],
      mcpInventory: () => ({ data: backend ? [{ name: 'node_repl', runtimeStatus: 'connected', tools: { js: {} } }] : [] }),
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        if (backend) {
          for (const n of [1, 2]) replies.push((await server.sendServerRequest(11 + n, ELICITATION_METHOD, {
            threadId, turnId, serverName: 'node_repl', mode: 'form', message: 'Allow this step?',
            requestedSchema: { type: 'object', properties: {} },
          })).result);
        }
        complete('completed');
      },
    });
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) });
    try {
      const session = await driver.openSession({ sessionId: 'allowed', cwd: process.cwd(), provider: 'codex', visibility: 'durable',
        confinement: 'standard-local', config: { model: 'gpt-5.4', policy: 'workspace', trustRuntime: true, grants: [grant] } });
      const result = await session.dispatchTurn({ operationId: 'allow-' + grant, text: 'fixture' }, {
        emit: () => undefined, requestControl: (req, resolve) => {
          shown.push(req);
          void resolve({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: shown.length === 1 ? 'allow-once' : 'deny' });
        },
      });
      expect(result.state, result.error).toBe('finished');
      const args = [...servers.values()][0]!.spec.launchArgs;
      const thread = calls.find(c => c.method === 'thread/start')!.params.config;
      expect(args).toContain('features.' + feature + '=true');
      expect(args.includes('agents.max_depth=0')).toBe(grant !== 'subagents');
      expect(args.some(a => a.startsWith('model_catalog_json='))).toBe(grant !== 'subagents');
      expect(thread.features[feature]).toBe(true);
      expect(thread.features.hooks).toBe(false);
      expect(thread.skills.bundled.enabled).toBe(grant === 'skills');
      if (backend) {
        expect(thread.mcp_servers.node_repl).toMatchObject({ enabled: true, enabled_tools: ['js', 'js_reset', 'turn_ended'],
          default_tools_approval_mode: 'prompt', tools: { js: { approval_mode: 'prompt' } } });
        expect(shown.map(r => r.kind)).toEqual(['approval', 'approval']);
        expect(replies).toMatchObject([{ action: 'accept' }, { action: 'decline' }]);
      }
    } finally { await driver.dispose(); }
  });

  it.each(['missing', 'failed', 'granted'] as const)('OR-4 blocks an online profile when its network self-test is %s', async mode => {
    const { transportFactory, calls, servers } = createStandInCodexHarness();
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }),
      restrictedProbeRunner: async () => ({ ok: true, at: 'stamp', detail: 'file tests ok', checks: [],
        ...(mode === 'missing' ? {} : { network: { ok: false, detail: 'network failed', checks: [] } }) }) });
    try {
      const base = { sessionId: 'network-check', provider: 'codex', cwd: process.cwd(), visibility: 'durable', confinement: 'project-restricted' } as const;
      const config = { model: 'gpt-5.4', policy: 'workspace' as const, trustRuntime: true };
      const session = await driver.openSession({ ...base, config: { ...config, network: mode === 'granted' ? 'ask' : 'on' },
        ...(mode === 'granted' ? { networkGrant: { granted: true, grantId: 'nr1111111111', operationId: 'check',
          covered: () => true, scopes: ['action'], grant: () => undefined } } : {}) });
      const refused = await session.dispatchTurn({ operationId: 'check', text: 'fixture' }, { emit: () => undefined });
      expect(refused.state).toBe('failed');
      expect(refused.error).toMatch(/network/i);
      expect(servers.size).toBe(0);
      const offline = await driver.openSession({ ...base, sessionId: 'offline', config: { ...config, network: 'off' } });
      expect((await offline.dispatchTurn({ operationId: 'offline', text: 'fixture' }, { emit: () => undefined })).state).toBe('finished');
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
    } finally { await driver.dispose(); }
  });

  it.each(['unavailable', 'missing', 'wrong', 'options', 'confirmed'] as const)('OR-3 checks the exact Node toolchain, permission profile and options (%s)', async mode => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-node-'));
    tempDirs.push(cwd);
    const dir = path.join(cwd, 'test-node');
    const node = { node: path.join(dir, 'node.exe'), dir, version: '22.0.0', npm: true, available: mode !== 'unavailable' };
    const { transportFactory, calls, servers } = createStandInCodexHarness({ attachmentFolders: [dir], fault: mode });
    const probes: unknown[] = [];
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }),
      nodeToolchain: async () => node,
      restrictedProbeRunner: async (toolchain) => {
        probes.push(toolchain);
        return { ok: true, at: 'stamp', detail: 'mxc ok', checks: [], ...(mode === 'missing' ? {} :
          { toolchain: { ok: true, dir: mode === 'wrong' ? dir + '-other' : dir, detail: 'confirmed', checks: [] } }) };
      },
    });
    try {
      const session = await driver.openSession({ sessionId: 'node', provider: 'codex', cwd, visibility: 'durable', confinement: 'project-restricted',
        config: { model: 'gpt-5.4', policy: 'workspace', tools: ['node'], trustRuntime: true } });
      const result = await session.dispatchTurn({ operationId: 'node', text: 'fixture' }, { emit: () => undefined });
      if (mode === 'confirmed') {
        expect(result.state, result.error).toBe('finished');
        expect(probes).toEqual([node]);
        const args = [...servers.values()][0]!.spec.launchArgs;
        expect(args.some(a => a.includes(JSON.stringify(dir) + '="read"'))).toBe(true);
        expect(args).toContain('shell_environment_policy.set.NODE_OPTIONS=' + JSON.stringify(NODE_SANDBOX_OPTIONS));
      } else {
        expect(result.state).toBe('failed');
        expect(result.error).toMatch(/node|toolchain/i);
        expect(calls.some(c => c.method === 'turn/start')).toBe(false);
        if (mode !== 'options') expect(servers.size).toBe(0);
      }
    } finally { await driver.dispose(); }
  });

  it('OR-4 launches the same binary it checked even when Setup changes during the check', async () => {
    const { transportFactory, servers } = createStandInCodexHarness();
    let selected = 'checked.exe';
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }),
      resolveConfig: () => ({ binary: { path: selected, needsShell: false } }),
      restrictedProbeRunner: async () => {
        selected = 'changed.exe';
        return { ok: true, at: 'stamp', detail: 'ok', checks: [], network: { ok: true, detail: 'ok', checks: [] } };
      },
    });
    try {
      const session = await driver.openSession({ sessionId: 'check', provider: 'codex', cwd: process.cwd(), visibility: 'durable', confinement: 'project-restricted',
        config: { model: 'gpt-5.4', policy: 'workspace', network: 'on', trustRuntime: true } });
      const result = await session.dispatchTurn({ operationId: 'check', text: 'fixture' }, { emit: () => undefined });
      expect(result.state, result.error).toBe('finished');
      expect([...servers.values()][0]!.spec.binary?.path).toBe('checked.exe');
    } finally { await driver.dispose(); }
  });

  it('OR-3 offers read-only Git only to the selected project, and stops if the configured Git disappears', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-git-'));
    tempDirs.push(cwd);
    const git = hostGit(process.env)!;
    expect(git).toBeTruthy();
    execFileSync(git, ['init', '-q'], { cwd, windowsHide: true });
    fs.writeFileSync(path.join(cwd, 'status-marker.txt'), 'fixture');
    const responses: any[] = [];
    const { transportFactory, calls, servers } = createStandInCodexHarness({
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        for (const extra of [{}, { namespace: 'other' }, { tool: 'agentic_git_diff', arguments: { paths: ['../other'] } }]) {
          const id = responses.length + 100;
          const reply = await server.sendServerRequest(id, 'item/tool/call', { threadId, turnId, callId: 'c-' + id, tool: 'agentic_git_status', arguments: {}, ...extra });
          responses.push(reply.result);
        }
        complete('completed');
      },
    });
    const env = { PATH: process.env.PATH, AGENTIC_OS_GIT_BIN: git };
    const driver = new CodexV3Driver({ transportFactory, env, schemaValidator: async () => ({ version: '0.169.0' }),
      restrictedProbeRunner: async () => ({ ok: true, at: 'stamp', detail: 'mxc ok', checks: [] }) });
    const send = async (id: string, enabled: boolean, hostToolNames?: string[]) => {
      const session = await driver.openSession({ sessionId: id, provider: 'codex', cwd, visibility: 'durable', confinement: 'project-restricted',
        config: { model: 'gpt-5.4', policy: 'workspace', tools: enabled ? ['git'] : [], trustRuntime: true } });
      return session.dispatchTurn({ operationId: id, text: 'fixture', hostToolNames }, { emit: () => undefined });
    };
    try {
      const first = await send('git', true);
      expect(first.state, first.error).toBe('finished');
      const dynamic = calls.find(c => c.method === 'thread/start')!.params.dynamicTools;
      expect(dynamic?.map((tool: any) => tool.name)).toEqual([...GIT_TOOL_NAMES]);
      expect(responses.map(r => r.success)).toEqual([true, false, false]);
      expect(responses[0].contentItems[0].text).toContain('status-marker.txt');
      const launch = [...servers.values()][0]!.spec;
      expect(buildCodexPoolEnvironment(launch.env, launch.route, launch.binary?.path).AGENTIC_OS_GIT_BIN).toBeUndefined();
      expect((await send('none', false)).state).toBe('finished');
      expect(responses.slice(3).every(r => !r.success)).toBe(true);
      expect((await send('mixed', true, ['check_updates'])).state).toBe('finished');
      const mixed = calls.filter(c => c.method === 'thread/start').at(-1)!.params.dynamicTools;
      expect(mixed.map((tool: any) => tool.name)).toEqual([...GIT_TOOL_NAMES, CODEX_HOST_TOOL_PREFIX + 'check_updates']);
      expect(mixed.every((tool: any) => tool.type === 'function' && tool.inputSchema.type === 'object')).toBe(true);
      env.AGENTIC_OS_GIT_BIN = path.join(cwd, 'missing', path.basename(git));
      const missing = await send('missing', true);
      expect(missing.state).toBe('failed');
      expect(missing.error).toMatch(/git/i);
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(3);
    } finally { await driver.dispose(); }
  });

  it('OR-1 binds Ask, search and the Windows profile to this turn, including a resumed writer and a withdrawn grant', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-ask-'));
    tempDirs.push(cwd);
    const writers = new Map<string, number>();
    const { transportFactory, calls, servers } = createStandInCodexHarness({ writers });
    const driver = new CodexV3Driver({ transportFactory,
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [], network: { ok: true, detail: 'confirmed', checks: [] } }),
      schemaValidator: async () => ({ version: '0.169.0' }) });
    const config = { model: 'gpt-5.4', access: 'restricted', policy: 'workspace', approvals: 'scoped', network: 'ask', trustRuntime: true } as const;
    const base = { sessionId: 'researcher', provider: 'codex', cwd, confinement: 'project-restricted', visibility: 'durable', config } as const;
    const grant = (operationId: string, grantId: string) => ({ operationId, grantId, granted: true, covered: () => true, scopes: ['action', 'agent'] as const, grant: () => undefined });
    const key = (spec: Parameters<typeof buildCodexPoolKeyFields>[0]) => buildCodexPoolKeyFields(spec, config, { binaryId: 'codex', serviceTier: 'default', mcpLeftOut: [] });
    expect.soft(key(base).network).toBe('off');
    expect.soft(key({ ...base, networkGrant: grant('turn-2', 'nr1111111111') }).network).toBe('on');
    let nativeId: string | undefined;
    const send = async (n: number, online: boolean, networkGrant?: ReturnType<typeof grant>) => {
      const session = await driver.openSession({ ...base, nativeId, networkGrant });
      const result = await session.dispatchTurn({ operationId: 'turn-' + n, orderingScope: base.sessionId, fencingEpoch: n, text: 'fixture' }, { emit: () => undefined });
      expect(result.state, result.error).toBe('finished');
      nativeId ??= session.nativeId;
      expect(session.nativeId).toBe(nativeId);
      const writer = servers.get(writers.get(nativeId!)!)!;
      expect.soft(writer.spec.fields.network).toBe(online ? 'on' : 'off');
      expect.soft(writer.spec.launchArgs).toContain('permissions.' + RESTRICTED_PROFILE + '.network={enabled=' + online + '}');
      const binding = calls.filter(c => c.method === 'thread/fork' || c.method === 'thread/resume').at(-1)!;
      expect.soft(binding.params.config.web_search).toBe(online ? 'live' : 'disabled');
      await session.close();
      return writer.pid;
    };
    try {
      const offline = await send(1, false);
      const online = await send(2, true, grant('turn-2', 'nr1111111111'));
      expect.soft(online).not.toBe(offline);
      expect(await send(3, false)).toBe(offline);
      expect(await send(4, true, grant('turn-4', 'ng1111111111'))).toBe(online);
      expect(await send(5, true, grant('turn-5', 'ng1111111111'))).toBe(online);
      expect(await send(6, false)).toBe(offline);
      expect(await send(7, false, grant('turn-2', 'nr1111111111'))).toBe(offline);
      expect(calls.filter(c => c.method === 'thread/fork')).toHaveLength(1);
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(7);
    } finally { await driver.dispose(); }
  });

  it('hands off only its loaded writer when attachment access changes, keeping the sibling on the same server', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-writer-'));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-files-'));
    tempDirs.push(cwd, folder);
    const writers = new Map<string, number>();
    const { transportFactory, calls } = createStandInCodexHarness({ writers, attachmentFolders: [folder] });
    const driver = new CodexV3Driver({ transportFactory,
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [] }),
      schemaValidator: async () => ({ version: '0.169.0' }) });
    const base = { provider: 'codex', cwd, confinement: 'project-restricted', visibility: 'durable' } as const;
    try {
      const first = await driver.openSession({ ...base, sessionId: 'first' });
      const sibling = await driver.openSession({ ...base, sessionId: 'sibling' });
      const send = (session: typeof first, n: number) => session.dispatchTurn({
        operationId: 'writer-' + n, orderingScope: session.sessionId, fencingEpoch: n, text: 'message ' + n,
      }, { emit: () => undefined });
      expect((await send(first, 1)).state).toBe('finished');
      expect((await send(sibling, 2)).state).toBe('finished');
      const original = first.nativeId!;
      const pid = writers.get(original);
      expect(pid).toBeDefined();
      expect(writers.get(sibling.nativeId!)).toBe(pid);

      await first.close();
      const resumed = await driver.openSession({ ...base, sessionId: 'first', nativeId: original, attachmentRoots: [folder] });
      const attached = await send(resumed, 3);
      expect(attached.state, attached.error).toBe('finished');
      expect(resumed.nativeId).toBe(original);
      expect(writers.get(original)).toBeDefined();
      expect(writers.get(original)).not.toBe(pid);
      expect((await send(sibling, 4)).state).toBe('finished');
      expect(writers.get(sibling.nativeId!)).toBe(pid);

      await resumed.close();
      const plain = await driver.openSession({ ...base, sessionId: 'first', nativeId: original });
      expect((await send(plain, 5)).state).toBe('finished');
      expect(writers.get(original)).toBe(pid);
      expect(calls.filter(c => c.params?.threadId === original).map(c => c.method).filter(m => m === 'thread/unsubscribe' || m === 'thread/resume'))
        .toEqual(['thread/unsubscribe', 'thread/resume', 'thread/unsubscribe', 'thread/resume']);
      expect(calls.filter(c => c.method === 'thread/unsubscribe' && c.params.threadId === sibling.nativeId)).toHaveLength(0);
      expect(calls.filter(c => c.method === 'thread/fork')).toHaveLength(2);
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(5);
      for (const call of calls.filter(c => ['thread/start', 'thread/fork', 'thread/resume'].includes(c.method))) {
        expect(call.params.config.thread_unload_delay_secs).toBe(0);
      }
    } finally { await driver.dispose(); }
  });

  it('never unsubscribes a foreign writer or creates a replacement on resume refusal', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-busy-'));
    tempDirs.push(cwd);
    const writers = new Map([['other-writer', 42]]);
    const { transportFactory, calls } = createStandInCodexHarness({ writers });
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) });
    try {
      const session = await driver.openSession({ provider: 'codex', cwd, sessionId: 'busy', nativeId: 'other-writer', visibility: 'durable', confinement: 'standard-local' });
      const result = await session.dispatchTurn({ operationId: 'busy-one', orderingScope: 'busy', fencingEpoch: 1, text: 'one' }, { emit: () => undefined });
      expect(result).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/active writer/) });
      await session.close();
      expect(writers.get('other-writer')).toBe(42);
      expect(calls.filter(c => c.method.startsWith('thread/') || c.method === 'turn/start').map(c => c.method)).toEqual(['thread/resume']);
    } finally { await driver.dispose(); }
  });

  it('returns a writer acquired during close without starting the pending or queued message', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-closing-'));
    tempDirs.push(cwd);
    let arrived!: () => void, finish!: () => void;
    const ready = new Promise<void>(resolve => { arrived = resolve; });
    const resume = new Promise<void>(resolve => { finish = resolve; });
    const writers = new Map<string, number>();
    const { transportFactory, calls } = createStandInCodexHarness({ writers, beforeResumeReply: () => { arrived(); return resume; } });
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) });
    try {
      const session = await driver.openSession({ provider: 'codex', cwd, sessionId: 'closing', nativeId: 'pending', visibility: 'durable', confinement: 'standard-local' });
      const send = (n: number) => session.dispatchTurn({ operationId: 'closing-' + n, orderingScope: 'closing', fencingEpoch: n, text: 'queued' }, { emit: () => undefined });
      const pending = send(1);
      await ready;
      const queued = send(2);
      const closing = session.close();
      finish();
      await closing;
      expect((await pending).state).toBe('interrupted');
      expect((await queued).state).toBe('failed');
      expect(writers.size).toBe(0);
      expect(calls.filter(c => c.method.startsWith('thread/') || c.method === 'turn/start').map(c => c.method)).toEqual(['thread/resume', 'thread/unsubscribe']);
      expect(driver.pool.inspectPools()[0]!.leases).toBe(0);
    } finally { finish(); await driver.dispose(); }
  });

  it('proves Requirement #5: N=3 turns in 1 durable conversation use exactly 1 attached Codex thread, sync title via thread/name/set, and omit ephemeral', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-durable-'));
    tempDirs.push(cwd);

    const { transportFactory, calls } = createStandInCodexHarness();
    const registry = new ProviderRegistry();
    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });
    registry.register(driver);

    const session = await registry.openSession({
      sessionId: 'codex-durable-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      title: 'Builder — Lattice Aspect',
      accountIdentity: 'acct-meta-1',
    });

    const events: ProviderTurnEvent[] = [];
    const sink: ProviderTurnSink = { emit: (e) => events.push(e) };

    const r1 = await session.dispatchTurn({ operationId: 'c-op-1', orderingScope: 'cs1', fencingEpoch: 1, text: 'First turn' }, sink);
    const r2 = await session.dispatchTurn({ operationId: 'c-op-2', orderingScope: 'cs1', fencingEpoch: 2, text: 'Second turn' }, sink);
    const r3 = await session.dispatchTurn({ operationId: 'c-op-3', orderingScope: 'cs1', fencingEpoch: 3, text: 'Third turn' }, sink);

    expect(r1.state).toBe('finished');
    expect(r2.state).toBe('finished');
    expect(r3.state).toBe('finished');

    // Exactly ONE thread/start across 3 turns!
    const threadStarts = calls.filter((c) => c.method === 'thread/start');
    expect(threadStarts).toHaveLength(1);
    // Durable conversations MUST NEVER pass ephemeral: true!
    expect(threadStarts[0]!.params).not.toHaveProperty('ephemeral');

    expect(threadStarts[0]!.params).toMatchObject({ historyMode: 'paginated', threadSource: 'lattice_aspect_source' });
    const fork = calls.filter(c => c.method === 'thread/fork');
    expect(fork).toHaveLength(1);
    expect(fork[0]!.params).toMatchObject({ config: threadStarts[0]!.params.config, threadId: 'source-1', attachToSource: true, excludeTurns: true });
    expect(calls.find(c => c.method === 'thread/unsubscribe')!.params.threadId).toBe('source-1');
    expect(session.nativeId).not.toBe('source-1');

    // All 3 turns ran against the exact same threadId!
    const turnStarts = calls.filter((c) => c.method === 'turn/start');
    expect(turnStarts).toHaveLength(3);
    expect(new Set(turnStarts.map((c) => c.params.threadId)).size).toBe(1);
    expect(session.nativeId).toBe(turnStarts[0]!.params.threadId);

    // Title synced on creation AND via renameTitle()!
    const nameSets = calls.filter((c) => c.method === 'thread/name/set');
    expect(nameSets.map(c => c.params)).toEqual([
      { threadId: 'source-1', name: 'Lattice Aspect' },
      { threadId: session.nativeId, name: 'Builder — Lattice Aspect' },
    ]);

    const renamed = await driver.renameTitle('codex-durable-1', 'Renamed — Lattice Aspect');
    expect(renamed).toEqual({ synced: true, title: 'Renamed — Lattice Aspect' });
    expect(calls.filter((c) => c.method === 'thread/name/set')).toHaveLength(3);
    expect(calls.filter((c) => c.method === 'thread/name/set')[2]!.params).toEqual({ threadId: session.nativeId, name: 'Renamed — Lattice Aspect' });

    await registry.disposeAll();
  });

  it('refuses a provider that ignores attachToSource before it receives a title, approval or prompt', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-no-attachment-'));
    tempDirs.push(cwd);
    const { transportFactory, calls } = createStandInCodexHarness({ ignoreAttachment: true });
    const registry = new ProviderRegistry();
    registry.register(new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) }));
    try {
      const session = await registry.openSession({ sessionId: 'no-attachment', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', title: 'Confidential project' });
      const result = await session.dispatchTurn({ operationId: 'op-no-attach', orderingScope: 'one', fencingEpoch: 1, text: 'Unsent prompt' }, { emit: () => undefined });
      expect(result).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/Codex sidebar.*Nothing was sent/) });
      expect(session.nativeId).toBeUndefined();
      expect(calls.some(c => c.method === 'thread/fork')).toBe(true);
      expect(calls.some(c => c.method === 'turn/start')).toBe(false);
      expect(JSON.stringify(calls)).not.toMatch(/Confidential project|Unsent prompt/);
    } finally {
      await registry.disposeAll();
    }
  });

  it.each(['standard-local', 'project-restricted', 'trusted'] as const)('confirms only the selected context reader on each %s turn, including resume', async confinement => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-context-'));
    tempDirs.push(cwd);
    const contextServer = { command: process.execPath, args: ['bridge', '--context-snapshot', 'only-this-project'], env: { NODE_OPTIONS: 'unsafe-option', OTHER: 'private-environment', TEMP: cwd } };
    const reader = { name: 'agentic_context', runtimeStatus: 'connected', tools: { read_context: { name: 'read_context' }, search_context: { name: 'search_context' } }, toolsError: null, resources: [], resourceTemplates: [] };
    let inventory: unknown[] = [reader];
    const { transportFactory, calls } = createStandInCodexHarness({
      mcpInventory: threadId => {
        if (!threadId) throw new Error('unexpected global connection');
        return { data: inventory, nextCursor: null };
      },
    });
    const registry = new ProviderRegistry();
    registry.register(new CodexV3Driver({ transportFactory,
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [] }),
      schemaValidator: async () => ({ version: '0.169.0' }) }));
    try {
      const session = await registry.openSession({ sessionId: 'reader', provider: 'codex', cwd, visibility: 'durable', confinement, contextServer });
      const send = (n: number) => session.dispatchTurn({ operationId: 'read-' + n, orderingScope: 'reader', fencingEpoch: n, text: 'selected notes ' + n }, { emit: () => undefined });
      expect((await send(1)).state).toBe('finished');
      const original = session.nativeId;
      let n = 1;
      for (inventory of [[], [{ ...reader, runtimeStatus: 'disabled' }], [{ ...reader, tools: { ...reader.tools, write: { name: 'write' } } }],
        [{ ...reader, toolsError: 'startup failed' }], [{ ...reader, resources: [{ uri: 'file:///unexpected' }] }], [reader, reader]]) {
        expect(await send(++n)).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/MCP.*No message sent/) });
        expect(JSON.stringify(calls)).not.toContain('selected notes ' + n);
      }
      inventory = [reader];
      expect((await send(++n)).state).toBe('finished');
      expect(session.nativeId).toBe(original);
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(2);
      expect(calls.filter(c => c.method === 'thread/fork')).toHaveLength(1);
      expect(calls.some(c => c.method === 'thread/resume')).toBe(true);
      for (const c of calls.filter(c => ['thread/start', 'thread/fork', 'thread/resume'].includes(c.method))) {
        expect(c.params.config.mcp_servers.agentic_context).toMatchObject({
          command: process.execPath, args: contextServer.args, env: { NODE_OPTIONS: '', TEMP: cwd }, enabled: true, env_vars: [],
        });
      }
      expect(JSON.stringify(calls)).not.toMatch(/unsafe-option|private-environment/);
      const checks = calls.filter(c => c.method === 'mcpServerStatus/list');
      expect(checks).toHaveLength(n);
      for (const c of checks) {
        expect(c.params.threadId).toBe(original);
        expect(c.params.serverName).toBe(confinement === 'trusted' ? 'agentic_context' : undefined);
      }

      const boundary = calls.length;
      inventory = [];
      const sibling = await registry.openSession({ sessionId: 'without-notes', provider: 'codex', cwd, visibility: 'durable', confinement });
      const sent = await sibling.dispatchTurn({ operationId: 'sibling', orderingScope: 'other', fencingEpoch: 1, text: 'unrelated' }, { emit: () => undefined });
      expect(sent.state).toBe('finished');
      const nextCalls = calls.slice(boundary);
      expect(nextCalls.find(c => c.method === 'thread/fork')!.pid).toBe(checks[0]!.pid);
      expect(JSON.stringify(nextCalls)).not.toMatch(/agentic_context|only-this-project/);
    } finally { await registry.disposeAll(); }
  });

  it.each(['standard-local', 'trusted'] as const)('refuses a configured server shadowing selected context in %s before starting a thread', async confinement => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-context-collision-'));
    tempDirs.push(cwd);
    const { transportFactory, calls } = createStandInCodexHarness({ discoveredMcp: [{ name: 'agentic_context' }] });
    const registry = new ProviderRegistry();
    registry.register(new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) }));
    try {
      const session = await registry.openSession({ sessionId: 'collision', provider: 'codex', cwd, visibility: 'durable', confinement,
        contextServer: { command: process.execPath, args: ['--context-snapshot', 'sensitive-file'] } });
      const result = await session.dispatchTurn({ operationId: 'denied', orderingScope: 'one', fencingEpoch: 1, text: 'unsent' }, { emit: () => undefined });
      expect(result).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/agentic_context.*No message sent/) });
      expect(calls.some(c => c.method === 'thread/start' || c.method === 'turn/start')).toBe(false);
      expect(JSON.stringify(calls)).not.toMatch(/sensitive-file|unsent/);
    } finally { await registry.disposeAll(); }
  });

  it('disables a configured server even when it was missing from discovery and checks every loaded turn before input', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-scoped-'));
    tempDirs.push(cwd);
    let enabled = false;
    const { transportFactory, calls } = createStandInCodexHarness({
      discoveredMcp: [{ name: 'offline_server' }],
      mcpInventory: threadId => {
        if (!threadId) throw new Error('The global listing would start an unrelated offline connector');
        return { data: [{ name: 'offline_server', runtimeStatus: enabled ? 'connected' : 'disabled' }] };
      },
    });
    const registry = new ProviderRegistry();
    registry.register(new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }) }));
    try {
      const session = await registry.openSession({ sessionId: 'scoped', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
      const send = (n: number) => session.dispatchTurn({ operationId: 'op-scoped-' + n, orderingScope: 'one', fencingEpoch: n, text: 'message ' + n }, { emit: () => undefined });
      expect((await send(1)).state).toBe('finished');
      for (const method of ['thread/start', 'thread/fork']) {
        const config = calls.find(c => c.method === method)!.params.config;
        expect(config.mcp_servers.offline_server).toEqual({ enabled: false });
        expect(config.features).toMatchObject({ apps: false, plugins: false });
      }
      enabled = true;
      expect(await send(2)).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/MCP.*No message sent/) });
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
      expect(JSON.stringify(calls)).not.toContain('message 2');
      enabled = false;
      expect((await send(3)).state).toBe('finished');
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(2);
      expect(calls.filter(c => c.method === 'thread/fork')).toHaveLength(1);
      expect(calls.filter(c => c.method === 'mcpServerStatus/list' && c.params.threadId === session.nativeId)).toHaveLength(3);
      expect(calls.some(c => c.method === 'mcpServerStatus/list' && !c.params.threadId)).toBe(false);
    } finally { await registry.disposeAll(); }
  });

  it.each(['missing discovery', 'partial discovery', 'partial thread', 'ungranted tool', 'widened read tools', 'malformed server', 'missing grant', 'missing selection', 'failed readback', 'duplicate server', 'malformed tools'])(
    'withholds input for %s on resumed Codex conversations',
    async scenario => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-refusal-'));
      tempDirs.push(cwd);
      const { transportFactory, calls } = createStandInCodexHarness({
        discoveredMcp: [{ name: 'reader' }],
        mcpInventory: threadId => {
          if (!threadId && scenario === 'missing discovery') throw new Error('sensitive transport detail');
          if (scenario === (threadId ? 'partial thread' : 'partial discovery')) return { data: [], nextCursor: 'more' };
          if (threadId && scenario === 'malformed server') return { data: [{ name: '' }] };
          if (threadId && scenario === 'failed readback') throw new Error('sensitive transport detail');
          if (threadId && scenario === 'duplicate server') return { data: [{ name: 'reader' }, { name: 'reader' }] };
          if (threadId && scenario === 'malformed tools') return { data: [{ name: 'reader', tools: [] }] };
          const tools = scenario === 'widened read tools' ? { read: {}, mutate: {} } : { read: {} };
          return { data: [{ name: 'reader', runtimeStatus: 'connected', tools }] };
        },
      });
      const registry = new ProviderRegistry();
      registry.register(new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }), mcpReadToolsProvider: () => ({ reader: scenario === 'missing selection' ? [] : ['read'] }) }));
      try {
        const session = await registry.openSession({
          sessionId: 'resumed-scope', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', nativeId: 'prior',
          config: { model: 'standin', policy: 'workspace', trustRuntime: false, mcpRead: scenario === 'ungranted tool' ? [] : [scenario === 'missing grant' ? 'removed' : 'reader'] },
        });
        const result = await session.dispatchTurn({ operationId: 'op-refused', orderingScope: 'one', fencingEpoch: 1, text: 'Private message' }, { emit: () => undefined });
        expect(result).toMatchObject({ state: 'failed', executionEnded: true, error: expect.stringMatching(/MCP.*No message sent/) });
        expect(result.error).not.toContain('sensitive transport detail');
        expect(calls.some(c => c.method === 'turn/start')).toBe(false);
        expect(session.nativeId).toBe('prior');
      } finally { await registry.disposeAll(); }
    },
  );

  it('keeps the selected read-only server available when the thread confirms just the named tool', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-reader-'));
    tempDirs.push(cwd);
    const { transportFactory, calls } = createStandInCodexHarness({
      discoveredMcp: [{ name: 'reader' }],
      mcpInventory: () => ({ data: [{ name: 'reader', tools: { read: {} } }] }),
    });
    const registry = new ProviderRegistry();
    registry.register(new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.169.0' }), mcpReadToolsProvider: () => ({ reader: ['read'] }) }));
    try {
      const session = await registry.openSession({
        sessionId: 'reader', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local',
        config: { model: 'standin', policy: 'workspace', trustRuntime: false, mcpRead: ['reader'] },
      });
      expect((await session.dispatchTurn({ operationId: 'op-reader', orderingScope: 'one', fencingEpoch: 1, text: 'Read' }, { emit: () => undefined })).state).toBe('finished');
      expect(calls.find(c => c.method === 'thread/fork')!.params.config.mcp_servers.reader).toEqual({ enabled: true, enabled_tools: ['read'] });
      expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(1);
    } finally { await registry.disposeAll(); }
  });

  it('enforces ephemeral-helper visibility (ephemeral: true, no thread/name/set) and distinct pools per confinement/config', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-pools-'));
    tempDirs.push(cwd);

    // Pool key covers all 11 security/behavior fields deterministically
    const baseFields = {
      binaryId: 'bin-a',
      confinementMode: 'standard-local' as const,
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      network: 'off',
      cwd,
      allowedRootsHash: hashCanonicalList([cwd]),
      mcpConfigHash: hashCanonicalConfig({ mcp: [] }),
      accountIdentity: 'meta-a',
      model: 'gpt-5-codex',
      serviceTier: 'default',
    };
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, confinementMode: 'project-restricted' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, sandbox: 'danger-full-access' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, approvalPolicy: 'never' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, network: 'on' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, mcpConfigHash: hashCanonicalConfig({ mcp: ['github'] }) }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, accountIdentity: 'meta-b' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, model: 'gpt-5-mini' }));
    expect(computeCodexPoolKey(baseFields)).not.toBe(computeCodexPoolKey({ ...baseFields, serviceTier: 'priority' }));

    const { transportFactory, calls } = createStandInCodexHarness();
    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [] }),
    });

    // Ephemeral helper: MUST pass ephemeral: true and skip thread/name/set
    const helper = await driver.openSession({
      sessionId: 'codex-helper-1',
      provider: 'codex',
      cwd,
      visibility: 'ephemeral-helper',
      confinement: 'standard-local',
      title: 'Shared Project One-Shot',
    });
    const helperRes = await helper.dispatchTurn(
      { operationId: 'h-op-1', orderingScope: 'hs1', fencingEpoch: 1, text: 'Summarize once' },
      { emit: () => undefined },
    );
    expect(helperRes.state).toBe('finished');
    const helperStart = calls.find((c) => c.method === 'thread/start');
    expect(helperStart!.params.ephemeral).toBe(true);
    expect(calls.some(c => c.method === 'thread/fork')).toBe(false);
    expect(calls.filter((c) => c.method === 'thread/name/set')).toHaveLength(0);

    // Two Standard Local sessions share 1 pooled PID, while Project Restricted gets a DISTINCT pooled PID!
    const stdA = await driver.openSession({ sessionId: 'std-a', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
    const stdB = await driver.openSession({ sessionId: 'std-b', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
    const restricted = await driver.openSession({ sessionId: 'res-c', provider: 'codex', cwd, visibility: 'durable', confinement: 'project-restricted' });

    await stdA.dispatchTurn({ operationId: 'sa-1', orderingScope: 'sa', fencingEpoch: 1, text: 'hi a' }, { emit: () => undefined });
    await stdB.dispatchTurn({ operationId: 'sb-1', orderingScope: 'sb', fencingEpoch: 1, text: 'hi b' }, { emit: () => undefined });
    await restricted.dispatchTurn({ operationId: 'rc-1', orderingScope: 'rc', fencingEpoch: 1, text: 'hi c' }, { emit: () => undefined });

    const pidStdA = (stdA as any).poolPid;
    const pidStdB = (stdB as any).poolPid;
    const pidRestricted = (restricted as any).poolPid;

    expect(pidStdA).toBe(pidStdB);
    expect(pidRestricted).not.toBe(pidStdA);
    expect(driver.pool.activePoolCount()).toBe(2);

    // Prewarm invariant: NEVER calls thread/start prior to adoption
    const startsBeforeWarm = calls.filter((c) => c.method === 'thread/start').length;
    const warm = await driver.prewarm({ cwd, confinement: 'trusted' });
    expect(warm.threadStarted).toBe(false);
    expect(calls.filter((c) => c.method === 'thread/start').length).toBe(startsBeforeWarm);
    await warm.dispose();

    await driver.dispose();
  });

  it.each(['wrong', 'matching', 'silent'])('reconciles Stop during turn/start only against its own terminal (%s)', async scenario => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-start-'));
    tempDirs.push(cwd);
    let ready!: () => void, proceed!: () => void;
    const request = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { proceed = resolve; });
    const { calls, transportFactory } = createStandInCodexHarness({
      interruptReplyFirst: scenario === 'silent', onTurnStart: () => undefined,
      beforeStartReply: async (server, threadId, turnId) => {
        ready();
        await gate;
        server.emitNotification('turn/interrupted', { threadId, turn: { id: scenario === 'matching' ? turnId : 'stale' } });
      },
    });
    const driver = new CodexV3Driver({ transportFactory, closeInterruptTimeoutMs: 100, schemaValidator: async () => ({ version: '0.167.0' }) });
    const session = await driver.openSession({ sessionId: 'start', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
    const pending = session.dispatchTurn({ operationId: 'one', orderingScope: 's', fencingEpoch: 1, text: 'first' }, { emit: () => undefined });
    await request;
    const receipt = await session.cancelTurn('one', { cooperative: true });
    proceed();
    expect(receipt.executionEnded).toBe(false);
    const result = await pending;
    expect(result).toMatchObject(scenario === 'silent'
      ? { state: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed' }
      : { state: 'interrupted', executionEnded: true, resourceState: 'release_pending' });
    expect(calls.filter(c => c.method === 'turn/interrupt')).toHaveLength(scenario === 'matching' ? 0 : 1);
    await session.close();
    expect(calls.filter(c => c.method === 'thread/unsubscribe' && c.params.threadId === session.nativeId)).toHaveLength(scenario === 'silent' ? 0 : 1);
  });

  it('keeps the pooled turn active after the interrupt RPC until the matching end notification, then accepts the next input', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-stop-'));
    tempDirs.push(cwd);
    let started!: () => void, completeFirst!: () => void, wrong!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const { transportFactory, calls } = createStandInCodexHarness({
      interruptReplyFirst: true,
      onTurnStart: ({ text, server, threadId, complete }) => {
        if (text !== 'one') { complete(); return; }
        wrong = () => server.emitNotification('turn/interrupted', { threadId, turn: { id: 'a-different-turn' } });
        completeFirst = () => complete('interrupted');
        started();
      },
    });
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.167.0' }) });
    const session = await driver.openSession({ sessionId: 'delay', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
    const send = (text: string, n: number) => session.dispatchTurn({ operationId: text, orderingScope: 'same', fencingEpoch: n, text }, { emit: () => undefined });
    let ended = false;
    const first = send('one', 1).then(result => { ended = true; return result; });
    await ready;
    const receipt = await session.cancelTurn('one', { cooperative: true });
    expect(receipt.executionEnded).toBe(false);
    wrong();
    await new Promise(resolve => setImmediate(resolve));
    expect(ended).toBe(false);
    completeFirst();
    expect(await first).toMatchObject({ state: 'interrupted', executionEnded: true, resourceState: 'release_pending' });
    expect((await send('two', 2)).state).toBe('finished');
    expect(calls.filter(c => c.method === 'turn/interrupt')).toHaveLength(1);
    await session.close();
  });

  it('isolates sibling cancelTurn via turn/interrupt so stopping Chat A leaves sibling Chat B running on the same pooled process', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-sibling-'));
    tempDirs.push(cwd);

    const turnStartedSignals = new Map<string, () => void>();
    const chatAStarted = new Promise<void>((r) => turnStartedSignals.set('A', r));
    const chatBStarted = new Promise<void>((r) => turnStartedSignals.set('B', r));
    let completeChatB!: () => void;

    const { transportFactory, calls, servers } = createStandInCodexHarness({
      onTurnStart: ({ text, complete }) => {
        if (text === 'Long task A') {
          turnStartedSignals.get('A')?.();
          // Stays running until interrupted
        } else if (text === 'Sibling task B') {
          turnStartedSignals.get('B')?.();
          completeChatB = () => complete('completed', 'Sibling B finished cleanly!');
        }
      },
    });

    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });

    const chatA = await driver.openSession({ sessionId: 'chat-a', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', title: 'Chat A' });
    const chatB = await driver.openSession({ sessionId: 'chat-b', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', title: 'Chat B' });

    const pA = chatA.dispatchTurn({ operationId: 'op-a', orderingScope: 'sa', fencingEpoch: 1, text: 'Long task A' }, { emit: () => undefined });
    const pB = chatB.dispatchTurn({ operationId: 'op-b', orderingScope: 'sb', fencingEpoch: 1, text: 'Sibling task B' }, { emit: () => undefined });

    await Promise.all([chatAStarted, chatBStarted]);

    // Both chats share the exact same pooled server PID!
    const sharedPid = (chatA as any).poolPid as number;
    expect((chatB as any).poolPid).toBe(sharedPid);

    // Cancel Chat A -> sends turn/interrupt ONLY for Chat A; pooled server stays alive!
    const cancelRes = await chatA.cancelTurn('op-a', { cooperative: true, reason: 'User stopped Chat A' });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.cooperative).toBe(true);

    const resA = await pA;
    expect(resA.state).toBe('interrupted');

    const interrupts = calls.filter((c) => c.method === 'turn/interrupt');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0]!.params.threadId).toBe(chatA.nativeId);
    expect(servers.get(sharedPid)!.isClosed()).toBe(false);

    // Sibling Chat B completes undisturbed on the same pooled server!
    completeChatB();
    const resB = await pB;
    expect(resB.state).toBe('finished');
    expect(resB.text).toBe('Sibling B finished cleanly!');

    await driver.dispose();
  });

  it('carries real-turn fixes: releaseEmpty guard, dynamicTools + toolBridge on resume, plugin-owned MCP dummy transport, outputDelta quiet filter, elicitation, foreign thread refusal, and model reroute fail-closed', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-fixes-'));
    tempDirs.push(cwd);

    // Fix X1: outputDelta quiet filter
    expect(codexQuiet('item/commandExecution/outputDelta')).toBe(true);
    expect(codexQuiet('item/agentMessage/delta')).toBe(false);

    const noSaved = new Set(['empty-thread-1', 'committed-thread-2']);
    let foreignReqErrorCode: number | undefined;
    let toolCallResponse: any;
    let elicitationResponse: any;

    const { transportFactory, calls } = createStandInCodexHarness({
      noSavedThreadIds: noSaved,
      discoveredMcp: [
        { name: 'plugin_only_srv', configured: false },
        { name: 'user_srv', configured: true },
      ],
      onTurnStart: async ({ server, threadId, turnId, text, complete }) => {
        if (text === 'Run checks') {
          // Quiet outputDelta should produce zero diagnostics
          server.emitNotification('item/commandExecution/outputDelta', { threadId, turnId, delta: 'chunk' });

          // Fix X9: Foreign/subagent thread request MUST be refused fail-closed (-32003)!
          const foreign = await server.sendServerRequest(901, 'item/commandExecution/requestApproval', { threadId: 'subagent-foreign-99', turnId: 't-99', command: 'whoami' });
          foreignReqErrorCode = foreign.error?.code;

          // Fix X8: Dynamic tool call returns text + picture data URL
          const toolCall = await server.sendServerRequest(902, 'item/tool/call', {
            threadId,
            turnId,
            callId: 'call-pic-1',
            tool: `${CODEX_HOST_TOOL_PREFIX}inspect_screen`,
            arguments: { target: 'main' },
          });
          toolCallResponse = toolCall.result;

          // Fix X6: Unauthorized MCP server elicitation is declined fail-closed by codex-elicitation.ts
          const elicit = await server.sendServerRequest(903, ELICITATION_METHOD, {
            threadId,
            turnId,
            serverName: 'unlisted_srv',
            mode: 'form',
            message: 'Enter token',
            requestedSchema: { type: 'object', properties: {} },
          });
          elicitationResponse = elicit.result;

          complete('completed', 'Checks done');
        } else if (text === 'Trigger reroute') {
          server.emitNotification('model/rerouted', { threadId, fromModel: 'gpt-5-codex', toModel: 'gpt-4o-mini' });
        } else {
          complete('completed', 'OK');
        }
      },
    });

    const identityRules = new IdentityRules();
    const driver = new CodexV3Driver({
      transportFactory,
      identityRules,
      cards: new CardAndApprovalManager(),
      schemaValidator: async () => ({ version: '0.167.0' }),
      toolBridgeProvider: () => ({ command: 'node', args: ['bridge.mjs'], env: { BRIDGE_TOKEN: 'standin' } }),
    });

    // 1. Resume existing thread with new host tool -> calls thread/resume(excludeTurns: true) + attaches stdio toolBridge!
    const resumedSession = await driver.openSession({
      sessionId: 'codex-resumed-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      nativeId: 'existing-thread-42',
      config: { model: 'standin', policy: 'workspace', trustRuntime: false, grants: ['plugins'] },
      hostTools: ['old_tool'],
    });

    const events: ProviderTurnEvent[] = [];
    const res1 = await resumedSession.dispatchTurn(
      { operationId: 'op-r1', orderingScope: 'sr1', fencingEpoch: 1, text: 'Run checks', hostToolNames: ['inspect_screen'] },
      {
        emit: (e) => events.push(e),
        invokeHostTool: async (call) => ({
          callId: call.callId,
          success: true,
          text: 'Captured view',
          pictures: [{ name: 'view.png', mimeType: 'image/png', data: 'iVBORw0KGgo=', bytes: 8 }],
        }),
      },
    );
    expect(res1.state).toBe('finished');
    const resumeCall = calls.find((c) => c.method === 'thread/resume' && c.params.threadId === 'existing-thread-42');
    expect(resumeCall).toBeTruthy();
    expect(resumeCall!.params.excludeTurns).toBe(true);
    // Fix X8: stdio toolBridge attached for resumed thread lacking inspect_screen
    expect(resumeCall!.params.config.mcp_servers[CODEX_TOOL_BRIDGE_NAME]).toBeTruthy();
    // Fix X5: plugin-owned MCP server disabled with dummy transport
    expect(resumeCall!.params.config.mcp_servers.plugin_only_srv).toEqual({ enabled: false, command: 'agentic-os-disabled' });
    expect(calls.some(c => c.method === 'mcpServerStatus/list' && !c.params.threadId)).toBe(true);
    // Fix X9: foreign thread request refused fail-closed
    expect(foreignReqErrorCode).toBe(-32003);
    // Fix X8: dynamic tool picture mapped to inputImage data URL
    expect(toolCallResponse.success).toBe(true);
    expect(toolCallResponse.contentItems[1]).toEqual({ type: 'inputImage', imageUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    // Fix X6: unauthorized elicitation declined
    expect(elicitationResponse).toEqual({ action: 'decline', content: null, _meta: null });
    // Fix X1: zero noisy diagnostics from outputDelta
    expect(events.some((e) => e.kind === 'diagnostic' && e.text.includes('outputDelta'))).toBe(false);

    // 2. Model reroute below Trusted fails closed (`state: 'unknown'`)
    const rerouteRes = await resumedSession.dispatchTurn(
      { operationId: 'op-r2', orderingScope: 'sr1', fencingEpoch: 2, text: 'Trigger reroute' },
      { emit: () => undefined },
    );
    expect(rerouteRes.state).toBe('unknown');
    expect(rerouteRes.error).toContain('Unexpected model reroute');

    // 3. Fix X2: `releaseEmpty` guard — empty uncommitted thread recovers cleanly, committed thread refuses silent fork!
    identityRules.seed('empty-sess', { nativeId: 'empty-thread-1', hadAcknowledgedOrUnknownTurn: false });
    const emptySess = await driver.openSession({
      sessionId: 'empty-sess',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      nativeId: 'empty-thread-1',
    });
    // Reset seeded flag to false (openSession seeds true by default for pre-existing nativeIds unless explicitly uncommitted)
    identityRules.seed('empty-sess', { nativeId: 'empty-thread-1', hadAcknowledgedOrUnknownTurn: false });
    const emptyRecovery = await emptySess.dispatchTurn(
      { operationId: 'op-emp-1', orderingScope: 'semp', fencingEpoch: 1, text: 'Hello after empty' },
      { emit: () => undefined },
    );
    expect(emptyRecovery.state).toBe('finished');
    expect(emptySess.nativeId).not.toBe('empty-thread-1');

    const committedSess = await driver.openSession({
      sessionId: 'committed-sess',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      nativeId: 'committed-thread-2',
    });
    const committedFail = await committedSess.dispatchTurn(
      { operationId: 'op-com-1', orderingScope: 'scom', fencingEpoch: 1, text: 'Must not fork' },
      { emit: () => undefined },
    );
    expect(committedFail.state).toBe('failed');
    expect(committedSess.nativeId).toBe('committed-thread-2');

    await driver.dispose();
  });

  it('sends accept for one allowed command and one shown file change (2026-12-30)', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-once-'));
    tempDirs.push(cwd);
    const replies: any[] = [], seen: ProviderControlRequest[] = [];
    const { transportFactory } = createStandInCodexHarness({
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        replies.push(await server.sendServerRequest(1201, 'item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd-1', command: 'npm.cmd test', reason: 'Run the tests' }));
        server.emitNotification('item/started', { threadId, turnId, item: { id: 'file-1', type: 'fileChange', status: 'inProgress', changes: [{ path: path.join(cwd, '..', 'other.txt'), kind: { type: 'add' }, diff: 'hello' }] } });
        replies.push(await server.sendServerRequest(1202, 'item/fileChange/requestApproval', { threadId, turnId, itemId: 'file-1', reason: 'Write outside' }));
        complete('completed', 'Done');
      },
    });
    const driver = new CodexV3Driver({ transportFactory, cards: new CardAndApprovalManager(), schemaValidator: async () => ({ version: '0.167.0' }) });
    const session = await driver.openSession({ sessionId: 'codex-once', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', config: { model: 'gpt-5-codex', policy: 'workspace', access: 'standard', approvals: 'scoped' } });
    const res = await session.dispatchTurn({ operationId: 'op-once', orderingScope: 'sonce', fencingEpoch: 1, text: 'Test it' }, {
      emit: () => undefined,
      requestControl: (req) => { seen.push(req); void driver.respondControl('codex-once', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' }); },
    });
    expect(res.state).toBe('finished');
    expect(seen.map((r) => r.decisions)).toEqual([['allow-once', 'deny', 'cancel'], ['allow-once', 'deny', 'cancel']]);
    expect(seen[0]!.parts).toMatchObject({ command: 'npm.cmd test', about: 'Run the tests' });
    expect(seen[1]!.detail).toContain('other.txt');
    expect(replies).toEqual([{ result: { decision: 'accept' } }, { result: { decision: 'accept' } }]);
    await driver.dispose();
  });

  it('reports a turn\'s own tokens from Codex\'s running thread total (2026-12-30: every Codex turn had read as no figure)', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-usage-')); tempDirs.push(cwd);
    const use = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 });
    const { transportFactory } = createStandInCodexHarness({
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        // the thread held 1000 in and 100 out before this turn, whose two calls are 300/20 and 500/30
        server.emitNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: use(1300, 700, 120), last: use(300, 200, 20), modelContextWindow: null } });
        server.emitNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: use(1800, 1100, 150), last: use(500, 400, 30), modelContextWindow: null } });
        complete('completed', 'Done');
      },
    });
    const driver = new CodexV3Driver({ transportFactory, cards: new CardAndApprovalManager(), schemaValidator: async () => ({ version: '0.180.0' }) });
    const session = await driver.openSession({ sessionId: 'codex-usage', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', config: { model: 'gpt-5-codex', policy: 'workspace', access: 'standard', approvals: 'scoped' } });
    const usage: any[] = [];
    await session.dispatchTurn({ operationId: 'op-usage', orderingScope: 'su', fencingEpoch: 1, text: 'Count' }, { emit: (e: any) => { if (e.kind === 'usage') usage.push(e); }, control: () => undefined } as any);
    expect(usage).toEqual([
      { kind: 'usage', inputTokens: 300, outputTokens: 20, totalTokens: 320, cachedTokens: 200, cacheWriteTokens: 0 },
      { kind: 'usage', inputTokens: 800, outputTokens: 50, totalTokens: 850, cachedTokens: 600, cacheWriteTokens: 0 },
    ]);
    // read as the turn's figure: the cached part is taken out of the fresh input
    expect(turnTokens('codex', undefined, usage.map((detail) => ({ text: V3_USAGE_TEXT, detail })))?.counts).toMatchObject({ input: 200, cacheRead: 600, output: 50, total: 850 });
  });

  it('B1: refuses allow-once where the card did not offer it (a command or file change it could not show)', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-b1-cmd-'));
    tempDirs.push(cwd);

    let cmdRpcReply: any;
    let fileRpcReply: any;

    const { transportFactory } = createStandInCodexHarness({
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        cmdRpcReply = await server.sendServerRequest(1001, 'item/commandExecution/requestApproval', {
          threadId,
          turnId,
          itemId: 'cmd-1',
          reason: 'Run outside sandbox',
        });
        fileRpcReply = await server.sendServerRequest(1002, 'item/fileChange/requestApproval', {
          threadId,
          turnId,
          itemId: 'file-1',
          reason: 'Write outside project',
        });
        complete('completed', 'Done');
      },
    });

    const cards = new CardAndApprovalManager();
    const driver = new CodexV3Driver({
      transportFactory,
      cards,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });

    const session = await driver.openSession({
      sessionId: 'codex-b1-cmd',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gpt-5-codex', policy: 'workspace', access: 'standard', approvals: 'scoped' },
    });

    const seenRequests: ProviderControlRequest[] = [];
    const allowOnceErrors: Error[] = [];
    const directAllowOnceErrors: Error[] = [];

    const res = await session.dispatchTurn(
      { operationId: 'op-b1-1', orderingScope: 'sb1', fencingEpoch: 1, text: 'Try escalations' },
      {
        emit: () => undefined,
        requestControl: (req, resolver) => {
          seenRequests.push(req);
          void (async () => {
            // Attempting allow-once via respondControl MUST throw
            try {
              await driver.respondControl('codex-b1-cmd', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
            } catch (err) {
              allowOnceErrors.push(err as Error);
            }
            // Even bypassing CardAndApprovalManager directly via resolver MUST throw FORBIDDEN and never send 'accept'!
            try {
              await resolver({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
            } catch (err) {
              directAllowOnceErrors.push(err as Error);
            }
            // Now send permitted decision: deny for command, cancel for file change
            const decision = seenRequests.length === 1 ? 'deny' : 'cancel';
            await driver.respondControl('codex-b1-cmd', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision });
          })();
        },
      },
    );

    expect(res.state).toBe('finished');
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]!.decisions).toEqual(['deny', 'cancel']);
    expect(seenRequests[1]!.decisions).toEqual(['deny', 'cancel']);
    expect(allowOnceErrors).toHaveLength(2);
    expect(directAllowOnceErrors).toHaveLength(2);
    expect(directAllowOnceErrors[0]!.message).toContain('widen runtime policy');
    expect(directAllowOnceErrors[1]!.message).toContain('widen runtime policy');
    expect(cmdRpcReply).toEqual({ result: { decision: 'decline' } });
    expect(fileRpcReply).toEqual({ result: { decision: 'cancel' } });

    await driver.dispose();
  });

  it('B1: enforces confinedGrant, answer-time canonicalGrant re-check, and secret-question refusal', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-b1-perm-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-outside-'));
    const safeSubdir = path.join(cwd, 'allowed-dir');
    const revokedSubdir = path.join(cwd, 'revoked-dir');
    fs.mkdirSync(safeSubdir, { recursive: true });
    fs.mkdirSync(revokedSubdir, { recursive: true });
    tempDirs.push(cwd, outsideDir);

    let dynamicProtectedRoots: string[] = [];
    let secretReply: any;
    let unconfinedReply: any;
    let confinedReply: any;
    let revokedReply: any;

    const { transportFactory } = createStandInCodexHarness({
      onTurnStart: async ({ server, threadId, turnId, complete }) => {
        // 1. Secret question MUST be refused immediately (-32602) without opening a control card!
        secretReply = await server.sendServerRequest(1101, 'item/tool/requestUserInput', {
          threadId,
          turnId,
          itemId: 'q-secret',
          questions: [{ id: 's1', question: 'Paste API secret', isSecret: true }],
        });

        // 2. Unconfined permission request (network enabled / outside workspace) MUST offer ONLY deny/cancel
        unconfinedReply = await server.sendServerRequest(1102, 'item/permissions/requestApproval', {
          threadId,
          turnId,
          itemId: 'perm-unconfined',
          reason: 'Network and outside dir',
          permissions: { network: { enabled: true }, fileSystem: { read: null, write: [outsideDir] } },
        });

        // 3. Confined permission request inside workspace -> offers allow-turn/deny and sends canonicalized fileSystem grant
        confinedReply = await server.sendServerRequest(1103, 'item/permissions/requestApproval', {
          threadId,
          turnId,
          itemId: 'perm-confined',
          reason: 'Scoped folder write',
          permissions: { fileSystem: { read: null, write: [path.join(safeSubdir, '.', 'file.txt')] } },
        });

        // 4. Confined at request time, then revoked before answer -> answer-time re-check MUST throw FORBIDDEN!
        revokedReply = await server.sendServerRequest(1104, 'item/permissions/requestApproval', {
          threadId,
          turnId,
          itemId: 'perm-revoked',
          reason: 'Soon-to-be-protected folder',
          permissions: { fileSystem: { read: null, write: [path.join(revokedSubdir, 'note.txt')] } },
        });

        complete('completed', 'Permissions checked');
      },
    });

    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      protectedRootsProvider: () => dynamicProtectedRoots,
    });

    const session = await driver.openSession({
      sessionId: 'codex-b1-perm',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gpt-5-codex', policy: 'workspace', access: 'standard', approvals: 'scoped' },
    });

    const events: ProviderTurnEvent[] = [];
    const seenRequests: ProviderControlRequest[] = [];
    let revokedError: Error | undefined;

    const res = await session.dispatchTurn(
      { operationId: 'op-b1-perm', orderingScope: 'sbp', fencingEpoch: 1, text: 'Test permissions' },
      {
        emit: (e) => events.push(e),
        requestControl: (req) => {
          seenRequests.push(req);
          const idx = seenRequests.length;
          void (async () => {
            if (idx === 1) {
              // Unconfined -> deny
              await driver.respondControl('codex-b1-perm', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'deny' });
            } else if (idx === 2) {
              // Confined -> allow-turn
              await driver.respondControl('codex-b1-perm', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-turn' });
            } else if (idx === 3) {
              // Revoke confinement BEFORE answering allow-turn!
              dynamicProtectedRoots = [revokedSubdir];
              try {
                await driver.respondControl('codex-b1-perm', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-turn' });
              } catch (err) {
                revokedError = err as Error;
              }
              await driver.respondControl('codex-b1-perm', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'deny' });
            }
          })();
        },
      },
    );

    expect(res.state).toBe('finished');
    // Secret question refused with -32602, never shown as a control card, and question text not leaked to diagnostics!
    expect(secretReply.error?.code).toBe(-32602);
    expect(seenRequests).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain('Paste API secret');
    // Unconfined offered ONLY deny/cancel and granted empty permissions
    expect(seenRequests[0]!.decisions).toEqual(['deny', 'cancel']);
    expect(unconfinedReply).toEqual({ result: { permissions: {}, scope: 'turn' } });
    // Confined offered allow-turn/deny and returned canonical resolved path (not raw './' spelling!)
    expect(seenRequests[1]!.decisions).toEqual(['allow-turn', 'deny']);
    const expectedCanonical = fs.realpathSync.native(safeSubdir);
    expect(confinedReply).toEqual({
      result: {
        permissions: { fileSystem: { read: null, write: [path.join(expectedCanonical, 'file.txt')] } },
        scope: 'turn',
      },
    });
    // Revoked at answer time threw FORBIDDEN and never sent widened grant
    expect(seenRequests[2]!.decisions).toEqual(['allow-turn', 'deny']);
    expect(revokedError?.message).toContain('no longer confined');
    expect(revokedReply).toEqual({ result: { permissions: {}, scope: 'turn' } });

    await driver.dispose();
  });

  it('B2/B3: separates pool keys by protected folders/tools/bridge, enforces pool cap 16 when all leases held, validates prewarm & host tools, handles close() during active turn, thread/name/set failure non-fatal, and post-write turn/start timeout -> unknown', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-b2b3-'));
    const protA = path.join(cwd, 'secret-a');
    const protB = path.join(cwd, 'secret-b');
    fs.mkdirSync(protA, { recursive: true });
    fs.mkdirSync(protB, { recursive: true });
    tempDirs.push(cwd);

    // 1. Pool key separation across protectedRoots, readOnlySubfolders, tools, toolBridge, policy, env
    const baseSpec = {
      sessionId: 'k-base',
      provider: 'codex' as const,
      cwd,
      visibility: 'durable' as const,
      confinement: 'standard-local' as const,
      protectedRoots: [protA],
      hostTools: ['tool_a'],
    };
    const baseConfig = { model: 'gpt-5-codex', policy: 'workspace' as const, access: 'standard' as const, approvals: 'scoped' as const, tools: ['node' as const] };
    const kBase = computeCodexPoolKey(buildCodexPoolKeyFields(baseSpec, baseConfig, {
      binaryId: 'bin-1',
      serviceTier: 'default',
      mcpLeftOut: [],
      protectedRoots: [protA],
      readOnlySubfolders: [protA],
      toolBridge: { command: 'node', args: ['bridge-a.mjs'] },
      envFingerprint: { routeAccount: 'chatgpt' },
      launchArgs: ['-c', 'a=1'],
    }));
    const kDiffProtected = computeCodexPoolKey(buildCodexPoolKeyFields(baseSpec, baseConfig, {
      binaryId: 'bin-1',
      serviceTier: 'default',
      mcpLeftOut: [],
      protectedRoots: [protB],
      readOnlySubfolders: [protA],
      toolBridge: { command: 'node', args: ['bridge-a.mjs'] },
      envFingerprint: { routeAccount: 'chatgpt' },
      launchArgs: ['-c', 'a=1'],
    }));
    const kDiffReadOnly = computeCodexPoolKey(buildCodexPoolKeyFields(baseSpec, baseConfig, {
      binaryId: 'bin-1',
      serviceTier: 'default',
      mcpLeftOut: [],
      protectedRoots: [protA],
      readOnlySubfolders: [protB],
      toolBridge: { command: 'node', args: ['bridge-a.mjs'] },
      envFingerprint: { routeAccount: 'chatgpt' },
      launchArgs: ['-c', 'a=1'],
    }));
    const kDiffTools = computeCodexPoolKey(buildCodexPoolKeyFields(baseSpec, { ...baseConfig, tools: ['git'] }, {
      binaryId: 'bin-1',
      serviceTier: 'default',
      mcpLeftOut: [],
      protectedRoots: [protA],
      readOnlySubfolders: [protA],
      toolBridge: { command: 'node', args: ['bridge-a.mjs'] },
      envFingerprint: { routeAccount: 'chatgpt' },
      launchArgs: ['-c', 'a=1'],
    }));
    const kDiffBridge = computeCodexPoolKey(buildCodexPoolKeyFields(baseSpec, baseConfig, {
      binaryId: 'bin-1',
      serviceTier: 'default',
      mcpLeftOut: [],
      protectedRoots: [protA],
      readOnlySubfolders: [protA],
      toolBridge: { command: 'node', args: ['bridge-b.mjs'] },
      envFingerprint: { routeAccount: 'chatgpt' },
      launchArgs: ['-c', 'a=1'],
    }));
    expect(kBase).not.toBe(kDiffProtected);
    expect(kBase).not.toBe(kDiffReadOnly);
    expect(kBase).not.toBe(kDiffTools);
    expect(kBase).not.toBe(kDiffBridge);

    // 2. Pool cap (16) strictly enforced EVEN when all 16 leases are held!
    const capHarness = createStandInCodexHarness();
    const pool = new CodexServerPool({
      transportFactory: capHarness.transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      maxPools: 16,
    });
    const leases = [];
    for (let i = 0; i < 16; i += 1) {
      leases.push(await pool.acquire({
        binaryId: 'bin-cap',
        confinementMode: 'standard-local',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        network: 'off',
        cwd,
        allowedRootsHash: hashCanonicalList([cwd]),
        mcpConfigHash: hashCanonicalConfig({}),
        accountIdentity: `acct-${i}`,
        model: 'gpt-5-codex',
        serviceTier: 'default',
      }, []));
    }
    expect(pool.activePoolCount()).toBe(16);
    await expect(pool.acquire({
      binaryId: 'bin-cap',
      confinementMode: 'standard-local',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      network: 'off',
      cwd,
      allowedRootsHash: hashCanonicalList([cwd]),
      mcpConfigHash: hashCanonicalConfig({}),
      accountIdentity: 'acct-16-overflow',
      model: 'gpt-5-codex',
      serviceTier: 'default',
    }, [])).rejects.toThrow(/cap \(16\) reached/i);
    expect(pool.activePoolCount()).toBe(16);
    // Releasing one lease frees a slot for eviction, still capped at 16
    leases[0]!.release();
    const lease17 = await pool.acquire({
      binaryId: 'bin-cap',
      confinementMode: 'standard-local',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      network: 'off',
      cwd,
      allowedRootsHash: hashCanonicalList([cwd]),
      mcpConfigHash: hashCanonicalConfig({}),
      accountIdentity: 'acct-16-overflow',
      model: 'gpt-5-codex',
      serviceTier: 'default',
    }, []);
    expect(pool.activePoolCount()).toBe(16);
    lease17.release();
    for (const l of leases.slice(1)) l.release();
    await pool.disposeAll();

    // 3. Prewarm for Project Restricted passes full restricted launch args (NEVER empty []) & refuses when probe fails
    const warmSpawns: CodexTransportSpawnSpec[] = [];
    const warmHarness = createStandInCodexHarness();
    const restrictedDriver = new CodexV3Driver({
      transportFactory: async (spec) => {
        warmSpawns.push(spec);
        return warmHarness.transportFactory(spec);
      },
      schemaValidator: async () => ({ version: '0.167.0' }),
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'mxc ok', checks: [] }),
    });
    const warm = await restrictedDriver.prewarm({ cwd, confinement: 'project-restricted', protectedRoots: [protA] });
    expect(warm.threadStarted).toBe(false);
    expect(warmSpawns).toHaveLength(1);
    expect(warmSpawns[0]!.launchArgs.length).toBeGreaterThan(0);
    await warm.dispose();
    await restrictedDriver.dispose();

    const failingProbeDriver = new CodexV3Driver({
      transportFactory: warmHarness.transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      restrictedProbeRunner: async () => ({ ok: false, at: new Date().toISOString(), detail: 'no AppContainer', checks: [] }),
    });
    await expect(failingProbeDriver.prewarm({ cwd, confinement: 'project-restricted' })).rejects.toThrow(/Project Restricted is not available/i);
    await failingProbeDriver.dispose();

    // 4. thread/name/set failure is non-fatal, ungranted host tool call is refused, close() during active turn does not hang, and turn/start timeout -> unknown!
    let ungrantedReply: any;
    const invokedHostTools: string[] = [];
    let shouldTimeoutTurnStart = false;
    let holdActiveTurn = false;
    let activeTurnEntered!: () => void;
    const activeTurnEnteredPromise = new Promise<void>((r) => { activeTurnEntered = r; });

    const diagHarness = createStandInCodexHarness({
      failThreadNameSet: true,
      hangTurnInterrupt: true,
      failTurnStart: () => (shouldTimeoutTurnStart ? new Error("Codex RPC 'turn/start' timed out after 30000 ms.") : undefined),
      onTurnStart: async ({ server, threadId, turnId, text, complete }) => {
        if (text === 'Check nonfatal and ungranted') {
          ungrantedReply = await server.sendServerRequest(1201, 'item/tool/call', {
            threadId,
            turnId,
            callId: 'c-ungranted',
            tool: `${CODEX_HOST_TOOL_PREFIX}secret_admin_tool`,
            arguments: {},
          });
          complete('completed', 'Survived thread/name/set failure');
        } else if (holdActiveTurn) {
          activeTurnEntered();
          // Intentionally never completes until session.close() aborts it!
        } else {
          complete('completed', 'OK');
        }
      },
    });

    const diagDriver = new CodexV3Driver({
      transportFactory: diagHarness.transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      closeInterruptTimeoutMs: 50,
    });

    const sess = await diagDriver.openSession({
      sessionId: 'codex-diag-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      title: 'Title That Fails Sync',
      hostTools: ['allowed_tool'],
    });

    const diagEvents: ProviderTurnEvent[] = [];
    const rOk = await sess.dispatchTurn(
      { operationId: 'op-diag-1', orderingScope: 'sd', fencingEpoch: 1, text: 'Check nonfatal and ungranted' },
      {
        emit: (e) => diagEvents.push(e),
        invokeHostTool: async (call) => {
          invokedHostTools.push(call.toolName);
          return { callId: call.callId, success: true, text: 'ran' };
        },
      },
    );
    expect(rOk.state).toBe('finished');
    expect(rOk.text).toBe('Survived thread/name/set failure');
    expect(diagEvents.some((e) => e.kind === 'diagnostic' && e.text.includes('thread/name/set'))).toBe(true);
    expect(ungrantedReply.result.success).toBe(false);
    expect(invokedHostTools).toEqual([]);

    // Honest cancelTurn with unknown operationId MUST NOT claim resourcesReleased: true
    const unknownCancel = await sess.cancelTurn('nonexistent-op');
    expect(unknownCancel.cancelled).toBe(false);
    expect(unknownCancel.resourcesReleased).toBe(false);

    // Post-write turn/start timeout MUST settle as unknown (`executionEnded: false`, `release_unconfirmed`), NEVER failed!
    shouldTimeoutTurnStart = true;
    const rTimeout = await sess.dispatchTurn(
      { operationId: 'op-diag-timeout', orderingScope: 'sd', fencingEpoch: 2, text: 'Timeout turn/start' },
      { emit: () => undefined },
    );
    expect(rTimeout.state).toBe('unknown');
    expect(rTimeout.executionEnded).toBe(false);
    expect(rTimeout.resourceState).toBe('release_unconfirmed');
    shouldTimeoutTurnStart = false;

    // Fault 9: close() while a turn is active with unconfirmed interrupt MUST settle as `unknown` (never `interrupted`)
    // and keep the pool lease held until completion/exit is evidenced!
    holdActiveTurn = true;
    const inflightTurn = sess.dispatchTurn(
      { operationId: 'op-diag-hang', orderingScope: 'sd', fencingEpoch: 3, text: 'Stuck turn' },
      { emit: () => undefined },
    );
    await activeTurnEnteredPromise;
    await sess.close('closing active turn');
    const closedResult = await inflightTurn;
    expect(closedResult.state).toBe('unknown');
    expect(closedResult.executionEnded).toBe(false);
    expect(closedResult.resourceState).toBe('release_unconfirmed');
    expect(diagDriver.pool.inspectPools()[0]!.leases).toBe(1);
    expect(diagDriver.pool.inspectPools()[0]!.unconfirmedLeases).toBe(1);

    await diagDriver.dispose();
  });

  it('Fault 9: closing during an unconfirmed active turn settles unknown, holds pool lease against reuse/eviction, and releases once completion or exit is evidenced', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-fault9-'));
    tempDirs.push(cwd);

    // Part A: Release upon actual `turn/completed` / `turn/interrupted` receipt!
    let stuckServer!: StandInCodexServerControl;
    let stuckThreadId = '';
    let stuckTurnId = '';
    let enteredTurnA!: () => void;
    const enteredTurnAPromise = new Promise<void>((r) => { enteredTurnA = r; });

    const harnessA = createStandInCodexHarness({
      hangTurnInterrupt: true,
      onTurnStart: ({ server, threadId, turnId, text, complete }) => {
        if (text === 'Long unconfirmed turn A') {
          stuckServer = server;
          stuckThreadId = threadId;
          stuckTurnId = turnId;
          enteredTurnA();
          // Intentionally does NOT complete until explicitly triggered below
        } else {
          complete('completed', `Done: ${text}`);
        }
      },
    });

    const poolA = new CodexServerPool({
      transportFactory: harnessA.transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      maxPools: 1,
    });
    const driverA = new CodexV3Driver({
      pool: poolA,
      schemaValidator: async () => ({ version: '0.167.0' }),
      closeInterruptTimeoutMs: 40,
    });

    const sessA = await driverA.openSession({
      sessionId: 'codex-f9-a',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });

    const pTurnA = sessA.dispatchTurn(
      { operationId: 'op-f9-a', orderingScope: 'sf9a', fencingEpoch: 1, text: 'Long unconfirmed turn A' },
      { emit: () => undefined },
    );
    await enteredTurnAPromise;

    await sessA.close('user closed session mid-turn');
    const resA = await pTurnA;

    // 1. Settled as `unknown` (`executionEnded: false`, `release_unconfirmed`) — NEVER `interrupted`!
    expect(resA.state).toBe('unknown');
    expect(resA.executionEnded).toBe(false);
    expect(resA.resourceState).toBe('release_unconfirmed');

    // 2. Pool lease MUST remain held and marked unconfirmed!
    expect(poolA.inspectPools()).toHaveLength(1);
    expect(poolA.inspectPools()[0]!.leases).toBe(1);
    expect(poolA.inspectPools()[0]!.unconfirmedLeases).toBe(1);

    // 3. Another session on the SAME poolKey CANNOT reuse the unconfirmed server while held!
    const sessB = await driverA.openSession({
      sessionId: 'codex-f9-b',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const blockedSameKey = await sessB.dispatchTurn(
      { operationId: 'op-f9-b-blocked', orderingScope: 'sf9b', fencingEpoch: 1, text: 'Try reuse while unconfirmed' },
      { emit: () => undefined },
    );
    expect(blockedSameKey.state).toBe('failed');
    expect(blockedSameKey.error).toMatch(/unconfirmed active lease/i);

    // 4. Another session on a DIFFERENT poolKey CANNOT evict the occupied pool slot (`maxPools: 1`)!
    const sessC = await driverA.openSession({
      sessionId: 'codex-f9-c',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
    });
    const blockedCap = await sessC.dispatchTurn(
      { operationId: 'op-f9-c-blocked', orderingScope: 'sf9c', fencingEpoch: 1, text: 'Try evict while unconfirmed' },
      { emit: () => undefined },
    );
    expect(blockedCap.state).toBe('failed');
    expect(blockedCap.error).toMatch(/pool cap \(1\) reached/i);

    // 5. Once actual `turn/interrupted` receipt arrives for Session A's turn, the pool lease is released!
    const writerRelease = () => harnessA.calls.filter(c => c.method === 'thread/unsubscribe' && c.params.threadId === stuckThreadId);
    stuckServer.emitNotification('turn/completed', { threadId: stuckThreadId, turn: { id: 'stale' } });
    stuckServer.emitNotification('turn/interrupted', { threadId: stuckThreadId });
    expect(poolA.inspectPools()[0]!.unconfirmedLeases).toBe(1);
    expect(writerRelease()).toHaveLength(0);
    stuckServer.emitNotification('turn/interrupted', { threadId: stuckThreadId, turn: { id: stuckTurnId } });
    expect(writerRelease()).toHaveLength(1);
    expect(poolA.inspectPools()[0]!.leases).toBe(0);
    expect(poolA.inspectPools()[0]!.unconfirmedLeases).toBe(0);

    // Now Session B can reuse the released pool cleanly!
    const resB = await sessB.dispatchTurn(
      { operationId: 'op-f9-b-ok', orderingScope: 'sf9b', fencingEpoch: 2, text: 'Run after release' },
      { emit: () => undefined },
    );
    expect(resB.state).toBe('finished');
    expect(resB.text).toBe('Done: Run after release');
    await driverA.dispose();

    // Part B: Release upon server process exit!
    let exitServer!: StandInCodexServerControl;
    let enteredTurnX!: () => void;
    const enteredTurnXPromise = new Promise<void>((r) => { enteredTurnX = r; });

    const harnessB = createStandInCodexHarness({
      hangTurnInterrupt: true,
      onTurnStart: ({ server, text, complete }) => {
        if (text === 'Wait for server exit') {
          exitServer = server;
          enteredTurnX();
        } else {
          complete('completed', `Fresh: ${text}`);
        }
      },
    });
    const poolB = new CodexServerPool({
      transportFactory: harnessB.transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      maxPools: 1,
    });
    const driverB = new CodexV3Driver({
      pool: poolB,
      schemaValidator: async () => ({ version: '0.167.0' }),
      closeInterruptTimeoutMs: 40,
    });
    const sessX = await driverB.openSession({
      sessionId: 'codex-f9-exit-x',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const pTurnX = sessX.dispatchTurn(
      { operationId: 'op-f9-x', orderingScope: 'sf9x', fencingEpoch: 1, text: 'Wait for server exit' },
      { emit: () => undefined },
    );
    await enteredTurnXPromise;
    await sessX.close('closing before exit');
    const resX = await pTurnX;
    expect(resX.state).toBe('unknown');
    expect(poolB.inspectPools()[0]!.leases).toBe(1);

    // Simulate actual process exit -> lease released and dead entry removed!
    exitServer.emitExit(0, null);
    expect(poolB.activePoolCount()).toBe(0);

    const sessY = await driverB.openSession({
      sessionId: 'codex-f9-exit-y',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const resY = await sessY.dispatchTurn(
      { operationId: 'op-f9-y', orderingScope: 'sf9y', fencingEpoch: 1, text: 'After server exit' },
      { emit: () => undefined },
    );
    expect(resY.state).toBe('finished');
    expect(resY.text).toBe('Fresh: After server exit');
    await driverB.dispose();
  });

  it('keeps streamed replies and completion-only messages as text, once per item, alongside real tool results', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-messages-'));
    tempDirs.push(cwd);
    const { transportFactory } = createStandInCodexHarness({
      onTurnStart: ({ server, threadId, turnId }) => {
        const delta = (itemId: string, text: string) => server.emitNotification('item/agentMessage/delta', { threadId, turnId, itemId, delta: text });
        const finish = (id: string, text: string) => server.emitNotification('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text } });
        delta('intro', 'Checking');
        delta('intro', ' now.\n');
        finish('intro', 'Checking now.\n');
        const item = { type: 'commandExecution', id: 'read', command: 'status' };
        server.emitNotification('item/started', { threadId, turnId, item });
        server.emitNotification('item/completed', { threadId, turnId, item: { ...item, status: 'completed', aggregatedOutput: 'ok' } });
        finish('answer', 'The final answer.');
        finish('answer', 'The final answer.');
        delta('end', '\nTwo');
        finish('end', '\nTwo words.');
        server.emitNotification('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      },
    });
    const driver = new CodexV3Driver({ transportFactory, schemaValidator: async () => ({ version: '0.167.0' }) });
    try {
      const session = await driver.openSession({ sessionId: 'codex-messages', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' });
      for (const sequence of [1, 2]) {
        const events: ProviderTurnEvent[] = [];
        const result = await session.dispatchTurn(
          { operationId: 'op-message-' + sequence, orderingScope: 'messages', fencingEpoch: 1, text: 'Check once' },
          { emit: e => events.push(e) },
        );
        const expected = 'Checking now.\nThe final answer.\nTwo words.';
        expect(events.filter(e => e.kind === 'tool').map(e => [e.phase, e.callId, e.tool])).toEqual([['call', 'read', 'status'], ['result', 'read', 'status']]);
        expect(events.filter(e => e.kind === 'text').map(e => e.text).join('')).toBe(expected);
        expect(result).toMatchObject({ state: 'finished', text: expected });
      }
    } finally {
      await driver.dispose();
    }
  });

  it('handles non-fatal renameTitle failure, observes passive compaction (contextCompaction & thread/compacted), and returns UNSUPPORTED_CAPABILITY for fork/rewind/compact', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-lifecycle-'));
    tempDirs.push(cwd);

    const { transportFactory } = createStandInCodexHarness({
      failThreadNameSet: true,
      onTurnStart: ({ server, threadId, turnId, complete }) => {
        server.emitNotification('item/completed', { threadId, turnId, item: { id: 'cmp-1', type: 'contextCompaction' } });
        server.emitNotification('thread/compacted', { threadId });
        complete('completed', 'Compacted turn done');
      },
    });
    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });
    const session = await driver.openSession({
      sessionId: 'codex-life-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      title: 'Initial Title',
    });

    const events: ProviderTurnEvent[] = [];
    const res = await session.dispatchTurn(
      { operationId: 'op-life-1', orderingScope: 'sl1', fencingEpoch: 1, text: 'Trigger compaction' },
      { emit: (e) => events.push(e) },
    );
    expect(res.state).toBe('finished');
    expect(events.filter((e) => e.kind === 'compacted')).toHaveLength(2);

    // Unsupported thread/name/set on renameTitle MUST be non-fatal and return honest { synced: false, title }!
    const renamed = await driver.renameTitle('codex-life-1', 'Updated Title');
    expect(renamed).toEqual({ synced: false, title: 'Updated Title' });

    // fork, rewind, compact keep capabilities false and throw structured UNSUPPORTED_CAPABILITY
    expect(driver.capabilities.fork).toBe(false);
    expect(driver.capabilities.rewind).toBe(false);
    expect(driver.capabilities.compact).toBe(false);
    await expect(driver.forkSession('codex-life-1', { newSessionId: 'f1' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'fork' });
    await expect(driver.rewindSession('codex-life-1', { steps: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'rewind' });
    await expect(driver.compactSession('codex-life-1')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'compact' });
    await expect(session.fork!({ newSessionId: 'f2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'fork' });
    await expect(session.rewind!({ steps: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'rewind' });
    await expect(session.compact!()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'compact' });

    await driver.dispose();
  });

  it('check-codex.mjs refuses without --i-have-robins-ok, passes --dry-run (liveExecutionWired), and verifies --check-wiring with zero CLI spawns', () => {
    const script = path.resolve(process.cwd(), 'scripts', 'live-checks', 'check-codex.mjs');
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-check-codex-runner-'));
    tempDirs.push(workdir);

    let refusedCode: number | undefined;
    try {
      execFileSync(process.execPath, [script, '--workdir', workdir], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err: any) {
      refusedCode = err.status;
      expect(String(err.stderr)).toContain('--i-have-robins-ok');
    }
    expect(refusedCode).toBe(2);

    const dryOut = execFileSync(process.execPath, [script, '--dry-run', '--workdir', workdir], { encoding: 'utf8' });
    const dryPlan = JSON.parse(dryOut);
    expect(dryPlan.check).toBe('LIVE-CHECK-1-CODEX');
    expect(dryPlan.mode).toBe('dry-run');
    expect(dryPlan.liveExecutionWired).toBe(true);
    expect(dryPlan.approvalFlagRequiredForLive).toBe('--i-have-robins-ok');

    const wiringOut = execFileSync(process.execPath, ['--import', 'tsx', script, '--check-wiring'], { encoding: 'utf8' });
    const wiring = JSON.parse(wiringOut);
    expect(wiring.ok).toBe(true);
    expect(wiring.managedBoundToFacade).toBe(true);
    expect(wiring.routing).toBe('ready-v3-facade');
    expect(wiring.cliSpawned).toBe(false);
  });

  it('D1: sends per-turn vault context packs and direct images (capped at 4) ONLY when passed on turn input — never falls back to open spec on Turn 2+', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-inputs-'));
    tempDirs.push(cwd);

    const { transportFactory, calls } = createStandInCodexHarness();
    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });

    // Mirror production `ManagedSessions.baseOpenSpec` carrying Turn 1's context/images at session open.
    const session = await driver.openSession({
      sessionId: 'codex-inputs-1',
      config: { model: 'gpt-5.4', policy: 'workspace', trustRuntime: false },
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      context: { id: 'cx-0', text: '[CODEX SESSION VAULT]', submittedHash: 'h0', items: [] },
      images: ['/img/direct-1.png', '/img/direct-2.png'],
      attachmentImagesLeft: [{ name: 'left.png', bytes: 9_000_000, reason: 'size' }],
    });

    // Turn 1: explicit per-turn `input.context` and `input.images` + merges `attachmentImages` (capped at 4).
    const r1 = await session.dispatchTurn(
      {
        operationId: 'cx-op-1',
        orderingScope: 'cx',
        fencingEpoch: 1,
        text: 'turn one',
        context: { id: 'cx-0', text: '[CODEX SESSION VAULT]', submittedHash: 'h0', items: [] },
        images: ['/img/direct-1.png', '/img/direct-2.png'],
        attachmentImages: [
          { path: '/img/att-1.png', mimeType: 'image/png' },
          { path: '/img/att-2.png', mimeType: 'image/png' },
          { path: '/img/att-3-dropped.png', mimeType: 'image/png' },
        ],
      },
      { emit: () => undefined },
    );
    expect(r1.state).toBe('finished');

    // Turn 2: passes NOTHING (`context`, `images`, `attachmentImages`, `attachmentImagesLeft` omitted / `undefined`).
    // MUST send message text alone — zero Turn-1 context pack and zero Turn-1 pictures!
    const r2 = await session.dispatchTurn(
      {
        operationId: 'cx-op-2',
        orderingScope: 'cx',
        fencingEpoch: 2,
        text: 'turn two',
      },
      { emit: () => undefined },
    );
    expect(r2.state).toBe('finished');

    // Turn 3: fresh per-turn `input.context` and `input.images`.
    const r3 = await session.dispatchTurn(
      {
        operationId: 'cx-op-3',
        orderingScope: 'cx',
        fencingEpoch: 3,
        text: 'turn three',
        context: { id: 'cx-3', text: '[CODEX FRESH TURN 3 VAULT]', submittedHash: 'h3', items: [] },
        images: ['/img/turn3.webp'],
      },
      { emit: () => undefined },
    );
    expect(r3.state).toBe('finished');

    const turnStarts = calls.filter((c) => c.method === 'turn/start');
    expect(turnStarts).toHaveLength(3);
    expect(turnStarts[0]!.params.input).toEqual([
      { type: 'text', text: '[CODEX SESSION VAULT]\n\nturn one' },
      { type: 'localImage', path: '/img/direct-1.png' },
      { type: 'localImage', path: '/img/direct-2.png' },
      { type: 'localImage', path: '/img/att-1.png' },
      { type: 'localImage', path: '/img/att-2.png' },
    ]);
    expect(turnStarts[1]!.params.input).toEqual([
      { type: 'text', text: 'turn two' },
    ]);
    expect(turnStarts[2]!.params.input).toEqual([
      { type: 'text', text: '[CODEX FRESH TURN 3 VAULT]\n\nturn three' },
      { type: 'localImage', path: '/img/turn3.webp' },
    ]);

    await driver.dispose();
  });

  it('bounds unconfirmed held leases: blocks reuse during grace window, force-terminates under custody & evicts on timeout, and never clears while unkilled', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-lease-'));
    tempDirs.push(cwd);

    // 1. Bounded eviction on a hung turn once `unconfirmedLeaseTimeoutMs` elapses.
    const poolDiagnostics: CodexPoolDiagnosticEvent[] = [];
    const sinkEvents: ProviderTurnEvent[] = [];
    let spawnCount = 0;
    let forceTerminateCalls = 0;
    let enteredTurn!: () => void;
    const enteredTurnPromise = new Promise<void>((resolve) => { enteredTurn = resolve; });

    const baseHarness = createStandInCodexHarness({
      hangTurnInterrupt: true,
      onTurnStart: ({ text, complete }) => {
        if (text === 'hung-turn') {
          enteredTurn();
          return; // Never completes or interrupts!
        }
        complete('completed', `Recovered: ${text}`);
      },
    });

    const wrappingFactory: CodexTransportFactory = async (spec) => {
      spawnCount += 1;
      const conn = await baseHarness.transportFactory(spec);
      const origClose = conn.close.bind(conn);
      return {
        ...conn,
        forceTerminate: async () => {
          forceTerminateCalls += 1;
          await origClose();
        },
      };
    };

    const driver = new CodexV3Driver({
      transportFactory: wrappingFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      closeInterruptTimeoutMs: 25,
      unconfirmedLeaseTimeoutMs: 120,
      onPoolDiagnostic: (evt) => poolDiagnostics.push(evt),
    });

    const hungSess = await driver.openSession({
      sessionId: 'codex-hung-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const hungTurnPromise = hungSess.dispatchTurn(
      { operationId: 'op-hung-1', orderingScope: 'sh', fencingEpoch: 1, text: 'hung-turn' },
      { emit: (e) => sinkEvents.push(e) },
    );
    await enteredTurnPromise;
    await hungSess.close('closing hung turn');
    const hungRes = await hungTurnPromise;
    expect(hungRes.state).toBe('unknown');
    expect(hungRes.executionEnded).toBe(false);
    expect(hungRes.resourceState).toBe('release_unconfirmed');
    const oldPid = driver.pool.inspectPools()[0]!.pid;
    expect(driver.pool.inspectPools()[0]!.unconfirmedLeases).toBe(1);

    // Immediate acquire with the SAME pool key during the grace window MUST still fail with POOL_LEASE_UNCONFIRMED!
    const blockedSess = await driver.openSession({
      sessionId: 'codex-blocked-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const blockedRes = await blockedSess.dispatchTurn(
      { operationId: 'op-blocked-1', orderingScope: 'sb', fencingEpoch: 1, text: 'too-soon' },
      { emit: () => undefined },
    );
    expect(blockedRes.state).toBe('failed');
    expect(blockedRes.error).toMatch(/unconfirmed active lease/i);
    expect(spawnCount).toBe(1);
    await blockedSess.close();

    // Wait for `unconfirmedLeaseTimeoutMs` (120 ms) to elapse -> custody forceTerminate + eviction + diagnostics!
    const deadline = Date.now() + 2_000;
    while (driver.pool.activePoolCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(forceTerminateCalls).toBe(1);
    expect(driver.pool.activePoolCount()).toBe(0);
    expect(poolDiagnostics.some((d) => d.kind === 'unconfirmed_lease_evicted' && d.pid === oldPid && d.exitConfirmed)).toBe(true);
    expect(sinkEvents.some((e) => e.kind === 'diagnostic' && e.level === 'warn' && e.text.includes('unconfirmed_lease_evicted'))).toBe(true);

    // Next session with the SAME pool key acquires a brand-new server cleanly!
    const freshSess = await driver.openSession({
      sessionId: 'codex-fresh-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const freshRes = await freshSess.dispatchTurn(
      { operationId: 'op-fresh-1', orderingScope: 'sf', fencingEpoch: 1, text: 'after-eviction' },
      { emit: () => undefined },
    );
    expect(freshRes.state).toBe('finished');
    expect(freshRes.text).toBe('Recovered: after-eviction');
    expect(spawnCount).toBe(2);
    expect(driver.pool.inspectPools()[0]!.pid).not.toBe(oldPid);
    await driver.dispose();

    // 2. Stubborn server whose `forceTerminate()` does NOT confirm exit MUST stay blocked (never silently cleared while alive!).
    const stubbornDiags: CodexPoolDiagnosticEvent[] = [];
    const stubbornHarness = createStandInCodexHarness();
    const stubbornPool = new CodexServerPool({
      unconfirmedLeaseTimeoutMs: 50,
      onDiagnostic: (evt) => stubbornDiags.push(evt),
      schemaValidator: async () => ({ version: '0.167.0' }),
      transportFactory: async (spec) => {
        const inner = await stubbornHarness.transportFactory(spec);
        return {
          ...inner,
          hasConfirmedExit: () => false,
          forceTerminate: async () => { /* refuses to die! */ },
        };
      },
    });
    const fields = buildCodexPoolKeyFields(
      { sessionId: 's-stub', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' },
      { model: 'gpt-5', policy: 'workspace', trustRuntime: false },
      { binaryId: 'codex-stub', serviceTier: 'default', mcpLeftOut: [] },
    );
    const lease = await stubbornPool.acquire(fields, []);
    lease.markUnconfirmed({ reason: 'stubborn test' });
    await new Promise((r) => setTimeout(r, 120));
    expect(stubbornDiags.some((d) => d.kind === 'unconfirmed_lease_force_failed' && !d.exitConfirmed)).toBe(true);
    expect(lease.isReleased()).toBe(false);
    await expect(stubbornPool.acquire(fields, [])).rejects.toMatchObject({ code: 'POOL_LEASE_UNCONFIRMED' });
    await stubbornPool.disposeAll();
  });

  it('D2: defers forced end while a sibling has an active healthy turn, blocks new sends while draining, lets sibling finish cleanly, then evicts and spawns fresh', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d2-sibling-'));
    tempDirs.push(cwd);

    const diagnostics: CodexPoolDiagnosticEvent[] = [];
    let spawnCount = 0;
    let forceTerminateCalls = 0;
    let enteredA!: () => void;
    let enteredB!: () => void;
    let completeB!: (status?: string, text?: string) => void;
    const enteredAPromise = new Promise<void>((r) => { enteredA = r; });
    const enteredBPromise = new Promise<void>((r) => { enteredB = r; });

    const baseHarness = createStandInCodexHarness({
      hangTurnInterrupt: true,
      onTurnStart: ({ text, complete }) => {
        if (text === 'sibling-a-hung') {
          enteredA();
          return; // Never completes or interrupts.
        }
        if (text === 'sibling-b-healthy') {
          completeB = complete;
          enteredB();
          return; // Completed manually AFTER A's grace timeout expires.
        }
        complete('completed', `OK: ${text}`);
      },
    });

    const wrappingFactory: CodexTransportFactory = async (spec) => {
      spawnCount += 1;
      const conn = await baseHarness.transportFactory(spec);
      const origClose = conn.close.bind(conn);
      return {
        ...conn,
        forceTerminate: async () => {
          forceTerminateCalls += 1;
          await origClose();
        },
      };
    };

    const driver = new CodexV3Driver({
      transportFactory: wrappingFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
      closeInterruptTimeoutMs: 25,
      unconfirmedLeaseTimeoutMs: 60,
      onPoolDiagnostic: (evt) => diagnostics.push(evt),
    });

    const sessA = await driver.openSession({
      sessionId: 'codex-d2-a',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const sessB = await driver.openSession({
      sessionId: 'codex-d2-b',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const sessDIdle = await driver.openSession({
      sessionId: 'codex-d2-d-idle',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });

    // Warm up idle Sibling D on the same pooled server first so it already holds a lease before A closes.
    const dWarm = await sessDIdle.dispatchTurn(
      { operationId: 'op-d2-d-warm', orderingScope: 'sd2d', fencingEpoch: 1, text: 'd-warm' },
      { emit: () => undefined },
    );
    expect(dWarm.state).toBe('finished');

    // Start concurrent turns for A (hung) and B (healthy) on the exact same pooled server.
    const pA = sessA.dispatchTurn(
      { operationId: 'op-d2-a', orderingScope: 'sd2a', fencingEpoch: 1, text: 'sibling-a-hung' },
      { emit: () => undefined },
    );
    const pB = sessB.dispatchTurn(
      { operationId: 'op-d2-b', orderingScope: 'sd2b', fencingEpoch: 1, text: 'sibling-b-healthy' },
      { emit: () => undefined },
    );
    await Promise.all([enteredAPromise, enteredBPromise]);
    expect(spawnCount).toBe(1);
    const oldPid = driver.pool.inspectPools()[0]!.pid;

    // Sibling A closes mid-turn -> settles `unknown`, holds unconfirmed lease.
    await sessA.close('sibling A closed mid-turn');
    const resA = await pA;
    expect(resA.state).toBe('unknown');
    expect(resA.executionEnded).toBe(false);

    // Wait well past `unconfirmedLeaseTimeoutMs` (60 ms) while Sibling B is STILL active!
    await new Promise((r) => setTimeout(r, 150));
    expect(forceTerminateCalls).toBe(0);
    expect(driver.pool.activePoolCount()).toBe(1);
    const snap = driver.pool.inspectPools()[0]!;
    expect(snap.drainingForEviction).toBe(true);
    expect(snap.activeHealthyTurns).toBe(1);
    expect(diagnostics.some((d) => d.kind === 'unconfirmed_lease_draining' && d.activeSiblingTurns === 1)).toBe(true);

    // New session C AND already-leased idle session D MUST BOTH be blocked cleanly (never piling onto draining server).
    const sessC = await driver.openSession({
      sessionId: 'codex-d2-c',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const cBlocked = await sessC.dispatchTurn(
      { operationId: 'op-d2-c-blocked', orderingScope: 'sd2c', fencingEpoch: 1, text: 'c-during-drain' },
      { emit: () => undefined },
    );
    expect(cBlocked.state).toBe('failed');
    expect(cBlocked.executionEnded).toBe(true);
    expect(cBlocked.error).toMatch(/unconfirmed active lease.*draining for eviction/i);

    const dBlocked = await sessDIdle.dispatchTurn(
      { operationId: 'op-d2-d-blocked', orderingScope: 'sd2d', fencingEpoch: 2, text: 'd-during-drain' },
      { emit: () => undefined },
    );
    expect(dBlocked.state).toBe('failed');
    expect(dBlocked.executionEnded).toBe(true);
    expect(dBlocked.error).toMatch(/unconfirmed active lease/i);
    expect(forceTerminateCalls).toBe(0);

    // Complete Sibling B cleanly -> MUST settle `'finished'` (NEVER cut as `'unknown'`)!
    completeB('completed', 'Sibling B finished cleanly');
    const resB = await pB;
    expect(resB.state).toBe('finished');
    expect(resB.text).toBe('Sibling B finished cleanly');

    // As soon as B finishes, server is immediately force-ended, exit confirmed, and evicted!
    const deadline = Date.now() + 2_000;
    while (driver.pool.activePoolCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(forceTerminateCalls).toBe(1);
    expect(driver.pool.activePoolCount()).toBe(0);
    expect(diagnostics.some((d) => d.kind === 'unconfirmed_lease_evicted' && d.pid === oldPid && d.exitConfirmed)).toBe(true);

    // Sibling C acquires a fresh pooled server cleanly, and Sibling B resumes on it!
    const resC = await sessC.dispatchTurn(
      { operationId: 'op-d2-c-ok', orderingScope: 'sd2c', fencingEpoch: 2, text: 'c-after-evict' },
      { emit: () => undefined },
    );
    expect(resC.state).toBe('finished');
    expect(resC.text).toBe('OK: c-after-evict');
    expect(spawnCount).toBe(2);
    expect(driver.pool.inspectPools()[0]!.pid).not.toBe(oldPid);

    const resB2 = await sessB.dispatchTurn(
      { operationId: 'op-d2-b-2', orderingScope: 'sd2b', fencingEpoch: 2, text: 'b-resumed' },
      { emit: () => undefined },
    );
    expect(resB2.state).toBe('finished');
    expect(resB2.text).toBe('OK: b-resumed');

    await driver.dispose();
  });

  it('D3: retries forced termination after unconfirmed_lease_force_failed with bounded backoff until exit is confirmed', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d3-retry-'));
    tempDirs.push(cwd);

    const diagnostics: CodexPoolDiagnosticEvent[] = [];
    let forceAttempts = 0;
    let spawnCount = 0;
    const baseHarness = createStandInCodexHarness();

    const pool = new CodexServerPool({
      unconfirmedLeaseTimeoutMs: 40,
      unconfirmedLeaseRetryMs: 40,
      unconfirmedLeaseMaxRetryMs: 120,
      onDiagnostic: (evt) => diagnostics.push(evt),
      schemaValidator: async () => ({ version: '0.167.0' }),
      transportFactory: async (spec) => {
        spawnCount += 1;
        const inner = await baseHarness.transportFactory(spec);
        let killed = false;
        const origClose = inner.close.bind(inner);
        return {
          ...inner,
          hasConfirmedExit: () => killed,
          forceTerminate: async () => {
            forceAttempts += 1;
            if (forceAttempts >= 2) {
              killed = true;
              await origClose();
            }
          },
        };
      },
    });

    const fields = buildCodexPoolKeyFields(
      { sessionId: 's-d3', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local' },
      { model: 'gpt-5', policy: 'workspace', trustRuntime: false },
      { binaryId: 'codex-d3', serviceTier: 'default', mcpLeftOut: [] },
    );

    const lease1 = await pool.acquire(fields, []);
    const oldPid = lease1.server.pid;
    lease1.markUnconfirmed({ reason: 'd3 retry test' });

    // Wait for first failed forceTerminate attempt (still held!).
    const failDeadline = Date.now() + 2_000;
    while (!diagnostics.some((d) => d.kind === 'unconfirmed_lease_force_failed') && Date.now() < failDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const firstFail = diagnostics.find((d) => d.kind === 'unconfirmed_lease_force_failed');
    expect(firstFail).toBeDefined();
    expect(firstFail!.exitConfirmed).toBe(false);
    expect(firstFail!.retryAttempt).toBe(1);
    expect(firstFail!.retryDelayMs).toBe(40);

    // Wait for retry timer to invoke the 2nd forceTerminate and confirm exit!
    const evictDeadline = Date.now() + 2_000;
    while (pool.activePoolCount() > 0 && Date.now() < evictDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(forceAttempts).toBe(2);
    expect(lease1.isReleased()).toBe(true);
    expect(pool.activePoolCount()).toBe(0);
    expect(diagnostics.some((d) => d.kind === 'unconfirmed_lease_evicted' && d.pid === oldPid && d.exitConfirmed)).toBe(true);

    // New acquire gets a fresh server cleanly instead of staying wedged until restart!
    const lease2 = await pool.acquire(fields, []);
    expect(spawnCount).toBe(2);
    expect(lease2.server.pid).not.toBe(oldPid);
    lease2.release();
    await pool.disposeAll();
  });

  it('D4: adds granted vaultWrite folder to Codex writable_roots, separates pool keys, omits when ungranted/review, and keeps vault writable in Project Restricted even when in protectedRoots', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d4-work-'));
    const vaultA = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d4-vault-a-'));
    const vaultB = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d4-vault-b-'));
    const otherProtected = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-d4-prot-'));
    tempDirs.push(cwd, vaultA, vaultB, otherProtected);

    // Helper matches v1 `codex.ts:463`: `editingTools('codex', config)` required.
    expect(
      codexVaultWriteDir(
        { sessionId: 's', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', vaultWrite: { path: vaultA } },
        { model: 'gpt-5', policy: 'workspace', trustRuntime: false },
      ),
    ).toBe(vaultA);
    expect(
      codexVaultWriteDir(
        { sessionId: 's', provider: 'codex', cwd, visibility: 'durable', confinement: 'standard-local', vaultWrite: { path: vaultA } },
        { model: 'gpt-5', policy: 'review', trustRuntime: false },
      ),
    ).toBeUndefined();

    const { transportFactory, calls } = createStandInCodexHarness();
    const driver = new CodexV3Driver({
      transportFactory,
      schemaValidator: async () => ({ version: '0.167.0' }),
    });

    const baseOpts = {
      provider: 'codex' as const,
      cwd,
      visibility: 'durable' as const,
      confinement: 'standard-local' as const,
      config: { model: 'gpt-5', policy: 'workspace' as const, role: 'edit' as const, approvals: 'scoped' as const, network: 'off' as const, trustRuntime: false },
    };

    const sessNoVault = await driver.openSession({ ...baseOpts, sessionId: 'codex-d4-none' });
    const sessVaultA = await driver.openSession({ ...baseOpts, sessionId: 'codex-d4-va', vaultWrite: { path: vaultA } });
    const sessVaultB = await driver.openSession({ ...baseOpts, sessionId: 'codex-d4-vb', vaultWrite: { path: vaultB } });
    const sessReviewVault = await driver.openSession({
      sessionId: 'codex-d4-rev',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gpt-5', policy: 'review', role: 'review', approvals: 'scoped', network: 'off', trustRuntime: false },
      vaultWrite: { path: vaultA },
    });

    await sessNoVault.dispatchTurn({ operationId: 'op-d4-0', orderingScope: 'd40', fencingEpoch: 1, text: 'no vault' }, { emit: () => undefined });
    await sessVaultA.dispatchTurn({ operationId: 'op-d4-a', orderingScope: 'd4a', fencingEpoch: 1, text: 'vault a' }, { emit: () => undefined });
    await sessVaultB.dispatchTurn({ operationId: 'op-d4-b', orderingScope: 'd4b', fencingEpoch: 1, text: 'vault b' }, { emit: () => undefined });
    await sessReviewVault.dispatchTurn({ operationId: 'op-d4-r', orderingScope: 'd4r', fencingEpoch: 1, text: 'review vault' }, { emit: () => undefined });

    const starts = calls.filter((c) => c.method === 'thread/start');
    expect(starts).toHaveLength(4);
    expect(starts[0]!.params.config.sandbox_workspace_write.writable_roots).toEqual([cwd]);
    expect(starts[1]!.params.config.sandbox_workspace_write.writable_roots).toEqual([cwd, vaultA]);
    expect(starts[2]!.params.config.sandbox_workspace_write.writable_roots).toEqual([cwd, vaultB]);
    expect(starts[3]!.params.config.sandbox_workspace_write.writable_roots).toEqual([cwd]);

    // Vault-write, non-vault-write, and distinct vault roots MUST have distinct pool keys and PIDs!
    expect(starts[0]!.poolKey).not.toBe(starts[1]!.poolKey);
    expect(starts[1]!.poolKey).not.toBe(starts[2]!.poolKey);
    expect(starts[0]!.pid).not.toBe(starts[1]!.pid);
    expect(starts[1]!.pid).not.toBe(starts[2]!.pid);

    // Direct `computeCodexPoolKey` also separates `vaultWriteRoot`.
    const kBase = computeCodexPoolKey({
      binaryId: 'b', confinementMode: 'standard-local', sandbox: 'workspace-write', approvalPolicy: 'on-request',
      network: 'off', cwd, allowedRootsHash: 'x', mcpConfigHash: 'm', accountIdentity: '', model: 'gpt-5', serviceTier: 'default',
    });
    const kVault = computeCodexPoolKey({
      binaryId: 'b', confinementMode: 'standard-local', sandbox: 'workspace-write', approvalPolicy: 'on-request',
      network: 'off', cwd, allowedRootsHash: 'x', mcpConfigHash: 'm', accountIdentity: '', model: 'gpt-5', serviceTier: 'default',
      vaultWriteRoot: vaultA,
    });
    expect(kBase).not.toBe(kVault);

    // Project Restricted workspace with `vaultWrite` where `vaultA` is ALSO listed in `protectedRoots`:
    // launch args MUST mark `vaultA` as `"write"` (NOT overridden to `"deny"`), while `otherProtected` stays `"deny"`.
    const restrictedSpecs: CodexTransportSpawnSpec[] = [];
    const restrictedBase = createStandInCodexHarness();
    const restrictedDriver = new CodexV3Driver({
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'ok', checks: [] }),
      schemaValidator: async () => ({ version: '0.167.0' }),
      transportFactory: async (spec) => {
        restrictedSpecs.push(spec);
        return restrictedBase.transportFactory(spec);
      },
    });
    const warmRestricted = await restrictedDriver.prewarm({
      cwd,
      confinement: 'project-restricted',
      config: { model: 'gpt-5', policy: 'workspace', access: 'restricted', approvals: 'scoped', network: 'off', trustRuntime: false },
      protectedRoots: [vaultA, otherProtected],
      vaultWrite: { path: vaultA },
    });
    const joinedArgs = restrictedSpecs[0]!.launchArgs.join(' ');
    expect(joinedArgs).toContain(`${JSON.stringify(vaultA)}="write"`);
    expect(joinedArgs).not.toContain(`${JSON.stringify(vaultA)}="deny"`);
    expect(joinedArgs).toContain(`${JSON.stringify(otherProtected)}="deny"`);
    await warmRestricted.dispose();

    await driver.dispose();
    await restrictedDriver.dispose();
  });

  it('Live Check 2 Fix: CodexProviderSession.ownedProcesses exposes live pooled server custody identity, ignores incomplete entries, and empties once closed', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-codex-v3-owned-'));
    tempDirs.push(cwd);

    const baseHarness = createStandInCodexHarness();
    let currentId: { pid: number; createdAt: string; executable: string } | undefined = {
      pid: 70101,
      createdAt: '133777000000000010',
      executable: 'C:\\tools\\codex.exe',
    };

    const driver = new CodexV3Driver({
      schemaValidator: async () => ({ version: '0.167.0' }),
      transportFactory: async (spec) => {
        const conn = await baseHarness.transportFactory(spec);
        return {
          ...conn,
          currentIdentity: () => currentId,
        };
      },
    });

    const session = await driver.openSession({
      sessionId: 'codex-owned-1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    expect(session.ownedProcesses?.()).toEqual([]);

    const turn = await session.dispatchTurn(
      { operationId: 'op-codex-owned-1', orderingScope: 'sco', fencingEpoch: 1, text: 'hello' },
      { emit: () => undefined },
    );
    expect(turn.state).toBe('finished');
    expect(session.ownedProcesses?.()).toEqual([currentId]);

    // Incomplete identity (missing executable) is filtered out.
    currentId = { pid: 70101, createdAt: '133777000000000010', executable: '' };
    expect(session.ownedProcesses?.()).toEqual([]);

    currentId = { pid: 70101, createdAt: '133777000000000010', executable: 'C:\\tools\\codex.exe' };
    expect(session.ownedProcesses?.()).toEqual([currentId]);

    await session.close();
    expect(session.ownedProcesses?.()).toEqual([]);
    await driver.dispose();
  });
});

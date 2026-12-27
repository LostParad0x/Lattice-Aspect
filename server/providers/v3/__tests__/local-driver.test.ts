import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STRATA_MCP_CALL, STRATA_MCP_DESCRIBE, STRATA_MCP_LIST } from '../../../../shared/strata-mcp.js';
import { streamChat, type ChatRequest, type ChatResult } from '../../../agents/managed/local-client.js';
import { DEFAULT_CHARS_PER_TOKEN, RECALL_TOOL, replyRoom } from '../../../agents/managed/local-context.js';
import type { ProviderControlRequest, ProviderTurnEvent } from '../contract.js';
import { ProviderRegistry } from '../registry.js';
import {
  createLocalStrataDriver,
  ORCHESTRATOR_MIN_CONTEXT_TOKENS,
  type StrataHttpClient,
  type StrataMcpServerDescriptor,
} from '../drivers/local-driver.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// Minimal valid 1x1 PNG bytes for vision attachment test.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('server/providers/v3 Local · Strata persistent HTTP SSE driver', () => {
  it('registers in ProviderRegistry and refuses non-loopback model server URLs fail-closed', () => {
    const dataDir = makeTempDir('lattice-strata-reg-');
    expect(() => createLocalStrataDriver({ url: 'http://192.168.1.50:8081/v1', dataDir })).toThrow(/127\.0\.0\.1/);

    const registry = new ProviderRegistry();
    const driver = createLocalStrataDriver({ url: 'http://127.0.0.1:8081/v1', dataDir });
    expect(registry.register(driver)).toBe('local-strata');
    expect(registry.require('local', 'strata').lifecycle).toBe('persistent');
    expect(registry.require('local', 'strata').capabilities.directImages).toBe(false);
    expect(registry.require('local', 'strata').capabilities.attachments).toBe(true);
    expect(registry.require('local', 'strata').capabilities.cooperativeStop).toBe(true);
  });

  it('releases an explicit initial HTTP refusal, preserves the failed receipt and sends the retry exactly once', async () => {
    const requests: ChatRequest[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (requests.length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Selected model unavailable' } }));
      } else if (requests.length === 2) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(503);
        res.end('Ambiguous upstream failure');
      }
    });
    const registry = new ProviderRegistry();
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing loopback port');
      const driver = createLocalStrataDriver({
        url: `http://127.0.0.1:${addr.port}/v1`, dataDir: makeTempDir('lattice-strata-refusal-'),
        httpClient: {
          async listModels() { return [{ id: 'qwen-32b', context: 16_384, loaded: true, images: false }]; },
          async readPictureInput() { throw new Error('No pictures'); },
          streamChat,
        },
      });
      registry.register(driver);
      const session = await registry.openSession({
        sessionId: 'refusal', provider: 'local', localBackend: 'strata', cwd: makeTempDir('lattice-strata-refusal-cwd-'),
        visibility: 'durable', confinement: 'standard-local', config: { model: 'strata:qwen-32b', policy: 'review', network: 'off' },
      });
      const acknowledgements: number[] = [];
      const send = (n: number) => session.dispatchTurn(
        { operationId: 'try-' + n, orderingScope: 'one', fencingEpoch: n, text: 'Read invoice 472' },
        { emit: () => undefined, acknowledged: () => { acknowledgements.push(n); } },
      );
      expect(await send(1)).toMatchObject({
        state: 'failed', executionEnded: true, resourceState: 'resources_released', error: expect.stringContaining('Selected model unavailable'),
      });
      const id = session.nativeId!;
      expect(acknowledgements).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(await send(2)).toMatchObject({ state: 'finished', text: 'Recovered' });
      expect(session.nativeId).toBe(id);
      expect(acknowledgements).toEqual([2]);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.messages.filter(m => m.role === 'user')).toHaveLength(1);
      expect(driver.loadConversation(id)?.turns.map(t => [t.actionId, t.state])).toEqual([['try-1', 'failed'], ['try-2', 'finished']]);
      expect(await send(3)).toMatchObject({ state: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed' });
      expect(acknowledgements).toEqual([2]);
    } finally {
      await registry.disposeAll();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('persists private JSON transcript across multi-turn HTTP SSE, calibrates chars/token from usage, and supports recall_result compaction', async () => {
    const dataDir = makeTempDir('lattice-strata-data-');
    const cwd = makeTempDir('lattice-strata-work-');
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'Alpha Beta Gamma', 'utf8');

    const capturedRequests: ChatRequest[] = [];
    let callNum = 0;
    const httpClient: StrataHttpClient = {
      async listModels() {
        return [{ id: 'qwen-32b', context: 16_384, loaded: true, images: false }];
      },
      async readPictureInput() {
        throw new Error('Should not probe vision on non-picture turns');
      },
      async streamChat(_endpoint, req, on) {
        capturedRequests.push(req);
        callNum += 1;
        on.accepted?.();
        if (callNum === 1) {
          // Turn 1 Step 1: call `read_file`
          return {
            content: '',
            toolCalls: [{ id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'notes.txt' }) } }],
            finish: 'tool_calls',
            usage: { prompt_tokens: 400, completion_tokens: 20 },
          };
        }
        if (callNum === 2) {
          on.text('Read notes: Alpha Beta Gamma.');
          return { content: 'Read notes: Alpha Beta Gamma.', toolCalls: [], finish: 'stop', usage: { prompt_tokens: 450, completion_tokens: 12 } };
        }
        if (callNum === 3) {
          // Turn 2: verify `run_command` oversized output activates `recall_result`, then recall it.
          return {
            content: '',
            toolCalls: [{ id: 'tc-2', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo big' }) } }],
            finish: 'tool_calls',
          };
        }
        if (callNum === 4) {
          // Now `recall_result` MUST be offered because `run_command` returned `full` output!
          const names = (req.tools ?? []).map((t) => (t as { function?: { name?: string } }).function?.name);
          expect(names).toContain(RECALL_TOOL);
          return {
            content: '',
            toolCalls: [{ id: 'tc-3', type: 'function', function: { name: RECALL_TOOL, arguments: JSON.stringify({ id: 'r2', offset: 0, limit: 64 }) } }],
            finish: 'tool_calls',
          };
        }
        on.text('Recalled full output.');
        return { content: 'Recalled full output.', toolCalls: [], finish: 'stop' };
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
      runShellCommand: async () => ({ ok: true, text: 'head...tail', full: 'FULL_SECRET_COMPACTED_OUTPUT_BLOCK_12345' }),
    });

    const registry = new ProviderRegistry();
    registry.register(driver);

    const session = await registry.openSession({
      sessionId: 'strata-multi-1',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'strata:qwen-32b', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
    });

    // Turn 1
    const r1 = await session.dispatchTurn({ operationId: 'st-op-1', orderingScope: 'st', fencingEpoch: 1, text: 'Read notes.txt' }, { emit: () => undefined });
    expect(r1.state).toBe('finished');
    expect(r1.text).toBe('Read notes: Alpha Beta Gamma.');

    // Verify private `data/local-conversations/<id>.json` exists and calibrated usage measure!
    const savedFile = driver.conversationFile(session.nativeId!);
    expect(fs.existsSync(savedFile)).toBe(true);
    const saved = driver.loadConversation(session.nativeId!);
    expect(saved?.context?.measure?.source).toBe('usage');
    expect(DEFAULT_CHARS_PER_TOKEN).toBe(3);
    expect(replyRoom(16_384)).toBe(Math.round(16_384 * 0.2));

    // Turn 2: exercises `recall_result` handle compaction!
    const r2 = await session.dispatchTurn({ operationId: 'st-op-2', orderingScope: 'st', fencingEpoch: 2, text: 'Run big command and recall' }, { emit: () => undefined });
    expect(r2.state).toBe('finished');
    expect(r2.text).toBe('Recalled full output.');
    const recalledMessage = driver.loadConversation(session.nativeId!)?.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc-3');
    expect(recalledMessage && recalledMessage.role === 'tool' ? recalledMessage.content : '').toContain('FULL_SECRET_COMPACTED_OUTPUT_BLOCK_12345');

    // Reopen session from persisted JSON (`nativeId`) -> reloads history cleanly!
    await session.close();
    const reopened = await registry.openSession({
      sessionId: 'strata-multi-1',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      nativeId: session.nativeId,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'strata:qwen-32b', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
    });
    expect(reopened.nativeId).toBe(session.nativeId);
    await reopened.close();
  });

  it('defers large MCP server sets to the 3-tool catalog and gates acting MCP calls via zero-timeout approval callback', async () => {
    const dataDir = makeTempDir('lattice-strata-mcp-');
    const cwd = makeTempDir('lattice-strata-mcp-work-');

    const smallServer: StrataMcpServerDescriptor = {
      name: 'tiny',
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, readOnly: true }],
      invoke: async () => ({ ok: true, text: 'pong' }),
    };

    // Large server whose tool definitions exceed the 20% MCP token budget of an 8K window!
    const hugeTools = Array.from({ length: 40 }, (_, i) => ({
      name: `heavy_action_${i}`,
      description: `Performs heavy operation ${i} `.repeat(15),
      inputSchema: { type: 'object', properties: { payload: { type: 'string', description: 'A long schema field description '.repeat(12) } } },
      readOnly: false,
    }));
    const largeServer: StrataMcpServerDescriptor = {
      name: 'mega-suite',
      notes: 'Use heavy_action_0 carefully.',
      tools: hugeTools,
      invoke: async (toolName, args) => ({ ok: true, text: `executed:${toolName}:${JSON.stringify(args)}` }),
    };

    let step = 0;
    let firstOfferedTools: string[] = [];
    const httpClient: StrataHttpClient = {
      async listModels() {
        return [{ id: 'qwen-8k', context: 8_192, loaded: true }];
      },
      async readPictureInput() { return { takes: false }; },
      async streamChat(_endpoint, req, on): Promise<ChatResult> {
        step += 1;
        on.accepted?.();
        const names = (req.tools ?? []).map((t) => (t as { function?: { name?: string } }).function?.name ?? '');
        if (step === 1) {
          firstOfferedTools = names;
          return {
            content: '',
            toolCalls: [{ id: 'c1', type: 'function', function: { name: STRATA_MCP_LIST, arguments: JSON.stringify({ server: 'mega-suite' }) } }],
            finish: 'tool_calls',
          };
        }
        if (step === 2) {
          return {
            content: '',
            toolCalls: [{ id: 'c2', type: 'function', function: { name: STRATA_MCP_DESCRIBE, arguments: JSON.stringify({ server: 'mega-suite', tool: 'heavy_action_0' }) } }],
            finish: 'tool_calls',
          };
        }
        if (step === 3) {
          return {
            content: '',
            toolCalls: [{
              id: 'c3',
              type: 'function',
              function: { name: STRATA_MCP_CALL, arguments: JSON.stringify({ server: 'mega-suite', tool: 'heavy_action_0', arguments: { payload: 'go' } }) },
            }],
            finish: 'tool_calls',
          };
        }
        on.text('Catalog call succeeded.');
        return { content: 'Catalog call succeeded.', toolCalls: [], finish: 'stop' };
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
      resolveMcpServers: () => [smallServer, largeServer],
    });

    const session = await driver.openSession({
      sessionId: 'strata-mcp-sess',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'strata:qwen-8k', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });

    const approvalsSeen: ProviderControlRequest[] = [];
    const events: ProviderTurnEvent[] = [];
    const res = await session.dispatchTurn(
      { operationId: 'mcp-op-1', orderingScope: 'm', fencingEpoch: 1, text: 'Call heavy_action_0' },
      {
        emit: (e) => events.push(e),
        requestControl: (req) => {
          approvalsSeen.push(req);
          void driver.respondControl(session.sessionId, { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
        },
      },
    );

    expect(res.state).toBe('finished');
    expect(firstOfferedTools).toContain('mcp__tiny__ping');
    expect(firstOfferedTools).toContain(STRATA_MCP_LIST);
    expect(firstOfferedTools).toContain(STRATA_MCP_DESCRIBE);
    expect(firstOfferedTools).toContain(STRATA_MCP_CALL);
    expect(firstOfferedTools).not.toContain('mcp__mega-suite__heavy_action_0');
    expect(approvalsSeen).toHaveLength(1);
    expect(approvalsSeen[0]!.title).toContain('mega-suite');
    const callToolResult = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === 'c3');
    expect(callToolResult).toMatchObject({ success: true, text: 'executed:heavy_action_0:{"payload":"go"}' });
    await session.close();
  });

  it('enforces Orchestrator >= 8K context floor, Project Restricted shell/MCP disablement, and vision-gated attachmentImages', async () => {
    const dataDir = makeTempDir('lattice-strata-guards-');
    const cwd = makeTempDir('lattice-strata-guards-work-');
    const imgPath = path.join(cwd, 'pic.png');
    fs.writeFileSync(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

    let servedContext = 4_096;
    let lastRequest: ChatRequest | undefined;

    const httpClient: StrataHttpClient = {
      async listModels() {
        return [{ id: 'qwen-vision', context: servedContext, loaded: true, images: true }];
      },
      async readPictureInput(_e, info) {
        return { takes: Boolean(info.images), source: 'model list' };
      },
      async streamChat(_e, req, on) {
        lastRequest = req;
        on.accepted?.();
        on.text('Saw image.');
        return { content: 'Saw image.', toolCalls: [], finish: 'stop' };
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
      resolveMcpServers: () => [{ name: 'srv', tools: [{ name: 't', description: 't', inputSchema: {} }] }],
      runShellCommand: async () => ({ ok: true, text: 'should not run' }),
    });

    // 1. Orchestrator with 4,096 context (< 8K floor) MUST be refused BEFORE submission!
    const orchSession = await driver.openSession({
      sessionId: 'strata-orch-1',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'strata:qwen-vision', policy: 'review', role: 'coordinate', approvals: 'ask', network: 'on' },
    });
    await expect(
      orchSession.dispatchTurn({ operationId: 'orch-small', orderingScope: 'o', fencingEpoch: 1, text: 'Coordinate' }, { emit: () => undefined }),
    ).rejects.toMatchObject({ code: 'ORCHESTRATOR_CONTEXT_TOO_SMALL', minimumTokens: ORCHESTRATOR_MIN_CONTEXT_TOKENS });

    // Raising server context to 8,192 passes the Orchestrator floor!
    servedContext = ORCHESTRATOR_MIN_CONTEXT_TOKENS;
    const orchOk = await orchSession.dispatchTurn({ operationId: 'orch-ok', orderingScope: 'o', fencingEpoch: 2, text: 'Coordinate now' }, { emit: () => undefined });
    expect(orchOk.state).toBe('finished');
    await orchSession.close();

    // 2. Project Restricted refuses configured MCP servers at open AND disables shell + MCP tools!
    await expect(
      driver.openSession({
        sessionId: 'strata-pr-mcp',
        provider: 'local',
        localBackend: 'strata',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
        config: { model: 'strata:qwen-vision', policy: 'workspace', role: 'edit', mcp: ['srv'] },
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_RESTRICTED_MCP_FORBIDDEN' });

    const prSession = await driver.openSession({
      sessionId: 'strata-pr-clean',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      attachmentRoots: [cwd],
      config: { model: 'strata:qwen-vision', policy: 'workspace', role: 'edit', approvals: 'scoped', network: 'off' },
    });

    // Direct `metadata.directImages` is refused fail-closed.
    await expect(
      prSession.dispatchTurn(
        { operationId: 'pr-direct-img', orderingScope: 'pr', fencingEpoch: 1, text: 'look', metadata: { directImages: ['raw'] } },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // Vision-gated `attachmentImages` succeeds, AND neither `run_command` nor MCP tools are offered in Project Restricted!
    const imgTurn = await prSession.dispatchTurn(
      {
        operationId: 'pr-att-img',
        orderingScope: 'pr',
        fencingEpoch: 2,
        text: 'Describe picture',
        attachmentImages: [{ path: imgPath, mimeType: 'image/png' }],
      },
      { emit: () => undefined },
    );
    expect(imgTurn.state).toBe('finished');
    const prToolNames = (lastRequest?.tools ?? []).map((t) => (t as { function?: { name?: string } }).function?.name);
    expect(prToolNames).not.toContain('run_command');
    expect(prToolNames.some((n) => n?.startsWith('mcp__'))).toBe(false);
    const userMsg = lastRequest?.messages.find((m) => m.role === 'user');
    expect(Array.isArray(userMsg?.content)).toBe(true);
    expect((userMsg?.content as Array<{ type: string }>).some((p) => p.type === 'image_url')).toBe(true);
    await prSession.close();
  });

  it('fails closed on unhandled MCP and host tool calls (NEVER { ok: true, text: "ok" }) and reports release_unconfirmed on unknown cancel or running command cancel', async () => {
    const dataDir = makeTempDir('lattice-strata-honest-');
    const cwd = makeTempDir('lattice-strata-honest-work-');

    // Inline MCP server with NO `invoke` handler + huge catalog server with NO `invoke` handler!
    const noHandlerInline: StrataMcpServerDescriptor = {
      name: 'ghost-inline',
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, readOnly: true }],
    };
    const noHandlerCatalog: StrataMcpServerDescriptor = {
      name: 'ghost-catalog',
      tools: Array.from({ length: 40 }, (_, i) => ({
        name: `op_${i}`,
        description: `Long description for op ${i} `.repeat(15),
        inputSchema: { type: 'object', properties: { x: { type: 'string', description: 'Long field '.repeat(12) } } },
        readOnly: true,
      })),
    };

    let releaseRunningCmd!: () => void;
    let cmdStarted!: () => void;
    const cmdStartedPromise = new Promise<void>((resolve) => { cmdStarted = resolve; });

    let mode: 'unhandled-tools' | 'running-cmd' | 'post-write-error' = 'unhandled-tools';
    let step = 0;

    const httpClient: StrataHttpClient = {
      async listModels() {
        return [{ id: 'qwen-8k', context: 8_192, loaded: true }];
      },
      async readPictureInput() { return { takes: false }; },
      async streamChat(_e, _req, on): Promise<ChatResult> {
        step += 1;
        on.accepted?.();
        if (mode === 'unhandled-tools') {
          if (step === 1) {
            return {
              content: '',
              toolCalls: [
                { id: 'u1', type: 'function', function: { name: 'mcp__ghost-inline__ping', arguments: '{}' } },
                { id: 'u2', type: 'function', function: { name: STRATA_MCP_CALL, arguments: JSON.stringify({ server: 'ghost-catalog', tool: 'op_0', arguments: {} }) } },
                { id: 'u3', type: 'function', function: { name: 'unwired_host_tool', arguments: '{}' } },
              ],
              finish: 'tool_calls',
            };
          }
          on.text('Done.');
          return { content: 'Done.', toolCalls: [], finish: 'stop' };
        }
        if (mode === 'running-cmd') {
          if (step === 1) {
            return {
              content: '',
              toolCalls: [{ id: 'cmd-1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'sleep 60' }) } }],
              finish: 'tool_calls',
            };
          }
          return { content: 'after cmd', toolCalls: [], finish: 'stop' };
        }
        throw new Error('SSE socket dropped mid-stream');
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
      resolveMcpServers: () => [noHandlerInline, noHandlerCatalog],
      runShellCommand: async () => {
        cmdStarted();
        await new Promise<void>((resolve) => { releaseRunningCmd = resolve; });
        return { ok: true, text: 'finished late' };
      },
    });

    const session = await driver.openSession({
      sessionId: 'strata-honest-sess',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      hostTools: ['unwired_host_tool'],
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'strata:qwen-8k', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
    });

    // 1. Unhandled inline MCP, catalog MCP, and host tool calls MUST fail closed (`success: false`), NEVER `{ ok: true, text: 'ok' }`!
    const events: ProviderTurnEvent[] = [];
    const r1 = await session.dispatchTurn(
      { operationId: 'unhandled-op', orderingScope: 's', fencingEpoch: 1, text: 'try unhandled' },
      { emit: (e) => events.push(e) },
    );
    expect(r1.state).toBe('finished');
    for (const callId of ['u1', 'u2', 'u3']) {
      const resultEvt = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === callId);
      expect(resultEvt).toBeDefined();
      expect(resultEvt && resultEvt.kind === 'tool' ? resultEvt.success : true).toBe(false);
      expect(resultEvt && resultEvt.kind === 'tool' ? resultEvt.text : '').not.toBe('ok');
    }

    // 2. Unknown operation cancel MUST return `release_unconfirmed` (`resourcesReleased: false`, `executionEnded: false`)!
    const badCancel = await session.cancelTurn('unknown-strata-op');
    expect(badCancel.cancelled).toBe(false);
    expect(badCancel.executionEnded).toBe(false);
    expect(badCancel.resourcesReleased).toBe(false);
    expect(badCancel.detail).toMatch(/release_unconfirmed/i);

    // 3. Cancel while a command subprocess is STILL RUNNING MUST return `release_unconfirmed` (`resourcesReleased: false`, `executionEnded: false`)!
    mode = 'running-cmd';
    step = 0;
    const cmdTurnPromise = session.dispatchTurn(
      { operationId: 'cmd-running-op', orderingScope: 's', fencingEpoch: 2, text: 'run long command' },
      { emit: () => undefined },
    );
    await cmdStartedPromise;
    const midCmdCancel = await session.cancelTurn('cmd-running-op');
    expect(midCmdCancel.cancelled).toBe(true);
    expect(midCmdCancel.executionEnded).toBe(false);
    expect(midCmdCancel.resourcesReleased).toBe(false);
    expect(midCmdCancel.detail).toMatch(/release_unconfirmed/i);
    releaseRunningCmd();
    const cmdTurnRes = await cmdTurnPromise;
    expect(cmdTurnRes.state).toBe('interrupted');

    // 4. Post-write HTTP stream error (without abort) settles honestly as `unknown` (`executionEnded: false`, `release_unconfirmed`)!
    mode = 'post-write-error';
    step = 0;
    const errRes = await session.dispatchTurn(
      { operationId: 'post-write-err-op', orderingScope: 's', fencingEpoch: 3, text: 'drop stream' },
      { emit: () => undefined },
    );
    expect(errRes.state).toBe('unknown');
    expect(errRes.executionEnded).toBe(false);
    expect(errRes.resourceState).toBe('release_unconfirmed');

    await session.close();
  });

  it('wires v1 approved locations and v1 strataExtras fetch_page into LocalStrataDriver', async () => {
    const dataDir = makeTempDir('lattice-strata-v1wire-');
    const cwd = makeTempDir('lattice-strata-v1wire-cwd-');
    const roDir = makeTempDir('lattice-strata-v1wire-ro-');
    const rwDir = makeTempDir('lattice-strata-v1wire-rw-');
    const roFile = path.join(roDir, 'readme.txt');
    const rwFile = path.join(rwDir, 'out.txt');
    fs.writeFileSync(roFile, 'ReadOnlyContent', 'utf8');

    let step = 0;
    let offeredNames: string[] = [];
    const httpClient: StrataHttpClient = {
      async listModels() { return [{ id: 'qwen-16k', context: 16_384, loaded: true }]; },
      async readPictureInput() { return { takes: false }; },
      async streamChat(_e, req, on): Promise<ChatResult> {
        step += 1;
        on.accepted?.();
        if (step === 1) {
          offeredNames = (req.tools ?? []).map((t) => (t as { function?: { name?: string } }).function?.name ?? '');
          return {
            content: '',
            toolCalls: [
              { id: 'loc-r', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: roFile }) } },
              { id: 'loc-w-bad', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: roFile, content: 'nope' }) } },
              { id: 'loc-w-ok', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: rwFile, content: 'written!' }) } },
              { id: 'fetch-loopback', type: 'function', function: { name: 'fetch_page', arguments: JSON.stringify({ url: 'http://127.0.0.1:4871/api/health' }) } },
            ],
            finish: 'tool_calls',
          };
        }
        on.text('Verified.');
        return { content: 'Verified.', toolCalls: [], finish: 'stop' };
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
    });
    const session = await driver.openSession({
      sessionId: 'strata-v1wire-sess',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: {
        model: 'strata:qwen-16k',
        policy: 'workspace',
        role: 'edit',
        approvals: 'trusted',
        network: 'on',
        locations: [
          { path: roDir, write: false },
          { path: rwDir, write: true },
        ],
      },
    });

    const events: ProviderTurnEvent[] = [];
    const res = await session.dispatchTurn(
      { operationId: 'v1wire-1', orderingScope: 's', fencingEpoch: 1, text: 'check v1 wiring' },
      { emit: (e) => events.push(e) },
    );
    expect(res.state).toBe('finished');
    // Both `run_command` and `fetch_page` are wired directly from v1 `strataExtras`!
    expect(offeredNames).toContain('run_command');
    expect(offeredNames).toContain('fetch_page');

    const readEvt = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === 'loc-r');
    const badWriteEvt = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === 'loc-w-bad');
    const okWriteEvt = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === 'loc-w-ok');
    const fetchEvt = events.find((e) => e.kind === 'tool' && e.phase === 'result' && e.callId === 'fetch-loopback');

    expect(readEvt && readEvt.kind === 'tool' ? readEvt.success : false).toBe(true);
    expect(readEvt && readEvt.kind === 'tool' ? readEvt.text : '').toContain('ReadOnlyContent');
    expect(badWriteEvt && badWriteEvt.kind === 'tool' ? badWriteEvt.success : true).toBe(false);
    expect(okWriteEvt && okWriteEvt.kind === 'tool' ? okWriteEvt.success : false).toBe(true);
    expect(fs.readFileSync(rwFile, 'utf8')).toBe('written!');
    // v1 `fetch_page` refuses loopback fail-closed!
    expect(fetchEvt && fetchEvt.kind === 'tool' ? fetchEvt.success : true).toBe(false);

    await session.close();
  });

  it('D1: sends vault context packs and attachmentImagesLeft strictly from turn input, never falls back to open spec on Turn 2, and accepts Turn 2 after a Turn-1 picture', async () => {
    const cwd = makeTempDir('lattice-local-inputs-work-');
    const dataDir = makeTempDir('lattice-local-inputs-data-');
    const rawImg = path.join(cwd, 'raw.png');
    fs.writeFileSync(rawImg, Buffer.from('fake-png-bytes'));
    const sentUserTexts: string[] = [];
    let visionProbes = 0;
    let takesVision = true;

    const httpClient: StrataHttpClient = {
      listModels: async () => [{ id: 'qwen-16k', context: 16_384, loaded: true, images: takesVision }],
      readPictureInput: async () => {
        visionProbes += 1;
        return takesVision ? { takes: true, source: 'props' } : { takes: false, source: 'props' };
      },
      streamChat: async (_endpoint, req, on) => {
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        sentUserTexts.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content));
        on.accepted?.();
        on.text('ok');
        return { content: 'ok', toolCalls: [], finish: 'stop' };
      },
    };

    const driver = createLocalStrataDriver({
      url: 'http://127.0.0.1:8081/v1',
      dataDir,
      httpClient,
    });
    // Mirror production `ManagedSessions.baseOpenSpec` carrying Turn 1's context, images, and attachmentImagesLeft at open.
    const session = await driver.openSession({
      sessionId: 'strata-inputs-sess',
      provider: 'local',
      localBackend: 'strata',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'strata:qwen-16k', policy: 'review', role: 'review', approvals: 'ask', network: 'off' },
      context: { id: 'l-ctx-0', text: '[LOCAL SESSION VAULT PACK]', submittedHash: 'hl0', items: [] },
      images: [rawImg],
      attachmentImagesLeft: [
        { name: 'oversized.png', bytes: 8 * 1024 * 1024, reason: 'size' },
        { name: 'fifth.png', bytes: 1024, reason: 'count' },
      ],
    });

    // Direct `input.images` on Turn 1 MUST be refused fail-closed before calling `listModels`!
    await expect(
      session.dispatchTurn(
        {
          operationId: 'loc-img-refuse',
          orderingScope: 'l',
          fencingEpoch: 1,
          text: 'nope',
          images: [rawImg],
        },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(visionProbes).toBe(0);

    // Turn 1 (without direct images): explicit per-turn `input.context` and `input.attachmentImagesLeft`.
    // Must NOT fall back to `spec.images` (which would refuse the turn!).
    const events1: ProviderTurnEvent[] = [];
    const r1 = await session.dispatchTurn(
      {
        operationId: 'loc-in-1',
        orderingScope: 'l',
        fencingEpoch: 2,
        text: 'hello local 1',
        context: { id: 'l-ctx-0', text: '[LOCAL SESSION VAULT PACK]', submittedHash: 'hl0', items: [] },
        attachmentImagesLeft: [
          { name: 'oversized.png', bytes: 8 * 1024 * 1024, reason: 'size' },
          { name: 'fifth.png', bytes: 1024, reason: 'count' },
        ],
      },
      { emit: (e) => events1.push(e) },
    );
    expect(r1.state).toBe('finished');
    expect(sentUserTexts[0]).toBe('[LOCAL SESSION VAULT PACK]\n\nhello local 1');
    expect(visionProbes).toBe(1);
    const diag1 = events1.filter((e) => e.kind === 'diagnostic').map((e) => e.text).join('\n');
    expect(diag1).toContain('oversized.png');
    expect(diag1).toContain('fifth.png');

    // Turn 2: passes NOTHING (`context`, `images`, `attachmentImagesLeft` omitted / `undefined`).
    // MUST succeed with message alone — zero Turn-1 context pack, zero Turn-1 images-left notices, zero extra vision probe!
    const events2: ProviderTurnEvent[] = [];
    const r2 = await session.dispatchTurn(
      {
        operationId: 'loc-in-2',
        orderingScope: 'l',
        fencingEpoch: 3,
        text: 'hello local 2',
      },
      { emit: (e) => events2.push(e) },
    );
    expect(r2.state).toBe('finished');
    expect(sentUserTexts[1]).toBe('hello local 2');
    expect(visionProbes).toBe(1);
    const diag2 = events2.filter((e) => e.kind === 'diagnostic').map((e) => e.text).join('\n');
    expect(diag2).not.toContain('oversized.png');
    expect(diag2).not.toContain('fifth.png');

    // Turn 3: fresh per-turn `input.context` + `input.attachmentImagesLeft` on non-vision model emits `cannotSeeWords`!
    takesVision = false;
    const events3: ProviderTurnEvent[] = [];
    const r3 = await session.dispatchTurn(
      {
        operationId: 'loc-in-3',
        orderingScope: 'l',
        fencingEpoch: 4,
        text: 'hello local 3',
        context: { id: 'l-ctx-3', text: '[LOCAL FRESH TURN 3 PACK]', submittedHash: 'hl3', items: [] },
        attachmentImagesLeft: [{ name: 'big-turn3.png', bytes: 7 * 1024 * 1024, reason: 'size' }],
      },
      { emit: (e) => events3.push(e) },
    );
    expect(r3.state).toBe('finished');
    expect(sentUserTexts[2]).toBe('[LOCAL FRESH TURN 3 PACK]\n\nhello local 3');
    expect(visionProbes).toBe(2);
    const diag3 = events3.filter((e) => e.kind === 'diagnostic').map((e) => e.text).join('\n');
    expect(diag3).toContain('big-turn3.png');

    await session.close();
  });
});

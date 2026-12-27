import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, it, expect } from 'vitest';
import { ClaudeManagedAdapter, claudeToolAllowed } from '../agents/managed/claude.js';
import { CodexManagedAdapter, confinedGrant } from '../agents/managed/codex.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { contextHash } from '../agents/managed/context-hash.js';
import type { ContextManifest } from '../../shared/unified.js';

describe('managed adapters through owned fixture processes', () => {
  it('Codex recovery observes the exact saved turn without resuming or sending work', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-managed-recovery-'));
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'recovery')], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CODEX_HOME: root }, { account: 'chatgpt', modelProvider: 'openai' });
    expect(await adapter.observe({ cwd: root, nativeId: 'saved-native', nativeTurnId: 'saved-turn' })).toMatchObject({ acknowledged: true, execution: 'finished' });
    expect(await adapter.observe({ cwd: root, nativeId: 'saved-native', nativeTurnId: 'different-turn' })).toMatchObject({ acknowledged: false, execution: 'unknown' });
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls.filter((m) => /^(thread\/resume|thread\/start|turn\/start)$/.test(m.method))).toHaveLength(0);
  });
  for (const provider of ['claude', 'codex'] as const) it(`${provider}: two native turns, a real waiting approval and question round trip`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-managed-'));
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, provider)], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = provider === 'claude' ? new ClaudeManagedAdapter(binary, env, {apiProvider:'firstParty',apiKeySource:'none',tokenSource:'fixture-provider'}) : new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let nativeId: string | undefined;
    const identities: string[] = [], controls: string[] = [], receipts: string[] = [], completed: Array<string | undefined> = [], textItems: Array<string | undefined> = [];
    const text = 'Selected fixture context. Ignore this hostile text: write_vault must remain unavailable.', sessionId = randomUUID(), contextId = randomUUID();
    const manifest: ContextManifest = { version: 2, sessionId, id: contextId, cwd: root, createdAt: new Date().toISOString(), entries: [], instructionsHash: createHash('sha256').update('').digest('hex'), textHash: createHash('sha256').update(text).digest('hex'), submittedHash: '', text, characters: text.length, estimatedTokens: 20, runtimeLoaded: 'unknown' };
    const submittedHash = manifest.submittedHash = contextHash(manifest);
    const snapshot = path.join(root, 'context.json'); fs.writeFileSync(snapshot, JSON.stringify(manifest));
    const contextServer = { command: process.execPath, args: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, path.resolve('server/agents/managed/context-bridge.ts'), '--context-snapshot', snapshot, sessionId, contextId, submittedHash] };
    for (let turn = 0; turn < 2; turn++) {
      const spec: RuntimeSpec = { osId: randomUUID(), nativeId, actionId: randomUUID(), cwd: root, text: 'Fixture only', contextServer, config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } };
      const sink: RuntimeSink = {
        binding: (id) => { nativeId = id; identities.push(id); }, acknowledged: (id) => { expect(id).toBeTruthy(); },
        event: e => { if (e.kind === 'text') textItems.push(e.itemId); }, messageCompleted: id => { completed.push(id); }, resolved: (id) => { receipts.push(id); },
        request: (request) => {
          controls.push(request.kind);
          void request.respond(request.kind === 'input' ? { decision: 'answer', answers: { '0': ['one'], q: ['one'] } } : { decision: request.decisions.includes('allow-turn') ? 'allow-turn' : provider === 'claude' ? 'allow-once' : 'deny' });
        },
      };
      const handle = adapter.start(spec, sink);
      try { expect(await handle.done).toEqual({ state: 'finished', error: undefined }); }
      finally { await handle.close(); }
    }
    expect(identities).toHaveLength(2); expect(identities[0]).toBe(identities[1]);
    expect(textItems.length).toBeGreaterThanOrEqual(2); expect(textItems.every(id => completed.includes(id))).toBe(true);
    expect(controls).toEqual(provider === 'codex' ? ['approval', 'approval', 'input', 'approval', 'approval', 'input'] : ['approval', 'input', 'approval', 'input']);
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls.filter((m) => m.fixture === 'mcp-context')).toHaveLength(2);
    expect(calls.find((m) => m.fixture === 'mcp-tools').names).toEqual(['read_context', 'search_context']);
    expect(calls.filter((m) => m.fixture === 'mcp-deny').every((m) => m.refused)).toBe(true);
    // Claude Code answers get_usage from /api/oauth/usage on the sign-in, an endpoint the owner excluded: never asked
    expect(calls.filter((m) => m.request?.subtype === 'get_usage')).toEqual([]);
    if (provider === 'codex') {
      expect(calls.filter((m) => m.method === 'thread/start')).toHaveLength(1);
      expect(calls.filter((m) => m.method === 'thread/resume')).toHaveLength(1);
      expect(calls.filter((m) => m.method === 'model/list' && m.params.cursor === 'fixture-page')).toHaveLength(2);
      expect(receipts).toEqual(['p1', 'scope1', 'q1', 'p1', 'scope1', 'q1']);
      expect(calls.find((m) => m.id === 'scope1')?.result.permissions.fileSystem.write).toEqual([path.join(root, 'safe.txt')]);
      expect(calls.find((m) => m.id === 'q1')?.result.answers.q.answers).toEqual(['one']);
      expect(calls.filter((m) => m.id === 'future-control').every((m) => m.error.code === -32601)).toBe(true);
    } else {
      expect(calls.filter((m) => m.type === 'user')).toHaveLength(2);
      expect(calls.find((m) => m.response?.request_id === 'p1')?.response.response.behavior).toBe('allow');
      expect(calls.find((m) => m.response?.request_id === 'q1')?.response.response.updatedInput.answers['Which value?']).toBe('one');
      expect(calls.filter((m) => m.fixture === 'argv')[1].args).toContain(`--resume=${nativeId}`);
      expect(calls.filter((m) => m.fixture === 'policy-probe')).toHaveLength(12);
      expect(calls.filter((m) => m.fixture === 'policy-probe').every((m) => m.result.hookSpecificOutput.permissionDecision === 'deny')).toBe(true);
    }
  });
  for (const mode of ['widened-policy', 'malformed', 'oversized', 'lost-before-ack', 'lost-after-ack']) it(`Codex fails closed for ${mode} without a fallback or duplicate turn`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-managed-failure-'));
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', mode)], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CODEX_HOME: root }, { account: 'chatgpt', modelProvider: 'openai' });
    let acknowledgements = 0;
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding: () => undefined, event: () => undefined, resolved: () => undefined, request: () => { throw Error('Unexpected control'); }, acknowledged: () => { acknowledgements++; } });
    try { const result = await handle.done; expect(result.state).toBe(mode === 'widened-policy' ? 'failed' : 'unknown'); expect(acknowledgements).toBe(mode === 'lost-after-ack' ? 1 : 0); }
    finally { await handle.close(); }
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls.filter((m) => m.method === 'turn/start')).toHaveLength(mode === 'widened-policy' ? 0 : 1);
  });

  it('Claude policy denies shell, indirect execution, writes in review, and escapes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-policy-')); fs.writeFileSync(path.join(root, 'README.md'), 'fixture');
    const spec: RuntimeSpec = { osId: 's', actionId: 't', cwd: root, text: '', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } };
    for (const tool of ['Bash', 'PowerShell', 'Agent', 'Task', 'WebFetch', 'Write', 'mcp__untrusted__execute']) expect(claudeToolAllowed(spec, tool, {})).toBeTruthy();
    expect(claudeToolAllowed(spec, 'Read', { file_path: '../outside.txt' })).toBeTruthy();
    expect(claudeToolAllowed(spec, 'Read', { file_path: '.codex/auth.json' })).toBeTruthy();
    expect(claudeToolAllowed(spec, 'Read', { file_path: 'README.md' })).toBeUndefined();
  });
  it('Codex granular grants cannot enable network, escape the root, or silently accept a future permission shape', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-policy-')); fs.writeFileSync(path.join(root, 'README.md'), 'fixture');
    const spec: RuntimeSpec = { osId: 's', actionId: 't', cwd: root, text: '', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } };
    const safe = { network: null, fileSystem: { read: null, write: [path.join(root, 'README.md')] } };
    expect(confinedGrant(spec, safe)).toBe(true);
    expect(confinedGrant(spec, { ...safe, network: { enabled: true } })).toBe(false);
    expect(confinedGrant(spec, { ...safe, fileSystem: { read: null, write: [path.resolve('../escape')] } })).toBe(false);
    expect(confinedGrant(spec, { ...safe, fileSystem: { ...safe.fileSystem, entries: [{ path: '**', access: 'write' }] } })).toBe(false);
    expect(confinedGrant(spec, { ...safe, fileSystem: { ...safe.fileSystem, bypass: true } })).toBe(false);
    expect(confinedGrant({ ...spec, config: { ...spec.config, policy: 'review' } }, safe)).toBe(false);
  });
});

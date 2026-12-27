import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testApp, call, waitFor } from './helpers.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { ChatStreamParser, localEndpoint, parseModelList, parseStatus } from '../agents/managed/local-client.js';
import { localConfigProblem } from '../agents/managed/local.js';
import { fitConversation } from '../agents/managed/local-context.js';
import { resolveToolPath, runLocalTool } from '../agents/managed/local-tools.js';
import { LocalUsage, localUsageRow } from '../platform/local-usage.js';
import { summariesUse } from '../projects/summary-local.js';
import { loadConfig } from '../config.js';
import { describeAccess, permissionOptions, permissionProblem } from '../../shared/access.js';
import { discoverMcp } from '../agents/managed/mcp-servers.js';
import { LOCAL_MODEL_TOOLS, LOCAL_TOOL_NEEDS, MEDIA_TOOLS, changesThePc, needMet } from '../../shared/local-agent-tools.js';
import type { ModuleId } from '../../shared/modules.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { isTestProviderV3Enabled } from '../native-hosts/flags.js';

/**
 * The Local runtime (WP11, 2026-11-04, docs/LOCAL-MODELS.md) against a stand-in Strata server: the catalog parser, the
 * "Strata is not running" state, send, tools, approvals and interrupt through the managed service, the usage row and the
 * summary setting. Nothing here reaches a real model server.
 */

const MODEL = `strata:${STANDIN_MODEL}`;
/** The file tools a Strata agent in Project Restricted, Review, has always had. */
const FILE_TOOLS = ['list_files', 'read_file', 'search_files'];
/** Image and video switched off. Local models cannot be, for a Local agent: the Local runtime is part of that module
 * (docs/MODULES.md, runtimeOff), so a Local agent always has its reading tool, local_models_status, since 2026-11-23. */
const IMAGE_AND_VIDEO_OFF: ModuleId[] = ['local-media'];
/** The app's tools those modules hand an agent that changes nothing on the PC, by their one rule (shared/local-agent-tools.ts):
 * the reading ones to every agent, Hugging Face's with its network On. (The media ones that change the PC also need a ComfyUI
 * install; none of them is met here.) */
const appToolsFor = (config: ManagedConfig) => { expect(changesThePc('local', config)).toBe(false); return [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS].filter((n) => needMet(LOCAL_TOOL_NEEDS[n], false, config.network === 'on')); };
const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });

describe('Local runtime: parsers and rules', () => {
  it('reads Strata\'s model list, leaving out image models and malformed entries', () => {
    const list = parseModelList({ object: 'list', data: [
      { id: 'qwen3.8-flash-next-iq3_xxs', object: 'model', status: { value: 'loaded' }, meta: { n_ctx: 524288 }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } },
      { id: 'alias-of-it', status: { value: 'unloaded' }, meta: { n_ctx: 524288 } },
      { id: 'image-model', architecture: { output_modalities: ['image'] } },
      { id: 42 }, { id: 'bad id with spaces' }, { id: 'qwen3.8-flash-next-iq3_xxs' },
    ] });
    // images (2026-11-23): what the list says of picture input, here text only; nothing said is left out
    expect(list).toEqual([{ id: 'qwen3.8-flash-next-iq3_xxs', context: 524288, loaded: true, images: false }, { id: 'alias-of-it', context: 524288, loaded: false }]);
    expect(() => parseModelList({ models: [] })).toThrow(/not an OpenAI model list/);
  });

  it('assembles streamed text and tool calls by index', () => {
    const text: string[] = [], p = new ChatStreamParser(d => text.push(d));
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    p.push(ev({ choices: [{ delta: { content: 'Hel' } }] }) + ev({ choices: [{ delta: { content: 'lo' } }] }));
    p.push(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_', arguments: '{"pa' } }] } }] }).slice(0, 30));
    p.push(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_', arguments: '{"pa' } }] } }] }).slice(30));
    p.push(ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"a"}' } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 9 } }) + 'data: [DONE]\n\n');
    expect(text.join('')).toBe('Hello');
    expect(p.result()).toEqual({ content: 'Hello', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }], finish: 'tool_calls', usage: { total_tokens: 9 } });
    expect(p.done).toBe(true);
  });

  it('counts a chunk that carries only part of a tool call as activity (review of 4.5: a long call streams nothing else)', () => {
    let tools = 0;
    const p = new ChatStreamParser(() => undefined, undefined, () => { tools++; });
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    p.push(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'w', function: { name: 'write_file', arguments: '' } }] } }] }));
    for (const part of ['{"path":', '"a.txt",', '"content":"', 'x'.repeat(50), '"}']) p.push(ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] }));
    p.push(ev({ choices: [{ delta: { content: 'text is not a tool call' } }] }) + ': keep-alive\n\n');
    expect(tools).toBe(6);
  });

  it('talks only to a loopback server and takes its key from the named environment variable', () => {
    expect(localEndpoint('http://127.0.0.1:18500/v1/', 'STRATA_API_KEY', { STRATA_API_KEY: 'k' })).toEqual({ origin: 'http://127.0.0.1:18500', host: '127.0.0.1:18500', keyEnv: 'STRATA_API_KEY', key: 'k' });
    expect(() => localEndpoint('http://192.168.1.50:8080/v1', 'STRATA_API_KEY', {})).toThrow(/only talks to a server on this PC/);
    expect(localEndpoint('http://localhost:8095', 'not a name', {}).keyEnv).toBe('STRATA_API_KEY');
  });

  it('offers only what it enforces: review or edit (and test in Standard Local), Ask, Within scope or (Edit role) Trusted', () => {
    const base: ManagedConfig = { model: MODEL, policy: 'review', trustRuntime: true };
    expect(localConfigProblem(base)).toBeUndefined();
    // since its command and web fetch tools (2026-11-11, local-command.test.ts): Standard Local with its network On, and
    // fetch_page with the network On in Project Restricted
    expect(localConfigProblem({ ...base, access: 'standard' })).toMatch(/can't keep it offline and its network can only be On/);
    expect(localConfigProblem({ ...base, access: 'standard', network: 'on' })).toBeUndefined();
    expect(localConfigProblem({ ...base, network: 'on' })).toBeUndefined();
    expect(localConfigProblem({ ...base, role: 'test', policy: 'workspace' })).toMatch(/tests only in Standard Local/);
    expect(localConfigProblem({ ...base, model: 'gpt-6' })).toMatch(/Strata/);
    expect(permissionProblem('local', { ...base, network: 'ask' })).toMatch(/no network request to approve one by one/);
    // Trusted (2026-11-10) in any role: it asks nothing less than Within scope and, for Edit, counts as Trusted for the vault
    expect(permissionProblem('local', { ...base, approvals: 'trusted' })).toBeUndefined();
    expect(localConfigProblem({ ...base, approvals: 'trusted' })).toBeUndefined();
    expect(permissionProblem('local', { ...base, approvals: 'trusted', policy: 'workspace', role: 'edit' })).toBeUndefined();
    expect(localConfigProblem({ ...base, approvals: 'trusted', policy: 'workspace', role: 'edit' })).toBeUndefined();
    expect(permissionProblem('local', { ...base, approvals: 'scoped', policy: 'workspace', role: 'edit' })).toBeUndefined();
    // its MCP servers are the owner's, from the three configurations it is given (Local · Hermes is handed them since
    // 2026-11-11, hermes-mcp.test.ts): with none of the files there none is offered, and one in the Gemini file is. All three
    // are named, as stand-ins: a missing Gemini path falls back to the PC's own ~/.gemini/config/mcp_config.json, which
    // gained a server on 2026-12-01 and failed this test from then on
    const owner = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'aos-local-mcp-'));
    const sources = { claude: path.join(owner, '.claude.json'), codex: path.join(owner, 'config.toml'), antigravity: path.join(owner, 'mcp_config.json') };
    expect(discoverMcp('local', sources)).toEqual([]);
    fs.writeFileSync(sources.antigravity, JSON.stringify({ mcpServers: { notes: { command: 'notes-mcp.exe' } } }));
    expect(discoverMcp('local', sources).map((s) => s.name)).toEqual(['notes']);
  });

  it('lets a local model read text for copying without the display numbers or extra tabs', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'lattice-local-plain-')));
    const read = (extra = {}) => runLocalTool({ root, write: false }, 'read_file', { path: 'note.txt', plain: true, ...extra });
    const body = '9\tpart of the file\r\n  second\r\nlast';
    fs.writeFileSync(path.join(root, 'note.txt'), body);
    expect(read()).toEqual({ ok: true, text: body });
    expect(read({ offset: 2, limit: 1 })).toEqual({ ok: true, text: '  second\r\n' });
    expect(read({ path: '../outside.txt' }).ok).toBe(false);
    fs.writeFileSync(path.join(root, 'note.txt'), '');
    expect(read()).toEqual({ ok: true, text: '' });
  });

  it('provides literal source to an editor by default without changing numbered review or explicit formats', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'lattice-editor-read-')));
    const file = path.join(root, 'note.txt');
    const read = (write: boolean, extra = {}) => runLocalTool({ root, write }, 'read_file', { path: 'note.txt', ...extra });
    try {
      for (const source of ['', 'marker', '9\ttext\r\n  spaces\r\n', 'abc\n\n', '\t1\n2']) {
        fs.writeFileSync(file, source);
        expect(read(true)).toEqual({ ok: true, text: source });
        expect(read(false, { plain: true })).toEqual(read(true));
        expect(read(true, { plain: false })).toEqual(read(false));
      }
      fs.writeFileSync(file, 'a\r\nb\nc\r\n'.repeat(700));
      expect(read(true)).toMatchObject({ ok: false, text: expect.stringContaining('smaller range') });
      expect(read(true, { offset: 2, limit: 2 })).toEqual({ ok: true, text: 'b\nc\r\n' });
      expect(read(true, { plain: false, limit: 1 }).text).toContain('1\ta\n');
      expect(read(true, { path: '../outside.txt' }).ok).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('points a missed edit at the literal source and keeps the requested spaces and final newline exact', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'lattice-local-edit-')));
    const file = path.join(root, 'note.txt'), ctx = { root, write: true };
    try {
      for (const ending of ['\n', '\r\n', '']) {
        const source = 'alpha' + ending;
        fs.writeFileSync(file, source);
        const missed = runLocalTool(ctx, 'edit_file', { path: 'note.txt', old_text: '2', new_text: '2 beta' });
        expect(missed.ok).toBe(false);
        expect(missed.text).toContain('read_file with plain=true');
        expect(fs.readFileSync(file, 'utf8')).toBe(source);
        const literal = runLocalTool(ctx, 'read_file', { path: 'note.txt', plain: true });
        expect(literal).toEqual({ ok: true, text: source });
        expect(runLocalTool(ctx, 'edit_file', { path: 'note.txt', old_text: literal.text, new_text: 'alpha beta' + ending }).ok).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe('alpha beta' + ending);
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps every tool inside the folder and writes only when it may', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'aos-local-tools-')));
    fs.writeFileSync(path.join(root, 'a.txt'), 'first\nsecond\n');
    expect(runLocalTool({ root, write: false }, 'read_file', { path: 'a.txt' })).toEqual({ ok: true, text: '1\tfirst\n2\tsecond\n3\t' });
    expect(runLocalTool({ root, write: false }, 'read_file', { path: '../outside.txt' }).ok).toBe(false);
    expect(runLocalTool({ root, write: false }, 'read_file', { path: path.join(path.dirname(root), 'x.txt') }).ok).toBe(false);
    expect(resolveToolPath({ root, write: true }, '.git/config')).toBeUndefined();
    expect(runLocalTool({ root, write: false }, 'write_file', { path: 'b.txt', content: 'x' })).toMatchObject({ ok: false, text: expect.stringMatching(/reviews only/) });
    expect(runLocalTool({ root, write: true }, 'write_file', { path: 'sub/b.txt', content: 'x' })).toMatchObject({ ok: true, changed: 'sub/b.txt' });
    expect(runLocalTool({ root, write: true }, 'edit_file', { path: 'a.txt', old_text: 'second', new_text: ' 2nd' })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('first\n 2nd\n');
    expect(runLocalTool({ root, write: false }, 'search_files', { pattern: '2nd' }).text).toBe('a.txt:2:  2nd');
    expect(runLocalTool({ root, write: false }, 'list_files', {}).text.split('\n')).toEqual(['a.txt', 'sub/', 'sub/b.txt']);
    expect(runLocalTool({ root, write: false }, 'run_shell', {}).ok).toBe(false);
  });

  it('search_files: a pattern that backtracks without end is stopped by Lattice Aspect\'s own guard, and the thread goes on (review of 4.5)', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'aos-local-search-')));
    fs.writeFileSync(path.join(root, 'a.txt'), 'aaab\nplain line\n');
    fs.writeFileSync(path.join(root, 'b.txt'), `${'a'.repeat(40)}c\n`);
    // (a+)+b on forty a's and no b takes far longer than any test has (2^40 ways to split the a's): stopped at the guard
    const began = Date.now();
    const r = runLocalTool({ root, write: false, matchGuardMs: 400 }, 'search_files', { pattern: '(a+)+b' });
    expect(Date.now() - began).toBeLessThan(5000);
    expect(r.ok).toBe(false);
    expect(r.text).toBe('Lattice Aspect stopped this search after 0.4 seconds of matching, in b.txt: the pattern backtracks without end on its lines (Lattice Aspect\'s own guard, so one pattern cannot hold up the app; not a limit of the files). Use a simpler pattern, without a repeated group inside a repeated group such as (a+)+. Matches before it stopped:\na.txt:1: aaab');
    // the same thread answers at once afterwards, and an ordinary pattern searches as before
    expect(runLocalTool({ root, write: false }, 'search_files', { pattern: 'plain', ignore_case: true })).toEqual({ ok: true, text: 'a.txt:2: plain line' });
    expect(runLocalTool({ root, write: false }, 'search_files', { pattern: '(a+)+b', path: 'a.txt' })).toEqual({ ok: true, text: 'a.txt:1: aaab' });
  });

  it('approved folders (2026-11-10): absolute paths inside them pass the same check; writes only in the writable ones', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'aos-local-roots-')));
    const root = path.join(base, 'work'), docs = path.join(base, 'docs'), out = path.join(base, 'out'), other = path.join(base, 'other');
    for (const d of [root, docs, out, other]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(docs, 'd.txt'), 'doc\n'); fs.writeFileSync(path.join(other, 'o.txt'), 'no\n');
    const ctx = { root, write: true, reads: [docs], writes: [out] };
    expect(runLocalTool(ctx, 'read_file', { path: path.join(docs, 'd.txt') })).toEqual({ ok: true, text: 'doc\n' });
    expect(runLocalTool(ctx, 'read_file', { path: path.join(docs, 'd.txt'), plain: false })).toEqual({ ok: true, text: '1\tdoc\n2\t' });
    expect(runLocalTool(ctx, 'list_files', { path: docs }).text).toBe(path.join(docs, 'd.txt'));
    expect(runLocalTool(ctx, 'search_files', { pattern: 'doc', path: docs }).text).toBe(`${path.join(docs, 'd.txt')}:1: doc`);
    expect(runLocalTool(ctx, 'read_file', { path: path.join(other, 'o.txt') })).toMatchObject({ ok: false, text: expect.stringMatching(/work folder or one of its approved folders/) });
    expect(runLocalTool(ctx, 'write_file', { path: path.join(docs, 'x.txt'), content: 'x' })).toMatchObject({ ok: false, text: expect.stringMatching(/read only for this agent/) });
    expect(fs.existsSync(path.join(docs, 'x.txt'))).toBe(false);
    expect(runLocalTool(ctx, 'write_file', { path: path.join(out, 'y.txt'), content: 'y' })).toMatchObject({ ok: true, changed: path.join(out, 'y.txt') });
    // a reviewer reads its writable folders too, and writes nowhere
    expect(runLocalTool({ ...ctx, write: false }, 'read_file', { path: path.join(out, 'y.txt') }).ok).toBe(true);
    expect(runLocalTool({ ...ctx, write: false }, 'write_file', { path: path.join(out, 'z.txt'), content: 'z' }).text).toMatch(/reviews only/);
    // a protected folder inside an approved one is still refused; so is .git
    expect(resolveToolPath({ ...ctx, protectedRoots: [path.join(docs, 'secret')] }, path.join(docs, 'secret', 'k.txt'))).toBeUndefined();
    expect(resolveToolPath(ctx, path.join(docs, '.git', 'config'))).toBeUndefined();
    // the rules: locations accepted, a writable one needs Edit, and the editor offers both kinds
    const cfg: ManagedConfig = { model: MODEL, policy: 'review', trustRuntime: true, locations: [{ path: docs, write: false }] };
    expect(localConfigProblem(cfg)).toBeUndefined();
    expect(permissionProblem('local', cfg)).toBeUndefined();
    expect(permissionProblem('local', { ...cfg, locations: [{ path: out, write: true }] })).toMatch(/role that writes/);
    expect(permissionProblem('local', { ...cfg, policy: 'workspace', role: 'edit', locations: [{ path: out, write: true }] })).toBeUndefined();
    expect(permissionOptions('local', 'restricted').locations).toMatchObject({ read: true, write: true, note: expect.stringMatching(/The app runs every file action itself and checks the path first/) });
    expect(describeAccess({ provider: 'local', config: { ...cfg, access: 'restricted' }, cwd: root, attachmentRoots: [other] })).toMatchObject({ reads: 'folder', readOnly: [docs], attachments: [other], tools: expect.stringMatching(/and its approved folders/) });
  });

  it('shortens the oldest tool results first when a conversation outgrows the window (the rule of upgrade plan 4.5: local-context.test.ts)', () => {
    const big = 'x'.repeat(5000);
    const msgs = [{ role: 'system' as const, content: 's' }, { role: 'user' as const, content: 'u' }, { role: 'tool' as const, tool_call_id: 'a', content: big }, { role: 'tool' as const, tool_call_id: 'b', content: big }, { role: 'user' as const, content: 'u2' }, { role: 'tool' as const, tool_call_id: 'c', content: big }, { role: 'user' as const, content: 'u3' }, { role: 'user' as const, content: 'u4' }];
    const fit = (tokens: number) => fitConversation({ messages: msgs, marks: { shortened: 0, dropped: 0 }, window: { tokens, source: 'server' }, perToken: 3, toolsChars: 0, who: 'Strata at 127.0.0.1:1' });
    const r = fit(3000);
    expect(r.fits).toBe(true);
    expect(r.leftOut).toEqual({ results: 3, turns: 0 });
    expect((r.messages[2] as { content: string }).content).toMatch(/^\[Lattice Aspect left out this earlier tool result \(5,000 characters\) to fit the model's window\. recall_result with id "r1" reads it again\.\]$/);
    // the current turn is never shortened, and a big window leaves everything as it is
    expect(r.messages.at(-1)).toEqual({ role: 'user', content: 'u4' });
    expect(fit(1_000_000)).toMatchObject({ moved: false, leftOut: { results: 0, turns: 0 } });
  });

  it('builds the usage row from the server\'s own status only, and says no quota', () => {
    const s = parseStatus({ model: STANDIN_MODEL, loaded: true, context: { native: 524288 }, last_timings: { predicted_per_second: 80.46 }, machine: { gpu: { used_mib: 26112, total_mib: 32624 } } }, '2026-11-04T00:00:00.000Z');
    expect(localUsageRow('127.0.0.1:18500', s)).toMatchObject({ id: 'local', name: 'Local · Strata', state: 'observed', windows: [], notes: ['local · no quota', `${STANDIN_MODEL} loaded · 512K context · 80.5 tokens/s on its last reply · VRAM 25.5 GB of 31.9 GB`] });
    expect(localUsageRow('127.0.0.1:18500', parseStatus({}, '2026-11-04T00:00:00.000Z')).notes).toEqual(['local · no quota']);
    expect(localUsageRow('127.0.0.1:1', { error: 'Strata is not running at 127.0.0.1:1.', at: 'now' })).toMatchObject({ state: 'unknown', notes: ['Strata is not running at 127.0.0.1:1.', 'local · no quota'] });
    expect(localUsageRow('127.0.0.1:1', { error: 'Strata is not running at 127.0.0.1:1.', at: 'now' }).local).toEqual({ kind: 'server', state: 'not-running' });
    expect(localUsageRow('127.0.0.1:18500', s).local).toMatchObject({ kind: 'server', state: 'running', model: STANDIN_MODEL });
  });

  it('reads the summary setting, Claude unless it says local', () => {
    expect(summariesUse({})).toBe('claude');
    expect(summariesUse({ jobs: { summaries: 'local' } })).toBe('local');
    const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'aos-local-cfg-'));
    expect(loadConfig({ dataDir: dir }).jobs).toEqual({ summaries: 'claude' });
    // WP11c (2026-11-04): the owner’s Strata serves on 8081; 18500 was the Strata desktop app's own runtime
    expect(loadConfig({ dataDir: dir }).local).toMatchObject({ strataUrl: 'http://127.0.0.1:8081', keyEnv: 'STRATA_API_KEY' });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ jobs: { summaries: 'local' }, local: { strataUrl: 'http://127.0.0.1:8080' } }));
    expect(loadConfig({ dataDir: dir })).toMatchObject({ jobs: { summaries: 'local' }, local: { strataUrl: 'http://127.0.0.1:8080', configured: true } });
  });
});

describe('Local runtime: managed agents against a stand-in Strata server', () => {
  let standin: StandIn;
  beforeAll(async () => { standin = await startStandIn(); });
  afterAll(async () => { await standin?.close(); });

  const setup = (url = standin.url, modulesOff?: ModuleId[]) => {
    const h = testApp(modulesOff ? { modulesOff } : {});
    h.ctx.config.local = { strataUrl: url, keyEnv: 'AOS_TEST_NO_KEY', configured: true };
    return { ...h, managed: h.ctx.agents.managed! };
  };
  const BASE: ManagedConfig = { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true };
  const create = (h: ReturnType<typeof setup>, config: Partial<ManagedConfig> = {}) => h.managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Local test', config: { ...BASE, ...config } });
  const texts = (h: ReturnType<typeof setup>, id: string) => h.managed.snapshot(id).events.filter(e => e.kind === 'text').map(e => e.text).join('');

  it('lists the server\'s models as "Strata · …", and says Strata is not running when it cannot be reached', async () => {
    const h = setup();
    const catalog = await h.managed.catalog('local');
    expect(catalog.unavailable).toBeUndefined();
    expect(catalog.models).toEqual([{ id: MODEL, label: `Strata · ${STANDIN_MODEL} (512K)`, efforts: ['low', 'medium', 'high'], images: false, endpoints: ['strata'] }]);
    const port = await freePort();
    const off = setup(`http://127.0.0.1:${port}`);
    const down = await off.managed.catalog('local');
    expect(down.models).toEqual([]);
    expect(down.unavailable).toMatch(new RegExp(`^Strata is not running at 127\\.0\\.0\\.1:${port}\\.`));
    // a send to a stopped server fails before anything is sent, with the same sentence
    const s = create(off), sent = await off.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'hello' });
    await waitFor(() => ['failed'].includes(off.managed.get(s.id).execution) || undefined);
    expect(['failed', 'cancelled']).toContain(off.managed.snapshot(s.id).actions.find(a => a.id === sent.id)!.delivery);
    expect(off.managed.get(s.id).error).toMatch(/Strata is not running/);
  });

  it('sends, streams the reply and continues the same saved conversation', async () => {
    const h = setup(), s = create(h);
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'hello' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(texts(h, s.id)).toBe('Hello from the stand-in model.');
    const nativeId = h.managed.get(s.id).binding.nativeId!;
    // its file tools as before, then exactly the app's tools its access grants (2026-11-23): network Off and a reviewer, so
    // the two that read, followed by the ordinary workspace catalog and show_question.
    const tools = [...FILE_TOOLS, ...appToolsFor(BASE), 'lattice_app', 'show_question'];
    expect(appToolsFor(BASE)).toEqual(['media_models', 'local_models_status']);
    expect(h.managed.get(s.id).effective).toMatchObject({ version: 'local-strata/1', runtime: { model: STANDIN_MODEL, network: 'off', tools } });
    const saved = JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'local-conversations', `${nativeId}.json`), 'utf8'));
    expect(saved.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant']);
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'again' });
    await waitFor(() => h.managed.snapshot(s.id).actions.filter(a => a.kind === 'send' && a.delivery === 'acknowledged').length === 2 && h.managed.get(s.id).execution === 'finished' || undefined);
    expect(h.managed.get(s.id).binding.nativeId).toBe(nativeId);
    const last = standin.requests.filter(r => r.path === '/v1/chat/completions').at(-1)!.body;
    expect(last.model).toBe(STANDIN_MODEL);
    expect(last.messages.map((m: { role: string; content: string }) => `${m.role}:${m.role === 'system' ? '' : m.content}`)).toEqual(['system:', 'user:hello', 'assistant:Hello from the stand-in model.', 'user:again']);
    expect(last.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(tools);
    if (isTestProviderV3Enabled()) {
      expect(h.managed.providerV3?.getRoutingStats().turnsStarted).toBeGreaterThanOrEqual(2);
      expect(h.managed.providerV3?.getRoutingStats().byProvider.local?.turnsCompleted).toBeGreaterThanOrEqual(2);
      const sendActions = h.managed.snapshot(s.id).actions.filter((a) => a.kind === 'send');
      expect(sendActions.length).toBeGreaterThanOrEqual(2);
      for (const act of sendActions) expect((act as { handledBy?: string }).handledBy).toBe('provider-v3');
    }
  });

  it('with Image and video off it is offered its file tools and Local models\' reading tool; with Local models off there is no Local agent', async () => {
    const h = setup(standin.url, IMAGE_AND_VIDEO_OFF), s = create(h);
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'hello' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(h.managed.get(s.id).effective).toMatchObject({ runtime: { tools: [...FILE_TOOLS, 'local_models_status', 'lattice_app', 'show_question'] } });
    expect(standin.requests.filter(r => r.path === '/v1/chat/completions').at(-1)!.body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual([...FILE_TOOLS, 'local_models_status', 'lattice_app', 'show_question']);
    // the Local runtime is part of Local models: with that module off no Local agent is made, so none is handed its tools
    expect(() => create(setup(standin.url, ['local-models']))).toThrow(/^Local models is off\./);
  });

  it('runs the model\'s tool calls in the folder and sends the result back', async () => {
    const h = setup(), s = create(h);
    fs.writeFileSync(path.join(s.cwd, 'notes.txt'), 'The answer is 42\nmore\n');
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'read notes.txt' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(texts(h, s.id)).toBe('I read it: The answer is 42');
    const tools = h.managed.snapshot(s.id).events.filter(e => e.kind === 'tool');
    expect(tools.map(e => [e.text, e.detail?.phase])).toEqual([['read_file', 'started'], ['read_file', 'completed']]);
  });

  it('holds an edit for approval when approvals is Ask, and applies it only when allowed', async () => {
    const h = setup(), s = create(h, { policy: 'workspace', role: 'edit' });
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'write out.txt' });
    await waitFor(() => h.managed.get(s.id).execution === 'awaiting-approval' || undefined);
    expect(fs.existsSync(path.join(s.cwd, 'out.txt'))).toBe(false);
    const r = h.managed.snapshot(s.id).requests.find(x => x.state === 'pending')!;
    expect(r).toMatchObject({ kind: 'approval', title: 'Write out.txt?' });
    await h.managed.answer(r.id, r.binding, { decision: 'allow-once' });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(fs.readFileSync(path.join(s.cwd, 'out.txt'), 'utf8')).toBe('hello from the stand-in\n');
    expect(texts(h, s.id)).toBe('Written.');
    // Within scope: the edit runs without asking
    const t = create(h, { policy: 'workspace', role: 'edit', approvals: 'scoped' });
    await h.managed.send(t.id, { idempotencyKey: randomUUID(), text: 'write second.txt' });
    await waitFor(() => h.managed.get(t.id).execution === 'finished' || undefined);
    expect(fs.existsSync(path.join(t.cwd, 'second.txt'))).toBe(true);
    expect(h.managed.snapshot(t.id).requests).toEqual([]);
  });

  it('reads in its approved folders and writes only in the writable ones, every path checked by Lattice Aspect (2026-11-10)', async () => {
    const h = setup();
    const docs = path.join(h.root, 'docs'), out = path.join(h.root, 'out'); fs.mkdirSync(docs); fs.mkdirSync(out);
    fs.writeFileSync(path.join(docs, 'fact.txt'), 'Approved folders work\n');
    const s = create(h, { policy: 'workspace', role: 'edit', approvals: 'scoped', locations: [{ path: docs, write: false }, { path: out, write: true }] });
    const [realDocs, realOut] = [fs.realpathSync.native(docs), fs.realpathSync.native(out)];
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: `read ${path.join(realDocs, 'fact.txt')}` });
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(texts(h, s.id)).toBe('I read it: Approved folders work');
    // the model is told which folders it has, and the tools say they take absolute paths in them
    const first = standin.requests.filter(r => r.path === '/v1/chat/completions').at(-1)!.body;
    expect(first.messages[0].content).toContain(`${realOut} (read and write); ${realDocs} (read only)`);
    expect(first.tools.find((t: { function: { name: string } }) => t.function.name === 'read_file').function.parameters.properties.path.description).toMatch(/absolute path inside one of the approved folders/);
    expect(h.managed.get(s.id).effective).toMatchObject({ runtime: { writableLocations: [realOut], readOnlyLocations: [realDocs] } });
    // a write in the read-only folder is refused; in the writable one it runs (Within scope: without asking)
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: `write ${path.join(realDocs, 'no.txt')}` });
    await waitFor(() => h.managed.snapshot(s.id).actions.filter(a => a.delivery === 'acknowledged').length === 2 && h.managed.get(s.id).execution === 'finished' || undefined);
    expect(fs.existsSync(path.join(docs, 'no.txt'))).toBe(false);
    expect(h.managed.snapshot(s.id).events.filter(e => e.kind === 'change' && e.detail?.phase === 'completed').at(-1)?.detail).toMatchObject({ ok: false, output: expect.stringMatching(/read only for this agent/) });
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: `write ${path.join(realOut, 'yes.txt')}` });
    await waitFor(() => h.managed.snapshot(s.id).actions.filter(a => a.delivery === 'acknowledged').length === 3 && h.managed.get(s.id).execution === 'finished' || undefined);
    expect(fs.readFileSync(path.join(out, 'yes.txt'), 'utf8')).toBe('hello from the stand-in\n');
    // an agent with no folders keeps its folder-only prompt and tools, as before
    const plain = create(h);
    await h.managed.send(plain.id, { idempotencyKey: randomUUID(), text: 'hello' });
    await waitFor(() => h.managed.get(plain.id).execution === 'finished' || undefined);
    const before = standin.requests.filter(r => r.path === '/v1/chat/completions').at(-1)!.body;
    expect(before.messages[0].content).toContain('Paths are relative to that folder; nothing outside it can be reached.');
    expect(before.tools.find((t: { function: { name: string } }) => t.function.name === 'read_file').function.parameters.properties.path.description).toBe('A path relative to the work folder.');
  });

  it('interrupts a streaming reply by stopping the request', async () => {
    const h = setup(), s = create(h), before = standin.aborted;
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'slow' });
    await waitFor(() => texts(h, s.id).includes('word3') || undefined);
    await h.managed.interrupt(s.id);
    await waitFor(() => h.managed.get(s.id).execution === 'interrupted' || undefined);
    await waitFor(() => standin.aborted > before || undefined);
    const saved = JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'local-conversations', `${h.managed.get(s.id).binding.nativeId}.json`), 'utf8'));
    expect(saved.turns.at(-1).state).toBe('interrupted');
    expect(saved.messages.at(-1).content).toMatch(/^word1 word2 word3/);
  });

  it('adds the Local row to the usage list once Local is set up, from the server\'s status', async () => {
    const h = setup();
    const usage = await call(h.app, 'GET', '/api/platform/usage');
    expect(usage.status).toBe(200);
    expect(usage.json.crew.at(-1)).toMatchObject({ id: 'local', name: 'Local · Strata', state: 'observed', source: `Strata at 127.0.0.1:${standin.port}`, notes: ['local · no quota', expect.stringContaining('80.5 tokens/s')] });
    const connected = await call(h.app, 'GET', '/api/platform/usage/connected');
    expect(connected.json.agents.at(-1)).toMatchObject({ id: 'local', name: 'Local · Strata' });
    const off = new LocalUsage(() => ({ strataUrl: standin.url, keyEnv: 'X', configured: false }));
    expect(await off.row()).toBeUndefined();
  });

  it('writes a project summary with the local model when the setting says so', async () => {
    const h = setup();
    const dir = path.join(h.root, 'summary-project'); fs.mkdirSync(dir, { recursive: true });
    const p = await call(h.app, 'POST', '/api/projects', { name: 'Summary demo', rootPath: dir });
    expect(p.status).toBe(201);
    h.ctx.config.jobs = { summaries: 'local' };
    const summary = await h.ctx.projects.summarize(p.json.id);
    expect(summary).toMatchObject({ model: `local:${STANDIN_MODEL}`, standing: 'The stand-in model read the project.' });
    const req = standin.requests.filter(r => r.path === '/v1/chat/completions').at(-1)!.body;
    expect(req.tools).toBeUndefined();
    expect(req.messages[0].role).toBe('system');
  });
});

describe('Local runtime: the vault tools in a Strata agent\'s turn (upgrade plan 2.3)', () => {
  let standin: StandIn;
  beforeAll(async () => { standin = await startStandIn(); });
  afterAll(async () => { await standin?.close(); });

  const setup = (vault: boolean) => {
    const h = testApp(vault ? { vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n\nThe deploy runs on Fridays.\n', '05 - Timeline/2026-11.md': '# November\n\nThe deploy moved once; not for every agent.\n' } } : {});
    h.ctx.config.local = { strataUrl: standin.url, keyEnv: 'AOS_TEST_NO_KEY', configured: true };
    const managed = h.ctx.agents.managed!;
    const s = managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Local test', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true } });
    const ask = async (text: string) => { await managed.send(s.id, { idempotencyKey: randomUUID(), text }); await waitFor(() => managed.get(s.id).execution === 'finished' || undefined); return managed.snapshot(s.id).events; };
    return { ...h, managed, s, ask };
  };

  it('offers the model the vault tools, runs its call in the service and sends the result back', async () => {
    const h = setup(true), events = await h.ask('vault deploy');
    // the model was offered them beside its file tools
    const offered = standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(offered).toEqual(expect.arrayContaining(['read_file', 'vault_search', 'vault_read', 'vault_list']));
    // lean deliveries (2026-11-13): no grant lets it propose, so it is not offered vault_propose
    expect(offered).not.toContain('vault_propose');
    const search = standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body.tools.find((t: any) => t.function.name === 'vault_search');
    expect(search.function.parameters).toMatchObject({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] });
    expect(search.function.parameters.$schema).toBeUndefined();
    // only the note in this agent's scope came back: the timeline also says "deploy" and is not the essentials
    expect(events.filter((e) => e.kind === 'text').map((e) => e.text).join('')).toBe('The vault says: 00 - Start Here/Home.md: The deploy runs on Fridays.');
    expect(events.filter((e) => e.kind === 'tool').map((e) => [e.text, e.detail?.phase, e.detail?.ok])).toEqual([['vault_search', 'started', undefined], ['vault_search', 'completed', true]]);
    // decided and recorded for this agent, as one of the app's own tools
    expect(h.ctx.trust.audit.read({ for: `agent:${h.s.id}` }).records.filter((r) => r.via.kind === 'tool')).toMatchObject([{ action: 'search', via: { tool: 'vault_search' }, for: { kind: 'agent', id: h.s.id, runtime: 'local', network: false }, matched: { count: 1, paths: ['00 - Start Here/Home.md'], query: 'deploy' }, outcome: 'allowed' }]);
    // its confirmed policy names them
    expect(h.managed.get(h.s.id).effective?.runtime).toMatchObject({ tools: expect.arrayContaining(['read_file', 'vault_search']) });
  });

  it('with no vault it is offered no vault tool: its file tools as before, and the reading tools of Image and video and Local models its access grants', async () => {
    const h = setup(false), events = await h.ask('vault deploy');
    const offered = standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body.tools.map((t: any) => t.function.name);
    expect(offered).toEqual([...FILE_TOOLS, ...appToolsFor(h.s.config), 'lattice_app', 'show_question']);
    expect(offered.filter((n: string) => n.startsWith('vault_'))).toEqual([]);
    expect(events.filter((e) => e.kind === 'text').map((e) => e.text).join('')).toBe('I have no vault tool.');
  });

  it('with no vault and no tool of the app\'s for its turn, its tools are its file tools alone, as before those tools existed', async () => {
    // the service's source of the app's tools (app.ts turnTools) taken away: what was added on 2026-11-23 came from there
    // alone, and its own file tools are unchanged (a Local agent cannot have Local models switched off, above)
    const h = setup(false);
    (h.managed as unknown as { deps: { hostTools?: unknown } }).deps.hostTools = undefined;
    const events = await h.ask('vault deploy');
    expect(standin.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!.body.tools.map((t: any) => t.function.name)).toEqual(FILE_TOOLS);
    expect(events.filter((e) => e.kind === 'text').map((e) => e.text).join('')).toBe('I have no vault tool.');
  });
});

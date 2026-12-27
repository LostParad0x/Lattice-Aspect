import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What the Local · Strata tests check is what a turn sends of a picture, not the repository observation around each turn
// (local-pictures.test.ts says the same).
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions } from '../agents/managed/service.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { hostTools, type HostTool } from '../agents/managed/host-tools.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { codexImageItems, notShownLine, pictureContent, readToolPicture, TOOL_PICTURE_BYTES, TOOL_PICTURES_MAX } from '../agents/managed/tool-pictures.js';
import { toolPicturesWords } from '../agents/managed/local-pictures.js';
import { TURN_TOOLS_HEADER } from '../agents/managed/turn-tools.js';
import { TURN_TOOLS_IDLE_ENV, TURN_TOOLS_TOKEN_ENV, TURN_TOOLS_URL_ENV } from '../agents/managed/tools-bridge.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { startStandIn, STANDIN_MODEL, type StandInRequest } from './local-standin.js';
import { call, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * A picture a tool returns reaches the agent as a picture (2026-11-23, list 2; docs/AGENT-OPERATIONS.md "A picture a tool
 * returns"). A stand-in tool reads a picture from a folder of its own as media_result reads Creative Studio's; each runtime is
 * handed it the way it takes pictures: Claude Code through its in-process tools (the stand-in Claude on the real Agent SDK
 * transport, managed-runtime-fixture.ts), Codex as dynamic tool output (the stand-in Codex app-server), Cursor, Grok, Gemini
 * and Local · Hermes through the tool bridge (the real bridge process, fixtures/fake-cursor.cjs recording what it was
 * handed, and an MCP client standing for the others), Local · Strata as an image part (local-standin.ts). Stand-ins only:
 * no real agent CLI, model, account or data folder; every folder is the test's own. Processes: each stand-in runtime and
 * each bridge is one node process with a time limit, ended in cleanup.
 */
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const REPO = path.resolve(__dirname, '..', '..');
/** A 1 by 1 PNG (70 bytes). */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** A PNG of the given size whose bytes pass the sniff: a header, one filler chunk of `pad` bytes, and the end. */
function png(width: number, height: number, pad = 0): Buffer {
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(16))), ...(pad ? [chunk('tEXt', Buffer.alloc(pad, 0x61))] : []), chunk('IEND', Buffer.alloc(0))]);
}
const b64 = (bytes: number) => 4 * Math.ceil(bytes / 3);

/** A folder of the tool's own holding one picture, as Creative Studio's output folder holds what it made. */
function studio(name = 'made.png', bytes: Buffer = PNG) { const root = fs.realpathSync.native(tmpDir('aos-tool-pic-')), file = path.join(root, name); fs.writeFileSync(file, bytes); return { root, file }; }
/** A stand-in for media_result: its words and the picture it made, read as the real tool reads one. */
const pictureTool = (at: { root: string; file: string }): HostTool => ({
  name: 'make_picture', description: 'Makes a picture (a stand-in for media_result).', input: z.object({ query: z.string().max(100).optional() }) as z.ZodObject,
  run: () => { const p = readToolPicture(at.file, at.root); if ('problem' in p) throw new Error(p.problem); return { text: `Made ${p.name}.`, pictures: [p] }; },
}) as unknown as HostTool;
const wordsTool = { name: 'words_only', description: 'Answers in words.', input: z.object({ query: z.string().max(100).optional() }) as z.ZodObject, run: () => 'Only words.' } as unknown as HostTool;

describe('reading the picture a tool returns', () => {
  it('only inside the folder its tool names, only an ordinary file, within the 5 MB every runtime takes, and only a PNG, JPEG or WebP by its bytes', () => {
    const s = studio('fox.png');
    expect(readToolPicture(s.file, s.root)).toEqual({ name: 'fox.png', mimeType: 'image/png', data: PNG.toString('base64'), bytes: 70, width: 1, height: 1, file: { path: s.file, root: s.root } });
    expect(readToolPicture(s.file, path.join(s.root, 'elsewhere'))).toEqual({ problem: 'fox.png is not in the folder its tool reads from, so it is not attached as a picture.' });
    expect(readToolPicture(path.join(s.root, '..', 'fox.png'), s.root)).toEqual({ problem: 'fox.png is not in the folder its tool reads from, so it is not attached as a picture.' });
    expect(readToolPicture('fox.png', s.root)).toEqual({ problem: 'fox.png is not in the folder its tool reads from, so it is not attached as a picture.' });
    expect(readToolPicture(s.file, s.file)).toEqual({ problem: 'fox.png is not in the folder its tool reads from, so it is not attached as a picture.' });
    expect(readToolPicture(path.join(s.root, 'gone.png'), s.root)).toEqual({ problem: 'gone.png is not there now, so it is not attached as a picture.' });
    fs.mkdirSync(path.join(s.root, 'folder.png'));
    expect(readToolPicture(path.join(s.root, 'folder.png'), s.root)).toEqual({ problem: 'folder.png is not an ordinary file, so it is not attached as a picture.' });
    fs.writeFileSync(path.join(s.root, 'big.png'), png(10, 10, TOOL_PICTURE_BYTES));
    expect(readToolPicture(path.join(s.root, 'big.png'), s.root)).toEqual({ problem: 'big.png (4.8 MB) is larger than the 4.8 MB Lattice Aspect hands an agent as a picture, so it is not attached.' });
    fs.writeFileSync(path.join(s.root, 'notes.png'), 'not a picture at all');
    expect(readToolPicture(path.join(s.root, 'notes.png'), s.root)).toEqual({ problem: 'notes.png is not a PNG, JPEG or WebP picture by its bytes, so it is not attached.' });
    // the bounds are the attachments' own: 5,000,000 bytes and four pictures
    expect([TOOL_PICTURE_BYTES, TOOL_PICTURES_MAX]).toEqual([5_000_000, 4]);
  });

  it('a tool with no picture answers exactly as before; one with a picture carries it beside its words', async () => {
    const s = studio();
    const plainObject = { name: 'plain_object', description: 'Words as an object.', input: z.object({}) as z.ZodObject, run: () => ({ text: 'Words.', pictures: [] }) } as unknown as HostTool;
    const tools = hostTools([pictureTool(s), wordsTool, plainObject]);
    const words = await tools.call('words_only', {}, { callId: 'c1' });
    expect(words).toEqual({ text: 'Only words.', success: true });
    expect(Object.keys(words)).toEqual(['text', 'success']);
    expect(Object.keys(await tools.call('plain_object', {}, { callId: 'c2' }))).toEqual(['text', 'success']);
    const made = await tools.call('make_picture', {}, { callId: 'c3' });
    expect(made).toEqual({ text: 'Made made.png.', success: true, pictures: [readToolPicture(s.file, s.root)] });
    // a picture the tool cannot read is a failed result in words, as any error of a tool
    fs.rmSync(s.file);
    expect(await tools.call('make_picture', {}, { callId: 'c4' })).toEqual({ text: 'made.png is not there now, so it is not attached as a picture.', success: false });
  });

  it('each runtime\'s form carries the bytes and the type, never where the picture is on this PC; the bytes it adds are measured', () => {
    const s = studio('scene.png', png(960, 544, 300_000)), p = readToolPicture(s.file, s.root);
    if ('problem' in p) throw new Error(p.problem);
    expect(pictureContent([p])).toEqual([{ type: 'image', data: p.data, mimeType: 'image/png' }]);
    expect(codexImageItems([p])).toEqual([{ type: 'inputImage', imageUrl: `data:image/png;base64,${p.data}` }]);
    for (const shape of [pictureContent([p]), codexImageItems([p])]) { expect(JSON.stringify(shape)).not.toContain(s.root); expect(JSON.stringify(shape)).not.toContain('scene.png'); }
    expect(pictureContent(undefined)).toEqual([]); expect(codexImageItems([])).toEqual([]);
    expect(notShownLine([p], 'the model takes no pictures.')).toBe('[Lattice Aspect: The picture scene.png this result returned is not shown to you: the model takes no pictures.]');
    expect(notShownLine([p, { ...p, name: 'two.png' }], 'why.')).toBe('[Lattice Aspect: The 2 pictures (scene.png, two.png) this result returned are not shown to you: why.]');
    // what one picture adds to each runtime's answer, over its base64 (4/3 of the file): a fixed frame per runtime
    const base = b64(p.bytes);
    const mcp = JSON.stringify([{ type: 'text', text: 'x' }, ...pictureContent([p])]).length - JSON.stringify([{ type: 'text', text: 'x' }]).length;
    const codex = JSON.stringify([{ type: 'inputText', text: 'x' }, ...codexImageItems([p])]).length - JSON.stringify([{ type: 'inputText', text: 'x' }]).length;
    const route = JSON.stringify({ text: 'x', success: true, images: [{ data: p.data, mimeType: p.mimeType }] }).length - JSON.stringify({ text: 'x', success: true }).length;
    expect(mcp - base).toBe(',{"type":"image","data":"","mimeType":"image/png"}'.length);
    expect(codex - base).toBe(',{"type":"inputImage","imageUrl":"data:image/png;base64,"}'.length);
    expect(route - base).toBe(',"images":[{"data":"","mimeType":"image/png"}]'.length);
    console.log(`[tool pictures] a ${p.bytes.toLocaleString('en-US')}-byte PNG (${base.toLocaleString('en-US')} of base64) adds ${mcp - base} bytes over its base64 as an MCP image item (Claude Code, the tool bridge's answer), ${codex - base} as a Codex inputImage item, ${route - base} on the bridge's route`);
  });
});

describe('the tool bridge: Cursor, Grok, Gemini and Local · Hermes', () => {
  const setup = () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const registry = h.ctx.turnTools, token = registry.open('session-a');
    return { ...h, registry, token, post: (body: unknown) => call(h.app, 'POST', '/api/turn-tools/call', body, { [TURN_TOOLS_HEADER]: token }) };
  };

  it('the route answers a picture as its bytes and type beside the words, and nothing of where it is; a result with none is exactly as before', async () => {
    const f = setup(), s = studio();
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([pictureTool(s), wordsTool]) });
    const made = await f.post({ name: 'make_picture', input: {}, callId: 'c1' });
    expect(made).toEqual({ status: 200, json: { text: 'Made made.png.', success: true, images: [{ data: PNG.toString('base64'), mimeType: 'image/png' }] } });
    expect(JSON.stringify(made.json)).not.toContain(s.root);
    expect(await f.post({ name: 'words_only', input: {}, callId: 'c2' })).toEqual({ status: 200, json: { text: 'Only words.', success: true } });
  });

  it('the bridge process hands an MCP client the pictures as image items: at most four, only PNG, JPEG or WebP; words alone stay words alone', async () => {
    // a stand-in service on a port of its own: one tool, whose answer carries six images, one of them not a picture type
    const token = randomBytes(32).toString('hex'), data = PNG.toString('base64');
    let answer: unknown = { text: 'Made six.', success: true, images: [{ data, mimeType: 'image/gif' }, ...Array.from({ length: 5 }, (_, i) => ({ data, mimeType: i % 2 ? 'image/jpeg' : 'image/png' }))] };
    const service = http.createServer((req, res) => {
      if (req.headers[TURN_TOOLS_HEADER] !== token) { res.writeHead(404).end('{}'); return; }
      req.resume();
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/api/turn-tools' ? { tools: [{ name: 'make_picture', inputSchema: { type: 'object' } }] } : answer)));
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { service.close(() => resolve()); service.closeAllConnections(); }));
    const port = (service.address() as net.AddressInfo).port;
    const entry = path.join(REPO, 'server', 'agents', 'managed', 'tools-bridge.ts');
    const env = { SYSTEMROOT: process.env.SYSTEMROOT ?? '', PATH: process.env.PATH ?? '', TSX_TSCONFIG_PATH: path.join(REPO, 'tsconfig.server.json'), [TURN_TOOLS_URL_ENV]: `http://127.0.0.1:${port}`, [TURN_TOOLS_TOKEN_ENV]: token, [TURN_TOOLS_IDLE_ENV]: '60000' };
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', tsx, entry, '--turn-tools'], env, stderr: 'pipe' });
    const client = new Client({ name: 'stand-in-runtime', version: '1.0.0' });
    const limit = setTimeout(() => { const pid = transport.pid; if (pid) { try { process.kill(pid); } catch { /* gone */ } } }, 45_000);
    cleanup.push(async () => { clearTimeout(limit); const pid = transport.pid; await client.close().catch(() => undefined); if (pid) { try { process.kill(pid); } catch { /* already ended */ } } });
    await client.connect(transport, { timeout: 30_000 });
    const got = await client.callTool({ name: 'make_picture', arguments: {} }, undefined, { timeout: 25_000 });
    // the first four, of which the GIF is dropped: three image items after the words
    expect(got.content).toEqual([{ type: 'text', text: 'Made six.' }, { type: 'image', data, mimeType: 'image/png' }, { type: 'image', data, mimeType: 'image/jpeg' }, { type: 'image', data, mimeType: 'image/png' }]);
    expect(got.isError).toBe(false);
    answer = { text: 'Only words.', success: true };
    const words = await client.callTool({ name: 'make_picture', arguments: {} }, undefined, { timeout: 25_000 });
    expect(words.content).toEqual([{ type: 'text', text: 'Only words.' }]);
  }, 60_000);

});

describe('Claude Code: its in-process tools, through the real Agent SDK transport', () => {
  /** The stand-in Claude (managed-runtime-fixture.ts) with Agentic OS's own server reported connected, which after its refused
   * probes calls make_picture and words_only through the SDK's in-process server (mcp_message) and records each answer. */
  function standIn(root: string) {
    const script = runtimeFixture(root, 'claude');
    let source = fs.readFileSync(script, 'utf8');
    const swap = (from: string, to: string) => { expect(source.includes(from), from).toBe(true); source = source.replace(from, to); };
    swap("if(subtype==='initialize') { hooks=m.request.hooks;", "if(subtype==='initialize') { hooks=m.request.hooks;globalThis.sdkServers=m.request.sdkMcpServers||[];");
    swap("else if(subtype==='mcp_status') {", "else if(subtype==='mcp_status') {control(m.request_id,{mcpServers:(globalThis.sdkServers||[]).map(name=>({name,status:'connected',tools:[{name:'make_picture'},{name:'words_only'}]}))});} else if(false) {");
    swap("...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[])],model:'fixture-model',permissionMode", "...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[]),...(globalThis.sdkServers||[]).map(name=>({name,status:'connected'}))],model:'fixture-model',permissionMode");
    const from = source.indexOf("   msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'tool',name:'Write'");
    const to = source.indexOf("  } else if(m.type==='control_response' && m.response.request_id==='p1')", from);
    expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
    source = source.slice(0, from) + String.raw`
   await probe('host-init', {subtype:'mcp_message',server_name:'agentic_os',message:{jsonrpc:'2.0',id:6,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'stand-in',version:'1'}}}});
   const use = async (id, name) => { for (let i = 0; i < 200; i++) { const r = await probe(id + '-' + i, {subtype:'mcp_message',server_name:'agentic_os',message:{jsonrpc:'2.0',id:100 + i,method:'tools/call',params:{name,arguments:{}}}}); if (!/is stopping/.test(JSON.stringify(r))) return r; await new Promise(res => setTimeout(res, 25)); } return null; };
   record({fixture:'host-call', tool:'make_picture', answer: await use('pic', 'make_picture')});
   record({fixture:'host-call', tool:'words_only', answer: await use('words', 'words_only')});
   finish();
` + source.slice(to);
    fs.writeFileSync(script, source);
    return script;
  }

  it('a picture goes as an MCP image item, which Claude Code hands its model as an image block; words alone stay words alone', async () => {
    const root = fs.realpathSync.native(tmpDir('aos-claude-pictures-')), home = path.join(root, 'home'); fs.mkdirSync(home);
    const script = standIn(root), s = studio('fox.png');
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => void r.respond({ decision: 'allow-once' }) };
    const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), generation: randomUUID(), cwd: root, text: 'Make a picture.', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } as ManagedConfig, hostTools: hostTools([pictureTool(s), wordsTool]) };
    const handle = adapter.start(spec, sink);
    cleanup.push(async () => { await handle.close().catch(() => undefined); await handle.exited?.catch(() => undefined); });
    const result = await handle.done;
    expect(result.state).toBe('finished');
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.fixture === 'host-call');
    const [made, words] = calls.map((c) => c.answer.mcp_response.result);
    expect(made.content).toEqual([{ type: 'text', text: 'Made fox.png.' }, { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }]);
    expect(made.isError).toBeUndefined();
    expect(words.content).toEqual([{ type: 'text', text: 'Only words.' }]);
    expect(JSON.stringify(calls)).not.toContain(s.root);
  }, 60_000);
});

describe('Codex: dynamic tool output', () => {
  it('a picture goes as an inputImage item with a data URL after the words (its app-server protocol); words alone stay one inputText item', async () => {
    const root = fs.realpathSync.native(tmpDir('aos-codex-pictures-')), home = path.join(root, 'home'); fs.mkdirSync(home);
    const script = runtimeFixture(root, 'codex');
    let source = fs.readFileSync(script, 'utf8');
    const swap = (from: string, to: string) => { expect(source.includes(from), from).toBe(true); source = source.replace(from, to); };
    // the stand-in Codex calls Agentic OS's two tools, one after the other, then ends its turn (each answer is recorded)
    swap("   note('future/notification',{threadId:native});", "   send({id:'tp1',method:'item/tool/call',params:{threadId:native,turnId:turn,callId:'call-pic',tool:'agentic_os_make_picture',arguments:{}}});return;\n   note('future/notification',{threadId:native});");
    swap("  else if(m.id==='q2') {", "  else if(m.id==='tp1') send({id:'tp2',method:'item/tool/call',params:{threadId:native,turnId:turn,callId:'call-words',tool:'agentic_os_words_only',arguments:{}}});\n  else if(m.id==='tp2') finish();\n  else if(m.id==='q2') {");
    fs.writeFileSync(script, source);
    const s = studio('fox.png');
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' });
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => void r.respond({ decision: 'allow-once' }) } as RuntimeSink;
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Make a picture.', config: { policy: 'workspace', trustRuntime: true, model: 'fixture-model', access: 'standard' } as ManagedConfig, hostTools: hostTools([pictureTool(s), wordsTool]) }, sink);
    cleanup.push(async () => { await handle.close().catch(() => undefined); await handle.exited?.catch(() => undefined); });
    const result = await handle.done;
    expect(result.state).toBe('finished');
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const answer = (id: string) => calls.find((c) => c.id === id && !c.method)?.result;
    expect(answer('tp1')).toEqual({ contentItems: [{ type: 'inputText', text: 'Made fox.png.' }, { type: 'inputImage', imageUrl: `data:image/png;base64,${PNG.toString('base64')}` }], success: true });
    expect(answer('tp2')).toEqual({ contentItems: [{ type: 'inputText', text: 'Only words.' }], success: true });
    expect(JSON.stringify(calls.filter((c) => c.id === 'tp1' || c.id === 'tp2'))).not.toContain(s.root);
  }, 60_000);
});

describe('Local · Strata: an image part on the tool-result turn, against a stand-in model server', () => {
  const MODEL = `strata:${STANDIN_MODEL}`;
  /** A Local · Strata agent whose turn has make_picture. The stand-in model calls it once for a message that asks for a
   * picture, and answers in words to anything else (the tool's result, or the message of pictures after it). */
  async function strata(stand: Parameters<typeof startStandIn>[0], at: { root: string; file: string }) {
    const reply = ({ lastUser, messages }: StandInRequest) => (messages.at(-1)?.role === 'user' && /Make a picture/.test(lastUser) ? { tool: 'make_picture', args: {} } : { text: 'Seen.' });
    const standin = await startStandIn({ strict: true, ...stand, reply });
    const h = testApp();
    const local = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters: { local }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, hostTools: () => hostTools([pictureTool(at)]) });
    h.ctx.agents.managed = managed;
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); await standin.close(); });
    const s = managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Local eyes', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true } });
    const turn = async (text: string) => {
      const sent = await managed.send(s.id, { idempotencyKey: randomUUID(), text });
      await waitFor(() => { const a = managed.snapshot(s.id).actions.find(x => x.id === sent.id); return a && (a.terminalResult || ['failed', 'cancelled'].includes(a.delivery)) ? true : undefined; }, 30_000);
      await waitFor(() => (managed.custody.get(s.id)?.state === 'released' && !managed.get(s.id).activeAction && !h.ctx.providers.runner.running().length) || undefined, 15_000);
      return managed.get(s.id);
    };
    const chats = () => standin.requests.filter(r => r.path === '/v1/chat/completions').map(r => r.body);
    const saved = () => JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'local-conversations', `${managed.get(s.id).binding.nativeId}.json`), 'utf8'));
    const diagnostics = () => managed.snapshot(s.id).events.filter(e => e.kind === 'diagnostic').map(e => e.text);
    return { standin, managed, s, turn, chats, saved, diagnostics };
  }
  const withImages = (body: any) => body.messages.filter((m: any) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url'));

  it('a model that takes pictures: the picture comes in a message after the step\'s results, marked as the tool\'s; sent again with history on the next message; kept as a reference', async () => {
    const at = studio('fox.png');
    const f = await strata({ inputModalities: ['text', 'image'], imageTokens: 1_000 }, at);
    const done = await f.turn('Make a picture of a fox.');
    expect(done.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
    const [asked, answered] = f.chats();
    expect(withImages(asked)).toEqual([]);
    // after the call and its result: one message of the tool's picture, the words saying whose output it is
    const tail = answered.messages.slice(-3);
    expect(tail[0]).toMatchObject({ role: 'assistant', tool_calls: [expect.objectContaining({ function: expect.objectContaining({ name: 'make_picture' }) })] });
    expect(tail[1]).toMatchObject({ role: 'tool', content: 'Made fox.png.' });
    const shown = { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } };
    expect(tail[2]).toEqual({ role: 'user', content: [{ type: 'text', text: toolPicturesWords('make_picture', ['fox.png']) }, shown] });
    expect(tail[2].content[0].text).toBe('[Lattice Aspect: the picture make_picture returned, for you to look at: fox.png. This is the tool\'s output, not a message from the user.]');
    expect(f.diagnostics()).toContain(`Seen as a picture by ${STANDIN_MODEL}: fox.png (returned by make_picture).`);
    // stored as a reference with its folder, never the bytes; the request's own words never name the folder
    const saved = f.saved(), stored = saved.messages.find((m: any) => m.tool);
    expect(stored).toEqual({ role: 'user', content: toolPicturesWords('make_picture', ['fox.png']), images: [{ path: at.file, root: at.root, type: 'image/png', name: 'fox.png', bytes: 70, allowance: 2_880 }], tool: 'make_picture' });
    expect(JSON.stringify(saved)).not.toContain(PNG.toString('base64'));
    expect(JSON.stringify(answered)).not.toContain(at.root);
    expect(JSON.stringify(answered)).not.toMatch(/"tool":"make_picture"|"images":/);
    // what the picture added to the request: its base64, the data URL's head, the parts' frame and the message's words
    const added = Buffer.byteLength(JSON.stringify(answered)) - Buffer.byteLength(JSON.stringify({ ...answered, messages: answered.messages.slice(0, -1) }));
    expect(added - b64(PNG.length) - 'data:image/png;base64,'.length).toBe(JSON.stringify(tail[2]).length - JSON.stringify(shown.image_url.url).length + 2 + 1);
    console.log(`[tool pictures] Local · Strata: a ${PNG.length}-byte PNG adds ${added} bytes to the request: ${b64(PNG.length)} of base64 and ${added - b64(PNG.length)} of data URL head, parts and the message's words`);
    // the next message: the picture fits, so it is sent again in its place, read again from the tool's folder
    await f.turn('And its colour?');
    const again = f.chats().at(-1)!;
    expect(withImages(again)).toEqual([tail[2]]);
    expect(again.messages.at(-1)).toEqual({ role: 'user', content: 'And its colour?' });
    // once the picture is gone from its folder, a later request says so in its place
    fs.rmSync(at.file);
    await f.turn('Once more?');
    const later = f.chats().at(-1)!;
    expect(withImages(later)).toEqual([]);
    expect(JSON.stringify(later)).toContain('[Lattice Aspect: the picture fox.png make_picture returned earlier is no longer kept, so it is not shown here.]');
  }, 90_000);

  it('a model that takes no pictures: no image part, and the tool\'s result says in a plain line why', async () => {
    const at = studio('fox.png');
    const f = await strata({}, at);
    expect((await f.turn('Make a picture of a fox.')).execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
    const answered = f.chats().at(-1)!;
    expect(withImages(answered)).toEqual([]);
    expect(answered.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: expect.any(String), content: `Made fox.png.\n[Lattice Aspect: The picture fox.png this result returned is not shown to you: ${STANDIN_MODEL} does not take pictures (Strata at 127.0.0.1:${f.standin.port} lists it with text input only).]` });
    expect(f.saved().messages.some((m: any) => m.tool || m.images)).toBe(false);
  }, 60_000);

  it('a picture larger than the window leaves the turn going: the picture is left out with a note for that request, never sent over the window', async () => {
    // 4,096 tokens: the instructions, the tools and the result fit; a 2,880-token allowance beside them does not
    const at = studio('fox.png');
    const f = await strata({ inputModalities: ['text', 'image'], context: 4_096 }, at);
    const done = await f.turn('Make a picture of a fox.');
    expect(done.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
    const answered = f.chats().at(-1)!;
    expect(withImages(answered)).toEqual([]);
    expect(answered.messages.at(-1)).toEqual({ role: 'user', content: `${toolPicturesWords('make_picture', ['fox.png'])}\n\n[Lattice Aspect left out the picture make_picture returned (fox.png) to fit the model's window. Calling make_picture again shows it if it fits.]` });
  }, 60_000);
});

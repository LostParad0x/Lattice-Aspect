import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What these tests check is how a Local · Strata turn begins, fails and ends, not the repository observation around each
// turn (team-all-runtimes.test.ts says why that is answered at once here; the managed evidence tests cover it).
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { LocalManagedAdapter, localConfigProblem } from '../agents/managed/local.js';
import type { RuntimeSink } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { startStandIn, STANDIN_MODEL } from './local-standin.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

/**
 * Upgrade plan 4.5 (2026-11-11), "a running server is not an agent": a Local · Strata turn against a stand-in model server
 * through the real managed service, when the server dies, stalls or ends a reply unfinished, when the person stops a turn
 * between a tool call and its result, when the conversation outgrows the model's window, and when the server refuses it as
 * too long. Every turn must end with a plain reason, let its slot and custody go, and leave the conversation usable; a
 * strict stand-in (local-standin.ts) refuses what a strict server refuses. Nothing here reaches a real model server.
 */
const MODEL = `strata:${STANDIN_MODEL}`;
const HOST = /Strata at 127\.0\.0\.1:\d+/.source;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** adapter.windowTokens: the stand-in as a named endpoint with the owner's own figure for its window (review of 4.5). */
async function fixture(stand: Parameters<typeof startStandIn>[0] = {}, adapter: { streamIdleMs?: number; windowTokens?: number } = {}) {
  const standin = await startStandIn(stand);
  const h = testApp();
  const { windowTokens, ...rest } = adapter;
  const local = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir, ...rest, ...(windowTokens ? { endpoints: [{ id: 'standin', label: 'Strata', baseUrl: standin.url, healthPath: '/health', startTimeoutSec: 30, windowTokens }] } : {}) });
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { local }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); await standin.close(); });
  const create = (config: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Local teammate', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true, ...config } });
  /** Sends and waits until the turn has ended and its slot and custody are let go. */
  const turn = async (id: string, text: string) => {
    const sent = await managed.send(id, { idempotencyKey: randomUUID(), text });
    await waitFor(() => { const a = managed.snapshot(id).actions.find(x => x.id === sent.id); return a && (a.terminalResult || ['failed', 'cancelled'].includes(a.delivery)) ? true : undefined; }, 30_000);
    await waitFor(() => (managed.custody.get(id)?.state === 'released' && !managed.get(id).activeAction && !h.ctx.providers.runner.running().length) || undefined, 15_000);
    return { session: managed.get(id), action: managed.snapshot(id).actions.find(x => x.id === sent.id)! };
  };
  const saved = (id: string) => JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'local-conversations', `${managed.get(id).binding.nativeId}.json`), 'utf8'));
  const chats = () => standin.requests.filter(r => r.path === '/v1/chat/completions');
  const texts = (id: string) => managed.snapshot(id).events.filter(e => e.kind === 'text').map(e => e.text).join('');
  const diagnostics = (id: string) => managed.snapshot(id).events.filter(e => e.kind === 'diagnostic').map(e => e.text);
  /** Each completed tool call: its tool, whether it succeeded, and what the model was told. */
  const calls = (id: string) => managed.snapshot(id).events.filter(e => (e.kind === 'tool' || e.kind === 'change') && e.detail?.phase === 'completed').map(e => [e.text, e.detail?.ok, e.detail?.output] as [string, boolean, string]);
  return { h, standin, managed, create, turn, saved, chats, texts, diagnostics, calls };
}

describe('a Local · Strata turn when the server fails', () => {
  it('a server that dies in the middle of a reply: the turn fails with a plain reason, its slot and custody go, what arrived is kept, and the next message works', async () => {
    const f = await fixture({ strict: true });
    const s = f.create();
    f.standin.queue.push({ die: 'The answer begins with' });
    const first = await f.turn(s.id, 'Tell me the answer.');
    expect(first.session.execution).toBe('failed');
    expect(first.session.error).toMatch(new RegExp(`^${HOST} closed the connection in the middle of its reply \\(\\d+ characters of it had arrived; .+\\)\\. The reply is incomplete: what arrived is kept in the conversation, and no tool call from it was run\\.$`));
    const saved = f.saved(s.id);
    expect(saved.turns.at(-1).state).toBe('failed');
    expect(saved.messages.at(-1)).toEqual({ role: 'assistant', content: f.texts(s.id) });
    expect(f.texts(s.id)).toMatch(/^The /);
    // usable: the next message is answered whole on the same conversation, and the strict server accepted every request
    const next = await f.turn(s.id, 'Again, please.');
    expect(next.session.execution).toBe('finished');
    expect(f.texts(s.id)).toMatch(/Hello from the stand-in model\.$/);
    expect(f.standin.refused).toEqual([]);
    expect(f.saved(s.id).messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
  }, 60_000);

  it('a reply whose finish reason arrived is whole, even when the server then resets the connection instead of ending it', async () => {
    const f = await fixture({ strict: true });
    const s = f.create();
    f.standin.queue.push({ finishThenDie: 'All of the answer.' });
    const first = await f.turn(s.id, 'Answer, please.');
    expect(first.session.execution).toBe('finished');
    expect(f.texts(s.id)).toBe('All of the answer.');
    expect(f.saved(s.id).messages.at(-1)).toEqual({ role: 'assistant', content: 'All of the answer.' });
  }, 60_000);

  it('a reply that ends without finishing while a tool call is arriving: the call is never run, the turn fails saying so, and the next message works', async () => {
    const f = await fixture({ strict: true });
    const s = f.create({ policy: 'workspace', role: 'edit', approvals: 'trusted' });
    f.standin.queue.push({ unfinished: { text: 'Writing it now.', tool: { name: 'write_file', args: { path: 'half.txt', content: 'x'.repeat(300) } } } });
    const first = await f.turn(s.id, 'Write half.txt.');
    expect(first.session.execution).toBe('failed');
    expect(first.session.error).toMatch(new RegExp(`^${HOST} ended its reply without finishing it \\(no finish reason and no end marker; \\d+ characters of it had arrived\\)\\. What arrived is kept in the conversation, and no tool call from it was run\\.$`));
    expect(fs.existsSync(path.join(s.cwd, 'half.txt'))).toBe(false);
    expect(f.managed.snapshot(s.id).events.some(e => e.kind === 'change')).toBe(false);
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
  }, 60_000);

  it('a server that stops sending in the middle of a reply: stopped at the idle limit, said as Lattice Aspect\'s own, and the next message works', async () => {
    const f = await fixture({ strict: true }, { streamIdleMs: 1500 });
    const s = f.create();
    f.standin.queue.push({ stall: 'Let me think' });
    const first = await f.turn(s.id, 'Think hard.');
    expect(first.session.execution).toBe('failed');
    expect(first.session.error).toMatch(new RegExp(`^${HOST} sent nothing for 2 seconds in the middle of its reply, so Lattice Aspect stopped waiting \\(its own limit for a silent stream, not the server's; \\d+ characters of it had arrived\\)\\.`));
    await waitFor(() => f.standin.aborted > 0 || undefined);
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
  }, 60_000);

  it('a server that is down: the turn fails before anything is sent, saying so, and nothing is held', async () => {
    const f = await fixture();
    const s = f.create();
    await f.standin.close();
    const first = await f.turn(s.id, 'hello');
    expect(['failed']).toContain(first.session.execution);
    expect(first.session.error).toMatch(new RegExp(`Strata is not running at 127\\.0\\.0\\.1:\\d+`));
    expect(first.action.delivery).toBe('failed');
  }, 60_000);
});

describe('a Local · Strata turn stopped between a tool call and its result', () => {
  it('Stop while an edit waits for approval: both calls are answered "not run", nothing is written, and a strict server takes the next message', async () => {
    const f = await fixture({ strict: true });
    const s = f.create({ policy: 'workspace', role: 'edit' });
    f.standin.queue.push({ tools: [{ name: 'write_file', args: { path: 'one.txt', content: '1' } }, { name: 'write_file', args: { path: 'two.txt', content: '2' } }] });
    const sent = await f.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Write two files.' });
    await waitFor(() => f.managed.get(s.id).execution === 'awaiting-approval' || undefined, 20_000);
    await f.managed.interrupt(s.id);
    await waitFor(() => f.managed.snapshot(s.id).actions.find(a => a.id === sent.id)?.terminalResult || undefined, 20_000);
    await waitFor(() => (f.managed.custody.get(s.id)?.state === 'released' && !f.h.ctx.providers.runner.running().length) || undefined, 15_000);
    expect(f.managed.get(s.id).execution).toBe('interrupted');
    const saved = f.saved(s.id);
    expect(saved.turns.at(-1).state).toBe('interrupted');
    expect(saved.messages.slice(-2)).toEqual([{ role: 'tool', tool_call_id: 'call_write_file_0', content: 'Not run: the turn ended before Lattice Aspect ran this call.' }, { role: 'tool', tool_call_id: 'call_write_file_1', content: 'Not run: the turn ended before Lattice Aspect ran this call.' }]);
    expect(fs.existsSync(path.join(s.cwd, 'one.txt')) || fs.existsSync(path.join(s.cwd, 'two.txt'))).toBe(false);
    expect((await f.turn(s.id, 'Never mind. Say hello.')).session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
  }, 60_000);
});

describe('a Local · Strata conversation longer than the model\'s window', () => {
  it('fits every request to the window by the stated rule, says so, keeps everything saved, and the model reads a left-out result back by its id', async () => {
    // a strict server with a 4,096-token window, counting 3 characters a token, which refuses anything longer
    const f = await fixture({ strict: true, context: 4096 });
    const s = f.create();
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(s.cwd, `big${i}.txt`), `File ${i} first line\n${`line of file ${i} `.repeat(300)}\n`);
    for (let i = 1; i <= 5; i++) expect((await f.turn(s.id, `read big${i}.txt`)).session.execution).toBe('finished');
    // the model asks for the first file's result again, by the id its note gives
    f.standin.queue.push({ tool: 'recall_result', args: { id: 'r1', limit: 300 } }, { text: 'I read r1 again.' });
    expect((await f.turn(s.id, 'What did the first file say?')).session.execution).toBe('finished');
    // no request was ever longer than the window: the strict server refused none
    expect(f.standin.refused).toEqual([]);
    const chats = f.chats();
    for (const c of chats) expect(c.body.messages.reduce((n: number, m: unknown) => n + JSON.stringify(m).length, 0) + JSON.stringify(c.body.tools).length).toBeLessThanOrEqual((4096 - 1024) * 3);
    // what was left out says so, with the id to read it back by, and recall_result is offered from then on
    const later = chats.at(-1)!.body;
    expect(JSON.stringify(later.messages)).toMatch(/Lattice Aspect left out (this earlier read_file result \(\d[\d,]* characters\)|the first|.*turns? of this conversation)|the first \d+ turns? of this conversation (is|are) left out/);
    expect(later.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('recall_result');
    // the recalled result reached the model: its first characters, from the saved conversation
    const recalled = later.messages.filter((m: { role: string }) => m.role === 'tool').at(-1).content as string;
    expect(recalled).toMatch(/^Result r1 \(read_file\), characters 0 to 300 of \d+:\n1\tFile 1 first line\n/);
    expect(recalled).toMatch(/\[More: recall_result with id "r1" and offset 300\.\]$/);
    expect(f.diagnostics(s.id).some(d => /^To fit the model's window \(4,096 tokens, as Strata at 127\.0\.0\.1:\d+ reports it\), .* Nothing saved is removed; recall_result reads any of them again\.$/.test(d))).toBe(true);
    // nothing saved was removed: six turns, five reads and the recall, every result whole
    const saved = f.saved(s.id);
    expect(saved.messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(6);
    expect(saved.messages.filter((m: { role: string }) => m.role === 'tool')).toHaveLength(6);
    expect(saved.context).toMatchObject({ version: 1, recall: true, measure: { chars: expect.any(Number), tokens: expect.any(Number) } });
    expect(saved.context.shortened).toBeGreaterThan(0);
    // the confirmed policy says what the window is and whose figure it is
    expect(f.managed.get(s.id).effective?.runtime).toMatchObject({ window: expect.stringMatching(new RegExp(`^4,096 tokens, as ${HOST} reports it$`)), tools: expect.arrayContaining(['recall_result']) });
  }, 90_000);

  it('a server that reports no window refuses a request as too long: fitted to the window its refusal names and sent again once, and later turns are not refused', async () => {
    // it reports no window and counts 2.5 characters a token (more tokens than the 3 the adapter assumes before it has measured)
    const f = await fixture({ strict: true, reportContext: false, window: 5000, charsPerToken: 2.5 });
    const s = f.create();
    for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(s.cwd, `doc${i}.txt`), `Doc ${i}\n${`words of doc ${i} `.repeat(220)}\n`);
    for (let i = 1; i <= 6; i++) expect((await f.turn(s.id, `read doc${i}.txt`)).session.execution).toBe('finished');
    expect(f.standin.refused).toHaveLength(1);
    expect(f.standin.refused[0]!.body).toMatchObject({ error: { type: 'exceed_context_size_error', n_ctx: 5000 } });
    expect(f.diagnostics(s.id).filter(d => d.includes('refused the conversation'))).toEqual([expect.stringMatching(new RegExp(`^${HOST} refused the conversation as longer than the model's window \\(its words: "the request exceeds the available context size, try increasing it"\\)\\. Lattice Aspect fitted it to 5,000 tokens, as ${HOST} said when it refused a longer request and sent it again\\.$`))]);
    expect(f.saved(s.id).context.window).toMatchObject({ tokens: 5000, source: 'refused', basis: null });
    // the server's own count measured this conversation at 2.5 characters a token
    const measure = f.saved(s.id).context.measure;
    expect(measure.chars / measure.tokens).toBeCloseTo(2.5, 1);
  }, 120_000);

  it('a message that does not fit the window at all is refused before anything is sent, with the figures and whose they are; one refused only for Lattice Aspect\'s reserve for the reply says so', async () => {
    const f = await fixture({ strict: true, context: 4096 });
    const s = f.create();
    const reserve = 'of which Lattice Aspect keeps 1,024 tokens for the reply \\(its own reserve: a fifth of the window, at least 1,024 and at most 32,768 tokens\\)';
    // within the service's own 20,000-character bound for a message, and far beyond a 4,096-token window
    const first = await f.turn(s.id, `Please look at this: ${'q'.repeat(18_000)}`);
    expect(first.session.execution).toBe('failed');
    expect(first.session.error).toMatch(new RegExp(`^This message does not fit the model's window: it needs about [\\d,]+ tokens beside about [\\d,]+ for Lattice Aspect's instructions and the definitions of its 3 tools, about [\\d,]+ in all by Lattice Aspect's count, and ${STANDIN_MODEL}'s window is 4,096 tokens, as ${HOST} reports it, ${reserve}\\. Nothing was sent\\. Shorten it, or attach the material as a file for it to read in parts\\.$`));
    // about 3,400 tokens in all: within the model's 4,096, not beside the 1,024 Agentic OS keeps for the reply (review of 4.5)
    const second = await f.turn(s.id, `Please look at this: ${'q'.repeat(8000)}`);
    expect(second.session.error).toMatch(new RegExp(`^This message does not fit the model's window: .* about 3,[\\d]{3} in all by Lattice Aspect's count, and ${STANDIN_MODEL}'s window is 4,096 tokens, as ${HOST} reports it, ${reserve}\\. That much fits the model's window, but not beside the reserve, which Lattice Aspect keeps free so the model has room to answer: it is refused for that reason alone\\. Nothing was sent\\. Shorten it, or attach the material as a file for it to read in parts\\.$`));
    expect(second.session.error).not.toMatch(/larger window/);
    expect(f.chats()).toEqual([]);
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
  }, 60_000);

  // A server that reports its window (5,000 tokens) and counts 2 characters a token, more tokens than the 3 the adapter
  // assumes before it has measured, and sends no usage report (one that does corrects the count after its first reply,
  // before any request comes near the window). The second read brings the request to about 10,800 characters: within the
  // 11,928 the adapter's first estimate allows (3,976 tokens at 3 characters), beyond the server's 10,000 (5,000 at 2).
  const twoReads = async (stand: Parameters<typeof startStandIn>[0]) => {
    const f = await fixture({ strict: true, context: 5000, window: 5000, charsPerToken: 2, reportUsage: false, ...stand });
    const s = f.create();
    fs.writeFileSync(path.join(s.cwd, 'doc1.txt'), `Doc 1\n${'words of doc 1 '.repeat(200)}\n`);
    fs.writeFileSync(path.join(s.cwd, 'doc2.txt'), `Doc 2\n${'words of doc 2 '.repeat(370)}\n`);
    for (const text of ['read doc1.txt', 'read doc2.txt', 'Say hello.', 'Say hello again.']) expect((await f.turn(s.id, text)).session.execution).toBe('finished');
    return { f, s };
  };

  it('a server that refuses naming the window already used: the window is kept, Lattice Aspect\'s count is corrected from the server\'s own, said once the refit fits, and later turns are not refused (review of 4.5)', async () => {
    const { f, s } = await twoReads({});
    expect(f.standin.refused).toHaveLength(1);
    expect(f.standin.refused[0]!.body).toMatchObject({ error: { type: 'exceed_context_size_error', n_ctx: 5000, n_prompt_tokens: expect.any(Number) } });
    const said = f.diagnostics(s.id).filter(d => d.includes('refused the conversation'));
    expect(said).toEqual([expect.stringMatching(new RegExp(`^${HOST} refused the conversation as longer than the model's window \\(its words: "the request exceeds the available context size, try increasing it"\\), naming 5,000 tokens, the window it was fitted to\\. Lattice Aspect's count of tokens had run low, so it counts 2 characters a token for this conversation now \\(${HOST}'s own count of the refused request: [\\d,]+ tokens for [\\d,]+ characters\\) and fitted it again to the same window \\(5,000 tokens, as ${HOST} reports it\\) and sent it again\\.$`))]);
    // the window is not shrunk for good: nothing learned is kept, the count is the server's, and the policy names its window
    const saved = f.saved(s.id);
    expect(saved.context.window).toBeUndefined();
    expect(saved.context.measure).toMatchObject({ source: 'refusal' });
    expect(saved.context.measure.chars / saved.context.measure.tokens).toBeCloseTo(2, 1);
    expect(f.managed.get(s.id).effective?.runtime).toMatchObject({ window: expect.stringMatching(new RegExp(`^5,000 tokens, as ${HOST} reports it$`)) });
  }, 120_000);

  it('a refusal that names neither the window nor its count, while the window is the server\'s own: the count is lowered by a quarter, said as Lattice Aspect\'s own correction, and the window kept (review of 4.5)', async () => {
    const { f, s } = await twoReads({ hideWindow: true, hideCount: true });
    expect(f.standin.refused).toHaveLength(1);
    const said = f.diagnostics(s.id).filter(d => d.includes('refused the conversation'));
    expect(said).toEqual([expect.stringMatching(new RegExp(`^${HOST} refused the conversation as longer than the model's window \\(its words: "the request exceeds the available context size, try increasing it"\\), naming no window\\. Lattice Aspect's count of tokens had run low, so it counts 2\\.[23] characters a token for this conversation now \\(a quarter fewer than before, its own correction, since ${HOST} gave no count\\) and fitted it again to the same window \\(5,000 tokens, as ${HOST} reports it\\) and sent it again\\.$`))]);
    expect(f.saved(s.id).context).toMatchObject({ measure: { source: 'lowered' } });
    expect(f.saved(s.id).context.window).toBeUndefined();
  }, 120_000);

  it('a refusal whose refit still does not fit fails the turn saying so, never that it was sent again, and leaves the window as it was (review of 4.5)', async () => {
    const f = await fixture({ strict: true, context: 5000, window: 5000, charsPerToken: 2 });
    const s = f.create();
    // about 3,700 tokens by the adapter's first estimate, 5,500 by the server's count: refused, and too long at the corrected count
    const first = await f.turn(s.id, `Please read this: ${'q'.repeat(8900)}`);
    expect(first.session.execution).toBe('failed');
    expect(first.session.error).toMatch(new RegExp(`^${HOST} refused the conversation as longer than the model's window \\(its words: "the request exceeds the available context size, try increasing it"\\), naming 5,000 tokens, the window it was fitted to\\. Lattice Aspect's count of tokens had run low, so it counts 2 characters a token for this conversation now \\(${HOST}'s own count of the refused request: [\\d,]+ tokens for [\\d,]+ characters\\) and fitted it again to the same window \\(5,000 tokens, as ${HOST} reports it\\); even so, the conversation no longer fits the model's window: its instructions, tool definitions and newest messages need about [\\d,]+ tokens by Lattice Aspect's count, and ${STANDIN_MODEL}'s window is 5,000 tokens, as ${HOST} reports it, of which Lattice Aspect keeps 1,024 tokens for the reply \\(its own reserve: .+\\)\\. What it did so far is kept; send a shorter message to go on\\.$`));
    expect(f.diagnostics(s.id).some(d => /sent it again/.test(d))).toBe(false);
    expect(f.chats()).toHaveLength(1);
    expect(f.saved(s.id).context.window).toBeUndefined();
    expect(f.saved(s.id).context.measure).toMatchObject({ source: 'refusal' });
    // the next message fits (the long one is left out) and is answered; the window is still the server's own
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
    expect(f.managed.get(s.id).effective?.runtime).toMatchObject({ window: expect.stringMatching(new RegExp(`^5,000 tokens, as ${HOST} reports it$`)) });
    expect(f.standin.refused).toHaveLength(1);
  }, 60_000);

  it('the owner\'s instructions and the context packet reach the model on every request, carried whole once the turn that brought them is left out (review of 4.5)', async () => {
    const f = await fixture({ strict: true, context: 4096 });
    const s = f.create();
    // the owner's own selection: no files, his instructions only (the service sends the packet in front of the next message)
    f.managed.context(s.id, [], 'Never touch the migrations folder.');
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(s.cwd, `big${i}.txt`), `File ${i} first line\n${`line of file ${i} `.repeat(300)}\n`);
    // long requests, so whole turns must be left out, not only results
    for (let i = 1; i <= 5; i++) expect((await f.turn(s.id, `read big${i}.txt and say what it holds. ${'p'.repeat(2500)}`)).session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
    // sent by the service once, stored once
    expect(f.saved(s.id).messages.filter((m: { role: string; content: string }) => m.role === 'user' && m.content.startsWith('{"format":"agentic-context/'))).toHaveLength(1);
    // every request carried it
    for (const c of f.chats()) expect(JSON.stringify(c.body.messages)).toContain('Never touch the migrations folder.');
    const last = f.chats().at(-1)!.body;
    expect(last.messages[0].content).toMatch(/the first \d+ turns? of this conversation (is|are) left out of what you receive/);
    expect(last.messages[0].content).toContain('The context packet one of them brought (notes and the owner\'s instructions, as Lattice Aspect quoted them) is not left out: it comes whole, as it came, in front of the first message you receive.');
    expect(last.messages[1]).toMatchObject({ role: 'user', content: expect.stringMatching(/^\{"format":"agentic-context\/1",.*"userInstructions":"Never touch the migrations folder\.".*\}\n\nread big\d\.txt/) });
  }, 120_000);

  it('the owner\'s figure for the endpoint\'s window wins over a window the server under-reports, and the policy says which figure it is and where it came from (review of 4.5)', async () => {
    // the server reports 4,096; the owner sets 16,384, which this stand-in (not strict) serves
    const f = await fixture({ context: 4096 }, { windowTokens: 16_384 });
    const s = f.create();
    // about 4,700 tokens: more than the reported window leaves, within the owner's
    expect((await f.turn(s.id, `Please look at this: ${'q'.repeat(12_000)}`)).session.execution).toBe('finished');
    expect(f.chats()).toHaveLength(1);
    expect(f.managed.get(s.id).effective?.runtime).toMatchObject({ window: expect.stringMatching(new RegExp(`^16,384 tokens, the owner's figure for this endpoint \\(local\\.endpoints' windowTokens\\), used in place of the 4,096 ${HOST} reports$`)) });
    expect(f.managed.get(s.id).effective?.enforcement).toEqual(expect.arrayContaining([expect.stringMatching(/^Each request is fitted to the model's window \(16,384 tokens, the owner's figure .*\), of which Lattice Aspect keeps 3,277 tokens for the reply \(its own reserve/)]));
  }, 60_000);
});

describe('a Local · Strata reply whose tool call cannot be read (review of 4.5)', () => {
  it('a whole reply whose call has arguments that are not JSON: the call is not run, the model is told why, and a strict server takes the rest of the turn and the next message', async () => {
    const f = await fixture({ strict: true });
    const s = f.create();
    fs.writeFileSync(path.join(s.cwd, 'a.txt'), 'hello');
    f.standin.queue.push({ rawTool: { name: 'read_file', arguments: '{"path": "a.txt"' } }, { text: 'I could not read it.' });
    const first = await f.turn(s.id, 'Read a.txt.');
    expect(first.session.execution).toBe('finished');
    expect(f.calls(s.id)).toEqual([['read_file', false, 'Not run: The arguments are not valid JSON. Lattice Aspect ran nothing for this call; later requests show what you sent under "unparsed_arguments". Call it again with its arguments as one JSON object.']]);
    // the next request carried the call with its words as one JSON object; the saved conversation keeps what was sent
    const call = (body: { messages: Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }> }) => body.messages.find(m => m.role === 'assistant' && m.tool_calls)!.tool_calls![0]!.function.arguments;
    expect(JSON.parse(call(f.chats()[1]!.body))).toEqual({ unparsed_arguments: '{"path": "a.txt"' });
    expect(call(f.saved(s.id))).toBe('{"path": "a.txt"');
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
  }, 60_000);

  it('a reply cut at the server\'s length limit in the middle of a call: not run, nothing written, the result says where it was cut, and the conversation goes on', async () => {
    const f = await fixture({ strict: true });
    const s = f.create({ policy: 'workspace', role: 'edit', approvals: 'trusted' });
    f.standin.queue.push({ rawTool: { name: 'write_file', arguments: '{"path": "half.txt", "content": "xxxx', finish: 'length' } }, { text: 'Stopping here.' });
    expect((await f.turn(s.id, 'Write half.txt.')).session.execution).toBe('finished');
    expect(fs.existsSync(path.join(s.cwd, 'half.txt'))).toBe(false);
    expect(f.calls(s.id)).toEqual([['write_file', false, expect.stringMatching(new RegExp(`^Not run: The arguments are not valid JSON\\. Lattice Aspect ran nothing for this call \\(the reply ended at ${HOST}'s length limit in the middle of it\\); later requests show what you sent under "unparsed_arguments"\\.`))]]);
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
  }, 60_000);

  it('recall_result is refused when the request did not offer it (nothing has been left out yet)', async () => {
    const f = await fixture({ strict: true });
    const s = f.create();
    f.standin.queue.push({ tool: 'recall_result', args: { id: 'r1' } }, { text: 'Understood.' });
    expect((await f.turn(s.id, 'Read something back.')).session.execution).toBe('finished');
    expect(f.chats()[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name)).not.toContain('recall_result');
    expect(f.calls(s.id)).toEqual([['recall_result', false, 'There is no tool named "recall_result" in this request: Lattice Aspect offers it once something of this conversation has been left out or cut to fit the model\'s window, and nothing has been yet.']]);
  }, 60_000);
});

describe('the saved conversation of a Local · Strata agent (review of 4.5)', () => {
  it('appends each new message during a turn instead of writing the whole conversation again, saves it whole when the turn ends, and reads in a tail an unfinished turn left', async () => {
    const f = await fixture({ strict: true });
    // Ask: the write waits for approval, which holds the turn in the middle
    const s = f.create({ policy: 'workspace', role: 'edit' });
    fs.writeFileSync(path.join(s.cwd, 'a.txt'), 'hello');
    f.standin.queue.push({ tool: 'read_file', args: { path: 'a.txt' } }, { tool: 'write_file', args: { path: 'b.txt', content: 'x' } });
    const sent = await f.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Read a.txt, then write b.txt.' });
    await waitFor(() => f.managed.get(s.id).execution === 'awaiting-approval' || undefined, 20_000);
    const id = f.managed.get(s.id).binding.nativeId!, dir = path.join(f.h.config.dataDir, 'local-conversations'), tailFile = path.join(dir, `${id}.tail.jsonl`);
    // while it waits: the whole file holds what the turn began with, the tail what it added since, a line each
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
    expect(fs.readFileSync(tailFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map((t: { i: number; m: { role: string } }) => [t.i, t.m.role])).toEqual([[2, 'assistant'], [3, 'tool'], [4, 'assistant']]);
    await f.managed.interrupt(s.id);
    await waitFor(() => f.managed.snapshot(s.id).actions.find(a => a.id === sent.id)?.terminalResult || undefined, 20_000);
    await waitFor(() => (f.managed.custody.get(s.id)?.state === 'released' && !f.h.ctx.providers.runner.running().length) || undefined, 15_000);
    // the turn's end saved it whole, the unanswered write answered "not run", and the tail is gone
    expect(fs.existsSync(tailFile)).toBe(false);
    const saved = f.saved(s.id);
    expect(saved.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool']);
    // a tail an unfinished turn left (the app stopped in the middle of it): each line read in at the position it was written
    // for, one the whole file already holds passed over, a line cut by the stop ignored
    const n = saved.messages.length;
    fs.writeFileSync(tailFile, [JSON.stringify({ i: n - 1, m: saved.messages[n - 1] }), JSON.stringify({ i: n, m: { role: 'user', content: 'A message the app had appended.' } }), JSON.stringify({ i: n + 1, m: { role: 'assistant', content: 'Its answer.' } }), '{"i":'].join('\n'));
    expect((await f.turn(s.id, 'Say hello.')).session.execution).toBe('finished');
    expect(f.chats().at(-1)!.body.messages.map((m: { content: unknown }) => m.content).filter((c: unknown) => c === 'A message the app had appended.')).toHaveLength(1);
    expect(f.saved(s.id).messages.slice(n).map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([['user', 'A message the app had appended.'], ['assistant', 'Its answer.'], ['user', 'Say hello.'], ['assistant', 'Hello from the stand-in model.']]);
    expect(fs.existsSync(tailFile)).toBe(false);
    expect(f.standin.refused).toEqual([]);
  }, 60_000);
});

describe('a Local · Strata turn reports that it is alive, and says what it is', () => {
  it('reports to the service while it streams, so the idle limit counts a busy turn as busy', async () => {
    const standin = await startStandIn();
    cleanup.push(() => standin.close());
    const dir = tmpDir('aos-local-alive-'), data = path.join(dir, 'data'), work = path.join(dir, 'work'); fs.mkdirSync(data); fs.mkdirSync(work);
    const adapter = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: data });
    const raws: Array<{ method?: string; at: number }> = [];
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined, raw: (_r, method) => { raws.push({ method, at: Date.now() }); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'slow', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true } }, sink);
    try {
      await new Promise(r => setTimeout(r, 4800));
      expect(raws.length).toBeGreaterThanOrEqual(2);
      expect(raws.every(r => r.method === 'strata/alive')).toBe(true);
      // throttled: at most one every 2 seconds
      for (let i = 1; i < raws.length; i++) expect(raws[i]!.at - raws[i - 1]!.at).toBeGreaterThanOrEqual(1900);
    } finally { await handle.interrupt(); await handle.done; }
  }, 30_000);

  it('reports to the service while a tool call\'s arguments stream with nothing else, so a long call is not taken for idle (review of 4.5)', async () => {
    const standin = await startStandIn();
    cleanup.push(() => standin.close());
    // one call whose 60-odd characters of arguments arrive one every 100 ms: about 6 seconds with no text at all
    standin.queue.push({ slowTool: { name: 'list_files', args: { path: '.', note: 'x'.repeat(45) } } });
    const dir = tmpDir('aos-local-alive-tool-'), data = path.join(dir, 'data'), work = path.join(dir, 'work'); fs.mkdirSync(data); fs.mkdirSync(work);
    const adapter = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: data });
    const raws: number[] = [], events: string[] = [];
    const sink: RuntimeSink = { binding: () => undefined, acknowledged: () => undefined, event: (e) => { events.push(e.kind); }, request: () => undefined, resolved: () => undefined, raw: (_r, method) => { if (method === 'strata/alive') raws.push(Date.now()); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'List the folder.', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true } }, sink);
    try {
      await new Promise(r => setTimeout(r, 4800));
      // the call has not finished arriving: no tool has run, no text came, and still the turn reported itself alive
      expect(events.filter(k => k === 'tool' || k === 'text')).toEqual([]);
      expect(raws.length).toBeGreaterThanOrEqual(2);
      expect(raws.at(-1)! - raws[0]!).toBeGreaterThanOrEqual(1900);
    } finally { await handle.interrupt(); await handle.done; }
  }, 30_000);

  it('says it can review or edit, and to lead a team as its Orchestrator, never that it lacks the team\'s tools', () => {
    const problem = localConfigProblem({ model: MODEL, policy: 'workspace', role: 'coordinate', trustRuntime: true });
    // since its command tool (2026-11-11) it tests in Standard Local (local-command.test.ts)
    expect(problem).toMatch(/ can review, edit or \(in Standard Local\) test\. To have it lead a team, make it the team's Orchestrator\. It leads from the Review role\.$/);
    expect(problem).not.toMatch(/team tools, which it does not have/);
  });
});

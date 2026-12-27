import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LoopSlice } from '../lib/loop-yield.js';
import { dayOf } from '../../shared/usage-tokens.js';
import { SessionTokens, TOKEN_SESSIONS_VERSION, claudePrompt, codexCounts, codexRaw, tokenSessionsFile } from '../platform/usage-sessions.js';
import { tmpDir } from './helpers.js';

/**
 * Token activity from Claude Code's and Codex's own session files (2026-11-20, platform/usage-sessions.ts). Every fixture
 * here is synthetic, shaped as the key names measured on the owner's PC (names only were taken; no text, no figure of
 * his): Claude Code's assistant `message.usage` and `message.id`, written a line per content block; Codex's
 * `token_usage_record` with its `response_id`, the `token_count` that repeats it, and an older rollout with only
 * cumulative `token_count`s. Read incrementally, each response is counted once, and so is each prompt the person sent.
 */
// today at noon, so the minutes before it are today too (the files themselves are written now, after it or before)
const NOW = new Date().setHours(12, 0, 0, 0);
const at = (msAgo = 0) => new Date(NOW - msAgo).toISOString();
const TODAY = dayOf(NOW);
const SESSION = '0a1b2c3d-1111-4222-8333-444455556666';
const OTHER = '9f8e7d6c-1111-4222-8333-444455556666';

function stores() {
  const root = tmpDir();
  const claude = path.join(root, 'claude-projects'), codex = path.join(root, 'codex', 'sessions');
  fs.mkdirSync(path.join(claude, 'C--work-demo'), { recursive: true });
  fs.mkdirSync(path.join(codex, '2026', '11', '20'), { recursive: true });
  const data = tmpDir();
  const make = (opts: Partial<ConstructorParameters<typeof SessionTokens>[0]> = {}) => new SessionTokens({ dataDir: data, dirs: () => ({ claudeProjects: claude, codexSessions: codex }), now: () => NOW, ...opts });
  return { claude, codex, data, make, main: path.join(claude, 'C--work-demo', `${SESSION}.jsonl`), rollout: (name: string) => path.join(codex, '2026', '11', '20', `rollout-2026-11-20T10-00-00-${name}.jsonl`) };
}
const lines = (...xs: unknown[]) => xs.map((x) => `${JSON.stringify(x)}\n`).join('');

const assistant = (o: { id: string; output: number; input?: number; cacheRead?: number; cacheWrite?: number; session?: string; model?: string; sidechain?: boolean; agentId?: string }) => ({
  parentUuid: null, isSidechain: !!o.sidechain, ...(o.agentId ? { agentId: o.agentId } : {}), type: 'assistant', sessionId: o.session ?? SESSION, timestamp: at(60_000), requestId: 'req_synthetic',
  message: { model: o.model ?? 'claude-opus-5-5', id: o.id, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'synthetic reply' }], stop_reason: null,
    usage: { input_tokens: o.input ?? 0, cache_creation_input_tokens: o.cacheWrite ?? 0, cache_read_input_tokens: o.cacheRead ?? 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: o.cacheWrite ?? 0 }, output_tokens: o.output, service_tier: 'standard' } },
});
const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ parentUuid: null, isSidechain: false, type: 'user', sessionId: SESSION, timestamp: at(120_000), promptId: 'p-synthetic', message: { role: 'user', content }, ...extra });

const CLAUDE_MAIN = lines(
  user('Fix the build.'),
  assistant({ id: 'msg_A', input: 5, cacheRead: 1000, cacheWrite: 20, output: 1 }),
  assistant({ id: 'msg_A', input: 5, cacheRead: 1000, cacheWrite: 20, output: 1 }),
  assistant({ id: 'msg_A', input: 5, cacheRead: 1000, cacheWrite: 20, output: 40 }),
  user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
  user('<system-reminder>a notice</system-reminder>'),
  user('<system-reminder>a notice</system-reminder>\nPlease carry on.'),
  user('<task-notification>a background task ended</task-notification>'),
  user('<command-message>review</command-message>\n<command-name>/review</command-name>'),
  user([{ type: 'text', text: '[Request interrupted by user]' }]),
  user('Caveat: synthetic', { isMeta: true }),
  user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]),
  assistant({ id: 'msg_B', input: 2, cacheRead: 3000, output: 10 }),
  // Claude Code's placeholder answer for an API error, and a line of another session (a copied history): not counted here
  assistant({ id: 'msg_C', output: 0, model: '<synthetic>' }),
  assistant({ id: 'msg_D', input: 900, output: 900, session: OTHER }),
);
// a sub-agent's transcript: its tokens count, its prompts are not the person's
const CLAUDE_SUB = lines(
  { ...user('Look into the build.'), isSidechain: true, agentId: 'a1' },
  assistant({ id: 'msg_S1', input: 1, cacheRead: 500, output: 100, sidechain: true, agentId: 'a1' }),
);
const CLAUDE_DAY = { turns: 4, counted: 3, input: 8, cacheRead: 4500, cacheWrite: 20, output: 150, total: 4678 };
// the session's own file without its sub-agent's
const CLAUDE_MAIN_DAY = { turns: 4, counted: 2, input: 7, cacheRead: 4000, cacheWrite: 20, output: 50, total: 4077 };

const usage = (input: number, cached: number, output: number, reasoning = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });
const meta = (source: unknown) => ({ timestamp: at(300_000), type: 'session_meta', payload: { id: 'thread-synthetic', timestamp: at(300_000), cwd: 'C:\\work', originator: 'codex-tui', cli_version: '0.0.0', source, model_provider: 'openai' } });
const event = (payload: Record<string, unknown>) => ({ timestamp: at(60_000), type: 'event_msg', payload });
const record = (rid: string, u: ReturnType<typeof usage>) => ({ timestamp: at(60_000), type: 'token_usage_record', ordinal: 1, payload: { thread_id: 't', turn_id: 'u', session_id: 's', root_turn_id: 'u', response_id: rid, usage: u, turn_token_usage: u, thread_token_usage: u } });
const tokenCount = (total: ReturnType<typeof usage>, last: ReturnType<typeof usage>) => event({ type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 }, rate_limits: null });
const CODEX_RECORDS = lines(meta('cli'), event({ type: 'task_started', turn_id: 'u1' }), record('resp_1', usage(1000, 800, 50, 20)), tokenCount(usage(1000, 800, 50, 20), usage(1000, 800, 50, 20)),
  event({ type: 'task_started', turn_id: 'u2' }), record('resp_2', usage(2000, 1500, 100)), tokenCount(usage(3000, 2300, 150, 20), usage(2000, 1500, 100)));
// a sub-agent's rollout that also holds a copy of resp_2: counted once, and no turn
const CODEX_COPY = lines(meta({ subagent: { thread_spawn: {} } }), event({ type: 'task_started', turn_id: 'u3' }), record('resp_2', usage(2000, 1500, 100)), record('resp_3', usage(10, 0, 5)));
// an older rollout: cumulative token_counts only (one repeated), turns as user_message events
const CODEX_OLD = lines(meta('vscode'), event({ type: 'user_message', message: 'synthetic' }), tokenCount(usage(100, 0, 10), usage(100, 0, 10)), tokenCount(usage(100, 0, 10), usage(100, 0, 10)),
  event({ type: 'user_message', message: 'synthetic' }), tokenCount(usage(300, 100, 30), usage(200, 100, 20)));
const CODEX_DAY = { turns: 4, counted: 5, input: 910, cacheRead: 2400, cacheWrite: 0, output: 185, reasoning: 20, total: 3495 };

const day = (s: SessionTokens) => s.days(TODAY, TODAY).get(TODAY) ?? {};

describe('what one line holds', () => {
  it('a Claude Code prompt is the person\'s: typed, a slash command or a picture, never a tool result, a notice or a meta record', () => {
    const prompts = CLAUDE_MAIN.trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'user');
    expect(prompts.map((r) => claudePrompt(r))).toEqual([true, false, false, true, false, true, false, false, true]);
    expect(claudePrompt({ ...user('A question.'), isSidechain: true })).toBe(false);
    expect(claudePrompt({ ...user('A summary.'), isCompactSummary: true })).toBe(false);
  });
  it('Codex\'s input counts its cache: read fresh is what is left, the total as reported', () => {
    expect(codexCounts(codexRaw(usage(1000, 800, 50, 20)))).toEqual({ input: 200, cacheRead: 800, cacheWrite: 0, output: 50, reasoning: 20, total: 1050 });
    expect(codexCounts({ input: 10, output: 2 })).toEqual({ input: 10, output: 2, total: 12 });
  });
});

describe('reading the session files', () => {
  it('wakes immediately on Release, coalesces repeated releases during a pass and never wakes after Quit', async () => {
    const s = stores();
    let held = true;
    const reader = s.make({ background: true, paused: () => held ? 'Paused' : undefined });
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    const pass = vi.spyOn(reader, 'pass');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      reader.start();
      await vi.advanceTimersToNextTimerAsync();
      expect(await pass.mock.results[0]!.value).toMatchObject({ skipped: 'paused' });
      held = false;
      reader.resume();
      held = true;
      reader.resume();
      held = false;
      reader.resume();
      // Release again before an interrupted tick has published its result.
      let finish!: () => void;
      pass.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ files: 0, bytes: 0, pendingBytes: 1, pendingFiles: 1, ms: 0, skipped: 'paused' });
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(pass).toHaveBeenCalledTimes(2);
      held = true;
      held = false;
      reader.resume();
      reader.resume();
      finish();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(pass).toHaveBeenCalledTimes(3);
      await pass.mock.results[2]!.value;
      expect(day(reader).claude).toEqual(CLAUDE_MAIN_DAY);
      expect(vi.getTimerCount()).toBe(1);
      await reader.stop();
      reader.resume();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(pass).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); await reader.stop(); }
  });

  it('joins an interrupted pass at Quit and reopens its checkpoint without double counting', async () => {
    const s = stores();
    const tokens = s.make({ passBytes: 700 });
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    expect((await tokens.pass()).pendingBytes).toBeGreaterThan(0);
    const active = tokens.pass();
    expect(tokens.pass()).toBe(active);
    await tokens.stop();
    expect(await active).toMatchObject({ skipped: 'stopped' });
    expect(fs.existsSync(tokenSessionsFile(s.data))).toBe(true);
    const restarted = s.make();
    await restarted.pass();
    await restarted.pass();
    expect(day(restarted).claude).toEqual(CLAUDE_MAIN_DAY);
  });

  it('reads archived Codex rollouts once across a copy, a move and a restart', async () => {
    const s = stores(), tokens = s.make(), archive = path.join(path.dirname(s.codex), 'archived_sessions');
    fs.mkdirSync(archive);
    const current = s.rollout(SESSION);
    fs.writeFileSync(current, CODEX_OLD);
    fs.copyFileSync(current, path.join(archive, path.basename(current)));
    fs.writeFileSync(path.join(archive, path.basename(s.rollout(OTHER))), lines(record('other', usage(2, 0, 1))));
    await tokens.pass();
    expect(day(tokens).codex).toMatchObject({ counted: 3, total: 333 });
    await tokens.stop();
    fs.unlinkSync(current);
    const again = s.make();
    await again.pass();
    expect(day(again).codex).toMatchObject({ counted: 3, total: 333 });
    await again.stop();
  });

  it('keeps the first reply through a busy week and a restart when a new rollout repeats it', async () => {
    const s = stores(), tokens = s.make();
    const row = (i: number) => lines({ timestamp: at(), type: 'token_usage_record', payload: { response_id: 'r' + i, usage: usage(2, 0, 1) } });
    fs.writeFileSync(s.rollout(SESSION), Array.from({ length: 48001 }, (_, i) => row(i)).join(''));
    await tokens.pass();
    await tokens.stop();
    fs.writeFileSync(s.rollout(OTHER), row(0));
    const again = s.make();
    await again.pass();
    expect(day(again).codex).toMatchObject({ counted: 48001, total: 144003 });
    await again.stop();
  }, 30000);

  it('counts each Claude Code response once, at its largest, and each prompt the person sent; sub-agents\' tokens without turns', async () => {
    const s = stores();
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    fs.mkdirSync(path.join(s.claude, 'C--work-demo', SESSION, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(s.claude, 'C--work-demo', SESSION, 'subagents', 'agent-a1.jsonl'), CLAUDE_SUB);
    // a workflow's agent, and the workflow's own journal beside it (no usage line in it)
    fs.mkdirSync(path.join(s.claude, 'C--work-demo', SESSION, 'subagents', 'workflows', 'run-1'), { recursive: true });
    fs.writeFileSync(path.join(s.claude, 'C--work-demo', SESSION, 'subagents', 'workflows', 'run-1', 'agent-w1.jsonl'), lines(assistant({ id: 'msg_W1', input: 3, output: 30, sidechain: true, agentId: 'w1' })));
    fs.writeFileSync(path.join(s.claude, 'C--work-demo', SESSION, 'subagents', 'workflows', 'run-1', 'journal.jsonl'), lines({ type: 'started' }, { type: 'result' }));
    // not a session file: a tool's output folder beside it, and a file whose name is no session id
    fs.mkdirSync(path.join(s.claude, 'C--work-demo', SESSION, 'tool-results'), { recursive: true });
    fs.writeFileSync(path.join(s.claude, 'C--work-demo', SESSION, 'tool-results', 'x.jsonl'), CLAUDE_MAIN);
    fs.writeFileSync(path.join(s.claude, 'C--work-demo', 'notes.jsonl'), CLAUDE_MAIN);
    const tokens = s.make();
    const r = await tokens.pass();
    expect(r).toMatchObject({ files: 4, pendingFiles: 0, pendingBytes: 0 });
    const withWorkflow = { ...CLAUDE_DAY, counted: 4, input: 11, output: 180, total: 4711 };
    expect(day(tokens).claude).toEqual(withWorkflow);
    // a second pass finds nothing new and counts nothing again
    expect(await tokens.pass()).toMatchObject({ files: 0, bytes: 0 });
    expect(day(tokens).claude).toEqual(withWorkflow);
    expect(tokens.source('claude')).toEqual({ kind: 'sessions', since: TODAY });
  });

  it('Codex: per-response records once by response id, an older rollout by the change of its cumulative total; turns as each file marks them', async () => {
    const s = stores();
    fs.writeFileSync(s.rollout('records'), CODEX_RECORDS);
    fs.writeFileSync(s.rollout('copy'), CODEX_COPY);
    fs.writeFileSync(s.rollout('old'), CODEX_OLD);
    const tokens = s.make();
    await tokens.pass();
    expect(day(tokens).codex).toEqual(CODEX_DAY);
    expect(day(tokens).claude).toBeUndefined();
  });

  it('reads on from where it left off: a partial last line waits, a byte budget splits the reading, and a restart counts nothing twice', async () => {
    const s = stores();
    const whole = CLAUDE_MAIN, cut = whole.indexOf('msg_B') + 10;
    fs.writeFileSync(s.main, whole.slice(0, cut));
    const first = s.make();
    const r1 = await first.pass();
    // the line cut in half is left for the next pass, and is not counted as pending until the file changes
    expect(r1.pendingBytes).toBe(0);
    expect(day(first).claude).toMatchObject({ turns: 4, counted: 1, output: 40 });
    fs.appendFileSync(s.main, whole.slice(cut));
    // a new reader (the app started again) goes on from the offset it saved
    const again = s.make();
    await again.pass();
    expect(day(again).claude).toEqual(CLAUDE_MAIN_DAY);
    // the same files read with a budget of a few hundred bytes a pass come to the same counts
    const small = stores();
    fs.writeFileSync(small.main, whole);
    fs.writeFileSync(small.rollout('records'), CODEX_RECORDS);
    const slow = small.make({ passBytes: 700 });
    let passes = 0;
    for (let r = await slow.pass(); r.pendingBytes > 0 && passes < 200; r = await slow.pass()) passes++;
    expect(passes).toBeGreaterThan(3);
    expect(slow.source('claude').reading).toBeUndefined();
    expect(day(slow).claude).toEqual(CLAUDE_MAIN_DAY);
    expect(day(slow).codex).toMatchObject({ turns: 2, counted: 2, input: 700, total: 3150 });
  });

  it('a file that shrank or was replaced is read again with its earlier counts dropped; a deleted one keeps its days; one older than 90 days is not read', async () => {
    const s = stores();
    fs.writeFileSync(s.rollout('records'), CODEX_RECORDS);
    const tokens = s.make();
    await tokens.pass();
    expect(day(tokens).codex).toMatchObject({ counted: 2, total: 3150 });
    // replaced by a rollout with other first bytes (and the same responses): read again, counted once
    fs.writeFileSync(s.rollout('records'), CODEX_RECORDS.replace('codex-tui', 'codex-xyz'));
    await tokens.pass();
    expect(day(tokens).codex).toMatchObject({ counted: 2, total: 3150 });
    // shrunk to its first two responses' worth: the second goes
    const firstTurn = CODEX_RECORDS.split('\n').slice(0, 4).join('\n') + '\n';
    fs.writeFileSync(s.rollout('records'), firstTurn);
    await tokens.pass();
    expect(day(tokens).codex).toMatchObject({ turns: 1, counted: 1, total: 1050 });
    // deleted (Claude Code and Codex clean old sessions up): its counts stay for the days they cover
    fs.rmSync(s.rollout('records'));
    await tokens.pass();
    expect(day(tokens).codex).toMatchObject({ turns: 1, counted: 1, total: 1050 });
    // last written 100 days ago: not read at all
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    const old = (NOW - 100 * 24 * 60 * 60_000) / 1000;
    fs.utimesSync(s.main, old, old);
    expect(await tokens.pass()).toMatchObject({ files: 0, bytes: 0 });
    expect(day(tokens).claude).toBeUndefined();
  });

  it('ends the pass when Pause interrupts the reply index, even if it clears before the next check', async () => {
    const s = stores();
    let trigger = false, observed = false;
    const tokens = s.make({ paused: () => {
      if (!trigger || observed) return undefined;
      observed = true;
      return 'Paused';
    } });
    const repeated = assistant({ id: 'msg_second', output: 20 });
    fs.writeFileSync(s.main, lines(assistant({ id: 'msg_first', output: 10 }), repeated));
    await tokens.pass();
    fs.appendFileSync(s.main, lines(repeated, assistant({ id: 'msg_third', output: 30 })));
    // Yield after indexing the first reply, before the repeated reply is known.
    const due = vi.spyOn(LoopSlice.prototype, 'due', 'get').mockImplementation(() => {
      if (tokens['responseSamples'].size === 1 && !observed) trigger = true;
      return trigger && !observed;
    });
    try {
      const held = await tokens.pass();
      expect(observed).toBe(true);
      expect(held).toMatchObject({ files: 0, bytes: 0, skipped: 'paused' });
      expect(day(tokens).claude).toMatchObject({ counted: 2, output: 30 });
    } finally { due.mockRestore(); }
    expect(await tokens.pass()).toMatchObject({ files: 1, pendingBytes: 0 });
    expect(day(tokens).claude).toMatchObject({ counted: 3, output: 60 });
  });

  it('reads nothing while paused, writes nothing while read-only, starts again on another version (never adding), and a failure touches nothing else', async () => {
    const s = stores();
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    let paused: string | undefined = 'Paused by the owner';
    const tokens = s.make({ paused: () => paused });
    expect(await tokens.pass()).toMatchObject({ skipped: 'paused', files: 0, bytes: 0 });
    expect(day(tokens).claude).toBeUndefined();
    paused = undefined;
    await tokens.pass();
    expect(day(tokens).claude).toEqual(CLAUDE_MAIN_DAY);
    const saved = JSON.parse(fs.readFileSync(tokenSessionsFile(s.data), 'utf8'));
    expect(saved.version).toBe(TOKEN_SESSIONS_VERSION);
    // what is kept is where reading got to and the counts: no message text
    expect(JSON.stringify(saved)).not.toMatch(/Fix the build|synthetic reply|Please carry on/);
    // another version: the files are read again from the start, and the counts come out the same, not doubled
    fs.writeFileSync(tokenSessionsFile(s.data), JSON.stringify({ ...saved, version: 99 }));
    const fresh = s.make();
    expect(day(fresh).claude).toBeUndefined();
    await fresh.pass();
    expect(day(fresh).claude).toEqual(CLAUDE_MAIN_DAY);
    // read-only: counted in memory, nothing written
    const ro = stores();
    fs.writeFileSync(ro.main, CLAUDE_MAIN);
    const readOnly = ro.make({ readOnly: () => true });
    await readOnly.pass();
    expect(day(readOnly).claude).toEqual(CLAUDE_MAIN_DAY);
    expect(fs.existsSync(tokenSessionsFile(ro.data))).toBe(false);
    // a pass that fails is logged and answered; nothing throws
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = new SessionTokens({ dataDir: tmpDir(), dirs: () => { throw new Error('no stores'); } });
    await expect(broken.pass()).resolves.toMatchObject({ files: 0, bytes: 0 });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    // missing stores are no stores: nothing to read, nothing taken as deleted
    const none = new SessionTokens({ dataDir: tmpDir(), dirs: () => ({ claudeProjects: path.join(tmpDir(), 'absent'), codexSessions: path.join(tmpDir(), 'absent') }) });
    expect(await none.pass()).toMatchObject({ files: 0, pendingFiles: 0 });
    await tokens.stop();
    expect(await tokens.pass()).toMatchObject({ skipped: 'stopped' });
  });

  it('records the key names real sessions carried (names only), so the page no longer says "not yet seen"', async () => {
    const s = stores();
    fs.writeFileSync(s.main, CLAUDE_MAIN);
    fs.writeFileSync(s.rollout('records'), CODEX_RECORDS);
    fs.writeFileSync(s.rollout('old'), CODEX_OLD);
    const tokens = s.make();
    await tokens.pass();
    const names = tokens.names();
    expect(names.claude?.keys).toEqual(expect.arrayContaining(['usage.input_tokens', 'usage.cache_read_input_tokens', 'usage.cache_creation_input_tokens', 'usage.output_tokens', 'usage.cache_creation.ephemeral_1h_input_tokens']));
    expect(names.codex?.keys).toEqual(expect.arrayContaining(['token_usage_record.usage.input_tokens', 'token_usage_record.usage.cached_input_tokens', 'token_count.info.total_token_usage.input_tokens']));
    expect(names.codex?.seenAt).toBe(at(60_000));
    // names only: no figure among them
    expect(JSON.stringify([...names.claude!.keys, ...names.codex!.keys])).not.toMatch(/\d{2,}/);
  });
});

it('drains a backlog on successive turns, checks pause and saves one complete index', async () => {
  const s = stores();
  fs.writeFileSync(s.main, lines(...Array.from({ length: 12 }, (_, i) => assistant({ id: 'burst-' + i, output: 1 }))));
  let paused = false;
  const tokens = s.make({ background: true, passBytes: 50, paused: () => paused ? 'wait' : undefined });
  const first = await tokens.pass();
  expect(first.pendingBytes).toBeGreaterThan(0);
  expect(fs.existsSync(tokenSessionsFile(s.data))).toBe(false);
  paused = true;
  expect(await tokens.pass()).toMatchObject({ skipped: 'paused', pendingBytes: first.pendingBytes });
  paused = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const run = vi.spyOn(tokens, 'pass');
    tokens.start();
    for (let i = 0; i < 14; i++) {
      await vi.advanceTimersByTimeAsync(i ? 2 : 30_000);
      expect(run).toHaveBeenCalledTimes(i + 1);
      if (!(await run.mock.results[i]!.value).pendingBytes) break;
    }
    const n = run.mock.calls.length;
    expect(n).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(run).toHaveBeenCalledTimes(n);
    expect([...s.make().observations()].flatMap(f => f.samples)).toHaveLength(12);
  } finally { vi.useRealTimers(); await tokens.stop(); }
});

it('saves a partial scan on stop and resumes it without losing or doubling a reply', async () => {
  const s = stores();
  fs.writeFileSync(s.main, lines(assistant({ id: 'first', output: 1 }), assistant({ id: 'second', output: 1 })));
  const t = s.make({ passBytes: 10 });
  expect((await t.pass()).pendingBytes).toBeGreaterThan(0);
  await t.stop();
  const again = s.make();
  expect([...again.observations()][0]?.samples).toHaveLength(1);
  await again.pass();
  expect([...again.observations()][0]?.samples).toHaveLength(2);
});

it('keeps the last complete index if publication fails and retries even on an idle pass', async () => {
  const s = stores(), t = s.make(), file = tokenSessionsFile(s.data);
  fs.writeFileSync(s.main, lines(assistant({ id: 'one', output: 9 })));
  await t.pass();
  const old = fs.readFileSync(file, 'utf8');
  fs.appendFileSync(s.main, lines(assistant({ id: 'two', output: 5 })));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('busy'));
  try {
    await t.pass();
    expect(error).toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(old);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  } finally { rename.mockRestore(); error.mockRestore(); }
  expect((await t.pass()).files).toBe(0);
  expect([...s.make().observations()][0]?.samples).toHaveLength(2);
});

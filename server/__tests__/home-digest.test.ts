import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentSummary, AgentTurn } from '../../shared/types.js';
import { DIGEST_LIMITS } from '../../shared/digest.js';
import { buildDigest, promptsInTranscript, QUIET_MS, type DigestInput } from '../home/digest.js';
import { ACTIVE_WRITE_MS, AWAY_MS, FIRST_LOOK_MS, LastActive } from '../home/last-active.js';
import type { FileFacts, TranscriptFile } from '../agents/transcripts.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Home's "Since you were last here" (upgrade plan 2.5): the digest for each state, its "since" boundary, nothing new, a
 * team task's recorded changes and reported tests, its bounds and its honesty; the last-active record; and the routes,
 * which show what a fixture transcript did and clear on "seen". Fixture stores only, in temporary folders.
 */
const root = tmpDir('aos-digest-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse('2026-11-10T08:00:00.000Z');
const SINCE = '2026-11-10T00:00:00.000Z';
const at = (min: number) => new Date(Date.parse(SINCE) + min * 60_000).toISOString();
const agent = (id: string, extra: Partial<AgentSummary> = {}): AgentSummary => ({ key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Thread ${id}`, origin: 'claude-cli', state: 'ended', stateSource: 'file-activity', send: [], canOpenTerminal: false, lastActivityAt: at(60), ...extra });
const input = (agents: AgentSummary[], extra: Partial<DigestInput> = {}): DigestInput => ({ since: SINCE, sinceFrom: 'asked', agents, facts: new Map(), turns: [], now: NOW, ...extra });
const facts = (tail: FileFacts['tail'], meta: FileFacts['meta'] = {}): FileFacts => ({ meta, tail });

describe('the digest says how each thread stands', () => {
  it('reads a watched session from its transcript: finished, failed, waiting, stopped, quiet and working', async () => {
    const f = new Map<string, FileFacts>([
      ['claude:fin', facts({ lastUser: { id: '10:0', at: at(10) }, lastAssistantText: { id: '20:0', at: at(50), text: 'All four checks pass.' } })],
      ['claude:err', facts({ lastUser: { id: '10:0', at: at(10) }, error: { id: '30:0', at: at(40), text: 'API error: overloaded' } })],
      ['claude:ask', facts({ lastAssistantText: { id: '20:0', at: at(30), text: 'Done.' }, blockedAsk: { id: '25:0', at: at(31), text: 'Push to main?' } })],
      ['claude:stop', facts({ lastAssistantText: { id: '20:0', at: at(5), text: 'Starting.' }, stopped: { id: '40:0', at: at(6), text: 'Interrupted by the user' } })],
      ['claude:quiet', facts({ lastAssistantText: { id: '20:0', at: at(5), text: 'Running the build.' }, openTool: { id: '30:0', name: 'Bash', at: at(6) } })],
      ['claude:busy', facts({ lastAssistantText: { id: '20:0', at: at(5), text: 'Building.' } })],
      ['claude:fresh', facts({ lastAssistantText: { id: '20:0', at: at(5), text: 'Reading.' }, openTool: { id: '30:0', name: 'Read', at: at(479) } })],
    ]);
    const d = await buildDigest(input([agent('fin'), agent('err'), agent('ask'), agent('stop'), agent('quiet'), agent('busy', { state: 'working', stateSource: 'claude-cli' }), agent('fresh', { state: 'active', lastActivityAt: new Date(NOW - 60_000).toISOString() })], { facts: f }));
    const by = Object.fromEntries(d.entries.map((e) => [e.key.slice(7), e]));
    expect(by.fin).toMatchObject({ state: 'finished', source: 'transcript', said: { text: 'All four checks pass.' } });
    expect(by.err).toMatchObject({ state: 'failed', why: 'API error: overloaded' });
    expect(by.ask).toMatchObject({ state: 'waiting', why: 'Push to main?' });
    expect(by.stop).toMatchObject({ state: 'stopped', why: 'Interrupted by the user' });
    expect(by.quiet).toMatchObject({ state: 'quiet', why: 'It started a step and nothing has come since.' });
    expect(by.busy!.state).toBe('working');
    // mid-step but written a minute ago: in progress, not quiet
    expect(by.fresh!.state).toBe('working');
    expect(NOW - Date.parse(by.quiet!.at)).toBeGreaterThanOrEqual(QUIET_MS);
    // what needs the owner comes first
    expect(d.entries.map((e) => e.state)).toEqual(['waiting', 'failed', 'quiet', 'stopped', 'finished', 'working', 'working']);
    expect(d.counts).toEqual({ waiting: 1, failed: 1, quiet: 1, stopped: 1, finished: 1, working: 2 });
    // a watched session's turn count is not guessed
    expect(by.fin!.turns).toBeUndefined();
  });

  it('reads the app\u2019s own turns and a managed session\u2019s own record', async () => {
    const turn = (id: string, extra: Partial<AgentTurn>): AgentTurn => ({ id, provider: 'codex', kind: 'continue', permission: 'edits', cwd: 'C:\\work', message: 'go', startedAt: at(10), state: 'done', sessionId: 'aaaaaaaa-1', ...extra });
    const turns = [turn('t0', { startedAt: at(-90), endedAt: at(-80) }), turn('t1', { endedAt: at(20), resultText: 'Merged the branch.' }), turn('t2', { startedAt: at(30), endedAt: at(35), state: 'failed', error: 'exit 1' })];
    const managed = agent('m1', { key: 'claude:m1', managedId: 'm1', origin: 'agentic-os', stateSource: 'agentic-os' });
    const d = await buildDigest(input([agent('aaaaaaaa-1', { key: 'codex:aaaaaaaa-1', provider: 'codex' }), managed], {
      turns,
      managed: () => ({ execution: 'awaiting-approval', sends: 3, said: { text: 'May I run the migration?', at: at(55) } }),
    }));
    const [m, c] = d.entries;
    expect(m).toMatchObject({ key: 'claude:m1', state: 'waiting', source: 'managed', turns: 3, why: 'It waits for your approval.', said: { text: 'May I run the migration?' } });
    // the turn that ended before `since` is not counted; the newest says how it stands
    expect(c).toMatchObject({ key: 'codex:aaaaaaaa-1', state: 'failed', source: 'app-turn', turns: 2, why: 'exit 1', said: { text: 'Merged the branch.' } });
  });

  it('leaves out what happened at or before `since`, and says nothing when nothing is new', async () => {
    const d = await buildDigest(input([agent('on', { lastActivityAt: SINCE }), agent('after', { lastActivityAt: new Date(Date.parse(SINCE) + 1).toISOString() })]));
    expect(d.entries.map((e) => e.key)).toEqual(['claude:after']);
    const none = await buildDigest(input([agent('old', { lastActivityAt: at(-5) }), agent('older', { lastActivityAt: at(-500), state: 'working' })]));
    expect(none).toMatchObject({ entries: [], more: 0, counts: {}, since: SINCE });
  });

  it('carries a team task\u2019s recorded changes and the tests the agent reported', async () => {
    const changes = Array.from({ length: 11 }, (_, i) => `src/file-${i}.ts`);
    const d = await buildDigest(input([agent('m2', { key: 'codex:m2', provider: 'codex', managedId: 'm2' })], {
      managed: () => ({ execution: 'finished', sends: 1 }),
      teamWork: [{ sessionKey: 'codex:m2', team: 'Release crew', changes, tests: [{ command: 'npm test', result: '212 passed' }] }],
    }));
    const team = d.entries[0]!.team!;
    expect(team.name).toBe('Release crew');
    expect(team.changes).toHaveLength(DIGEST_LIMITS.changes);
    expect(team.moreChanges).toBe(11 - DIGEST_LIMITS.changes);
    expect(team.tests).toEqual([{ command: 'npm test', result: '212 passed' }]);
  });

  it('is bounded in count and in size', async () => {
    const many = Array.from({ length: 20 }, (_, i) => agent(`n${i}`, { title: 'T'.repeat(500) }));
    const f = new Map(many.map((a) => [a.key, facts({ lastAssistantText: { id: '9:0', at: at(30), text: 'w '.repeat(400) } })]));
    const d = await buildDigest(input(many, { facts: f }));
    expect(d.entries).toHaveLength(DIGEST_LIMITS.entries);
    expect(d.more).toBe(20 - DIGEST_LIMITS.entries);
    expect(d.counts.finished).toBe(20);
    for (const e of d.entries) {
      expect(e.title.length).toBeLessThanOrEqual(DIGEST_LIMITS.title);
      expect(e.said!.text.length).toBeLessThanOrEqual(DIGEST_LIMITS.said);
    }
    expect(JSON.stringify(d).length).toBeLessThan(12_000);
  });

  it('counts a watched session\u2019s prompts only when its transcript read reaches back to `since`', async () => {
    const file = path.join(root, 'prompts.jsonl');
    const rec = (type: 'user' | 'assistant', ts: string, text: string) => JSON.stringify({ type, timestamp: ts, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] } }) + '\n';
    fs.writeFileSync(file, [rec('user', at(-30), 'before'), rec('assistant', at(-29), 'ok'), rec('user', at(10), 'one'), rec('assistant', at(11), 'ok'), rec('user', at(20), 'two'), rec('assistant', at(21), 'done')].join(''));
    const f: TranscriptFile = { provider: 'claude', sessionId: 'p', file, mtimeMs: 0, size: fs.statSync(file).size };
    expect(await promptsInTranscript(f, SINCE)).toBe(2);
    // a read that starts after `since` would count short: no count
    const big = path.join(root, 'big.jsonl');
    fs.writeFileSync(big, rec('user', at(-30), 'x'.repeat(300_000)) + rec('user', at(10), 'one') + rec('assistant', at(11), 'ok'));
    expect(await promptsInTranscript({ ...f, file: big, size: fs.statSync(big).size }, SINCE)).toBeUndefined();
    expect(await promptsInTranscript(undefined, SINCE)).toBeUndefined();
    const d = await buildDigest(input([agent('p')], { facts: new Map([['claude:p', facts({ lastAssistantText: { id: '1:0', at: at(21), text: 'done' } })]]), promptsSince: () => promptsInTranscript(f, SINCE) }));
    expect(d.entries[0]!.turns).toBe(2);
  });
});

describe('the last-active record', () => {
  it('starts 12 hours back, writes at most once a minute, starts a new visit after a gap, and clears on seen', () => {
    let now = NOW;
    const dir = path.join(root, 'active');
    const rec = new LastActive(dir, { now: () => now });
    expect(rec.since()).toEqual({ at: new Date(NOW - FIRST_LOOK_MS).toISOString(), from: 'first' });
    expect(rec.touch()).toMatchObject({ wrote: true, since: new Date(NOW - FIRST_LOOK_MS).toISOString() });
    const file = path.join(dir, 'home', 'last-active.json');
    const first = fs.readFileSync(file, 'utf8');
    now += ACTIVE_WRITE_MS - 1;
    expect(rec.touch().wrote).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(first);
    now += 1;
    expect(rec.touch()).toMatchObject({ wrote: true, since: new Date(NOW - FIRST_LOOK_MS).toISOString() });
    const left = new Date(now).toISOString();
    now += AWAY_MS;
    // back after a gap: the digest starts where the last visit ended
    expect(rec.touch()).toMatchObject({ wrote: true, since: left });
    // the record survives a restart
    expect(new LastActive(dir, { now: () => now }).since()).toEqual({ at: left, from: 'last-active' });
    expect(rec.seen()).toEqual({ since: new Date(now).toISOString() });
    expect(new LastActive(dir, { now: () => now }).state()).toEqual({ lastActiveAt: new Date(now).toISOString(), since: new Date(now).toISOString() });
    fs.writeFileSync(file, '{ not json');
    expect(new LastActive(dir, { now: () => now }).since().from).toBe('first');
  });
});

describe('the digest routes', () => {
  it('show what a fixture transcript did since the record, and clear on seen', async () => {
    const { app } = testApp();
    const store = process.env.AGENTIC_OS_CLAUDE_PROJECTS!;
    expect(store.startsWith(process.env.TEMP!)).toBe(true);
    const dir = path.join(store, 'C--work-digest');
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date(Date.now() - 5 * 60_000).toISOString();
    const lines = [{ type: 'user', timestamp: ts, cwd: 'C:\\work\\digest', message: { role: 'user', content: 'Tidy the README' } }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'The README is tidy.' }] } }];
    fs.writeFileSync(path.join(dir, '0d0d0d0d-0000-4000-8000-000000000001.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    expect((await call(app, 'GET', '/api/home/digest?since=yesterday-ish')).status).toBe(400);
    const active = await call(app, 'POST', '/api/home/active');
    expect(active.status).toBe(200);
    expect(active.json.wrote).toBe(true);
    const first = await call(app, 'GET', '/api/home/digest');
    expect(first.json.sinceFrom).toBe('last-active');
    expect(first.json.entries).toHaveLength(1);
    expect(first.json.entries[0]).toMatchObject({ key: 'claude:0d0d0d0d-0000-4000-8000-000000000001', state: 'finished', source: 'transcript', turns: 1, said: { text: 'The README is tidy.' } });

    const seen = await call(app, 'POST', '/api/home/digest/seen');
    expect(seen.status).toBe(200);
    const after = await call(app, 'GET', '/api/home/digest');
    expect(after.json.since).toBe(seen.json.since);
    expect(after.json.entries).toEqual([]);
    // the same reading for an earlier start the caller names
    const asked = await call(app, 'GET', `/api/home/digest?since=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`);
    expect(asked.json).toMatchObject({ sinceFrom: 'asked', entries: [{ state: 'finished' }] });
  });
});

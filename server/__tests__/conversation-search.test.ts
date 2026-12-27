import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SEARCH_CAPS, scanWords } from '../../shared/conversation-search.js';
import { ConversationSearch, scanConversations, type SearchCaps, type SearchSource } from '../agents/search.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Search inside conversations (upgrade plan 2.5): finds what was said inside a transcript, keeps each cap and says which
 * one it stopped at, lets a newer search cancel the older, never holds the event loop past the list reader's bound (the
 * pattern of agents-list-yields.test.ts), and leaves GET /api/search as it was. Fixture stores only, in temporary folders.
 */
const root = tmpDir('aos-convsearch-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ts = (min: number) => new Date(Date.parse('2026-11-10T00:00:00.000Z') + min * 60_000).toISOString();
const user = (text: string, min = 0) => ({ type: 'user', timestamp: ts(min), message: { role: 'user', content: text } });
const said = (text: string, min = 0) => ({ type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolOut = (text: string, min = 0) => ({ type: 'user', timestamp: ts(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } });
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** A transcript in `dir` from records (or ready lines); answers its source, newest by `mtime`. */
function transcript(dir: string, n: number, recs: Array<object | string>, mtime = Date.now() - n * 1000): SearchSource {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uuid(n)}.jsonl`);
  fs.writeFileSync(file, recs.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join(''));
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
  const st = fs.statSync(file);
  return { key: `claude:${uuid(n)}`, provider: 'claude', title: `Conversation ${n}`, file: { provider: 'claude', sessionId: uuid(n), file, mtimeMs: st.mtimeMs, size: st.size } };
}
const caps = (c: Partial<SearchCaps> = {}): SearchCaps => ({ ...SEARCH_CAPS, ...c });

describe('search inside conversations', () => {
  it('finds what the owner and the agent said, ignoring case, with who, when, a snippet and the record to open', async () => {
    const recs = [user('Please rename the Flux Capacitor module', 1), toolOut('the flux capacitor appears in tool output', 2), said('I renamed the flux capacitor to Drive.', 3), said(`${'x'.repeat(3000)} a flux capacitor deep inside ${'y'.repeat(3000)}`, 4), said('They say "hello" twice', 5)];
    const src = transcript(path.join(root, 'find'), 1, recs);
    const r = await scanConversations('FLUX   capacitor', [src], caps());
    // newest first, and never the tool's output
    expect(r.hits.map((h) => [h.role, h.at])).toEqual([['assistant', ts(4)], ['assistant', ts(3)], ['user', ts(1)]]);
    const lines = fs.readFileSync(src.file.file, 'utf8').split('\n');
    const offsetOf = (i: number) => Buffer.byteLength(lines.slice(0, i).map((l) => l + '\n').join(''));
    expect(r.hits[1]).toMatchObject({ key: src.key, title: 'Conversation 1', snippet: 'I renamed the flux capacitor to Drive.', locator: { offset: offsetOf(2), eventId: `${offsetOf(2)}:0` } });
    expect(r.hits[2]!.locator.offset).toBe(0);
    // a long message gives a short piece around the words
    expect(r.hits[0]!.snippet).toMatch(/^….*a flux capacitor deep inside.*…$/);
    expect(r.hits[0]!.snippet.length).toBeLessThan(200);
    expect(r.scan).toMatchObject({ searched: 1, total: 1, partial: 0 });
    expect(r.scan.stopped).toBeUndefined();
    expect(scanWords(r.scan)).toBeUndefined();
    // a quote is found as written, though the transcript escapes it
    expect((await scanConversations('say "hello"', [src], caps())).hits.map((h) => h.snippet)).toEqual(['They say "hello" twice']);
    expect((await scanConversations('not said anywhere', [src], caps())).hits).toEqual([]);
  });

  it('keeps the conversation cap and says so', async () => {
    const dir = path.join(root, 'sessions');
    const sources = Array.from({ length: 5 }, (_, i) => transcript(dir, 10 + i, [said(`checkpoint ${i}`)]));
    const r = await scanConversations('checkpoint', sources, caps({ sessions: 2 }));
    expect(r.hits.map((h) => h.snippet)).toEqual(['checkpoint 0', 'checkpoint 1']);
    expect(r.scan).toMatchObject({ searched: 2, total: 5, stopped: 'sessions' });
    expect(scanWords(r.scan)).toBe('Searched the 2 most recent conversations of 5.');
  });

  it('reads only the newest part of a long conversation and says so', async () => {
    const src = transcript(path.join(root, 'bytes'), 20, [said('the old marker words', 1), ...Array.from({ length: 60 }, (_, i) => said(`filler ${i} ${'z'.repeat(3000)}`, 2)), said('a fresh marker line', 3)]);
    const r = await scanConversations('marker', [src], caps({ bytesPerSession: 64 * 1024 }));
    expect(r.hits.map((h) => h.snippet)).toEqual(['a fresh marker line']);
    expect(r.scan.partial).toBe(1);
    expect(scanWords(r.scan)).toBe('Searched 1 conversation; of one long one, only the newest 0.1 MB.');
    expect((await scanConversations('marker', [src], caps())).hits).toHaveLength(2);
  });

  it('keeps the match caps, overall and per conversation, and says so', async () => {
    const dir = path.join(root, 'hits');
    const sources = [0, 1, 2].map((i) => transcript(dir, 30 + i, Array.from({ length: 5 }, (_, k) => said(`deploy step ${i}.${k}`, k))));
    const capped = await scanConversations('deploy', sources, caps({ hits: 4, perSession: 3 }));
    expect(capped.hits).toHaveLength(4);
    expect(capped.scan).toMatchObject({ searched: 2, stopped: 'hits' });
    expect(scanWords(capped.scan)).toBe('Stopped at 4 matches, after the 2 most recent conversations of 3.');
    const perSession = await scanConversations('deploy', sources, caps({ perSession: 2 }));
    expect(perSession.hits.map((h) => h.snippet)).toEqual(['deploy step 0.4', 'deploy step 0.3', 'deploy step 1.4', 'deploy step 1.3', 'deploy step 2.4', 'deploy step 2.3']);
  });

  it('keeps the time cap and says so', async () => {
    const dir = path.join(root, 'time');
    const sources = [0, 1, 2].map((i) => transcript(dir, 40 + i, [said('one'), said('two'), said('three')]));
    // a clock that moves a second each time the scan looks at it
    let t = 0;
    const r = await scanConversations('t', sources, caps({ totalMs: 1500 }), undefined, () => (t += 1000) - 1000);
    expect(r.scan).toMatchObject({ searched: 1, total: 3, stopped: 'time' });
    expect(scanWords(r.scan)).toBe('Stopped at the 1.5 s limit, after the most recent conversation of 3.');
  });

  it('lets a newer search cancel the older, and runs one at a time', async () => {
    const src = transcript(path.join(root, 'cancel'), 50, [said('alpha beta')]);
    const search = new ConversationSearch();
    let releaseOlder!: (s: SearchSource[]) => void;
    const order: string[] = [];
    const older = search.search('alpha', () => new Promise<SearchSource[]>((resolve) => { releaseOlder = resolve; }));
    const newer = search.search('alpha', async () => { order.push('newer reads'); return [src]; });
    await new Promise((r) => setTimeout(r, 20));
    // the newer waits for the older to end before it reads anything
    expect(order).toEqual([]);
    releaseOlder([src]);
    const [a, b] = await Promise.all([older, newer]);
    expect(a.scan).toMatchObject({ stopped: 'cancelled', searched: 0 });
    expect(a.hits).toEqual([]);
    expect(scanWords(a.scan)).toBe('A newer search replaced this one.');
    expect(b.hits).toHaveLength(1);
    expect(order).toEqual(['newer reads']);
  });

  it('scans a large store while a 5 ms timer keeps firing within 50 ms', { timeout: 60_000 }, async () => {
    const dir = path.join(root, 'large');
    const big = JSON.stringify(toolOut(`needle ${'q'.repeat(400_000)} needle`));
    const chatter = Array.from({ length: 160 }, (_, i) => said(`chatter ${i} ${'w'.repeat(4000)}`));
    // each about 1.1 MB: the words only in the opening line (past the per-conversation cap) and in huge tool results (not said)
    const sources = Array.from({ length: 30 }, (_, i) => transcript(dir, 100 + i, [user('needle at the start'), ...chatter, big, ...chatter.slice(0, 40)]));
    let last = performance.now(), maxGap = 0;
    const tick = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    let r: Awaited<ReturnType<typeof scanConversations>>;
    try {
      r = await scanConversations('needle', sources, caps({ totalMs: 60_000 }));
      maxGap = Math.max(maxGap, performance.now() - last);
    } finally {
      clearInterval(tick);
    }
    expect(r.scan).toMatchObject({ searched: 30, total: 30, partial: 30 });
    expect(r.hits).toEqual([]);
    expect(maxGap).toBeLessThan(50);
  });
});

describe('the search routes', () => {
  it('leave GET /api/search as it was and find words inside a fixture conversation, opening at the record', async () => {
    const { app } = testApp();
    const store = process.env.AGENTIC_OS_CLAUDE_PROJECTS!;
    expect(store.startsWith(process.env.TEMP!)).toBe(true);
    const src = transcript(path.join(store, 'C--work-search'), 7, [{ ...user('Name this thread Orchid Release', 1), cwd: 'C:\\work\\search' }, said('Working on the orchid release notes now.', 2), said('The release notes are written.', 3)], Date.now());
    const plain = await call(app, 'GET', '/api/search?q=orchid');
    expect(plain.status).toBe(200);
    expect(Object.keys(plain.json).sort()).toEqual(['agents', 'notes', 'projects']);
    expect(plain.json.agents.map((a: { key: string }) => a.key)).toEqual([src.key]);

    const inside = await call(app, 'GET', '/api/search/conversations?q=Orchid%20release');
    expect(inside.status).toBe(200);
    expect(inside.json.hits.map((h: { role: string; snippet: string }) => [h.role, h.snippet])).toEqual([['assistant', 'Working on the orchid release notes now.'], ['user', 'Name this thread Orchid Release']]);
    expect(inside.json.scan).toMatchObject({ searched: 1, total: 1, caps: { sessions: SEARCH_CAPS.sessions, bytesPerSession: SEARCH_CAPS.bytesPerSession } });
    const hit = inside.json.hits[0];
    const page = await call(app, 'GET', `/api/agents/claude/${src.file.sessionId}/transcript?around=${hit.locator.offset}`);
    expect(page.json.events.map((e: { id: string }) => e.id)).toContain(hit.locator.eventId);

    expect((await call(app, 'GET', `/api/search/conversations?q=${'a'.repeat(201)}`)).status).toBe(400);
    expect((await call(app, 'GET', '/api/search/conversations?q=o')).json).toMatchObject({ hits: [], scan: { searched: 0, total: 0 } });
  });
});

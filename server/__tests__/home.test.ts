import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Overview, OverviewProject, Project } from '../../shared/types.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { DEFAULT_NEWS_FEEDS, decodeEntities, feedUrlProblem, NEWS_LIMITS, NewsService, nextSlowDown, parseFeed, parsePageHeadlines, rateLimitBudget, resolveNewsConfig, retryAfterMs, type NewsConfig, type NewsStatus } from '../home/news.js';
import { ACTIVE_DAYS, homeProjects, touched } from '../home/service.js';
import { healthChecks, type HealthSources } from '../health/checks.js';

/**
 * The Home screen (the owner, 2026-11-07): what replaces "Set up your first workspace". Its projects keep the 30-day rule, its
 * news reads only the feeds in the config, with a timeout and a cache, and nothing here sends, starts or grants anything.
 */

const NOW = Date.parse('2026-11-07T15:00:00Z');
const daysAgo = (d: number, h = 0) => new Date(NOW - d * 86_400_000 - h * 3_600_000).toISOString();
const project = (id: string, extra: Partial<Project> = {}): Project => ({ id, name: id, kind: 'software', description: '', tags: [], archived: false, createdAt: daysAgo(90), updatedAt: daysAgo(90), ...extra });
const entry = (id: string, extra: Partial<OverviewProject> = {}, p: Partial<Project> = {}): OverviewProject => ({ project: project(id, p), summaryStale: false, agents: { working: 0, idle: 0, today: 0 }, ...extra });

describe('Home projects: touched within 30 days', () => {
  it('lists a project touched by a session, a commit or a note within the window, the newest touch first, and counts the rest as quiet', () => {
    const overview: Pick<Overview, 'projects'> = {
      projects: [
        entry('by-session', { lastActivityAt: daysAgo(2), agents: { working: 1, idle: 3, today: 1 } }),
        entry('by-commit', { lastCommit: { at: daysAgo(10), subject: 'Tidy the router' } }),
        entry('by-note', { lastNoteAt: daysAgo(29, 23) }),
        entry('old', { lastActivityAt: daysAgo(31), lastCommit: { at: daysAgo(40), subject: 'Old' }, lastNoteAt: daysAgo(35) }),
        entry('never', {}),
        entry('archived-but-fresh', { lastActivityAt: daysAgo(1) }, { archived: true }),
      ],
    };
    const home = homeProjects(overview, NOW);
    expect(home.days).toBe(ACTIVE_DAYS);
    expect(home.projects.map((p) => [p.id, p.via])).toEqual([['by-session', 'session'], ['by-commit', 'commit'], ['by-note', 'note']]);
    expect(home.projects[0]).toMatchObject({ working: 1, idle: 3, touchedAt: daysAgo(2) });
    expect(home.projects[1]!.lastCommit).toEqual({ at: daysAgo(10), subject: 'Tidy the router' });
    // the archived project is neither listed nor counted; the two untouched ones are the quiet count
    expect(home.quiet).toBe(2);
  });

  it('cuts off at exactly 30 days: a touch 30 days ago is out, one a second inside is in', () => {
    const edge = { projects: [entry('out', { lastActivityAt: daysAgo(30) }), entry('in', { lastActivityAt: new Date(NOW - 30 * 86_400_000 + 1000).toISOString() })] };
    expect(homeProjects(edge, NOW).projects.map((p) => p.id)).toEqual(['in']);
  });

  it('names the newest of the three readings', () => {
    expect(touched({ lastActivityAt: daysAgo(5), lastCommit: { at: daysAgo(1), subject: 's' }, lastNoteAt: daysAgo(3) })).toEqual({ at: daysAgo(1), via: 'commit' });
    expect(touched({ lastNoteAt: daysAgo(3) })).toEqual({ at: daysAgo(3), via: 'note' });
    expect(touched({})).toBeUndefined();
  });

  it('answers GET /api/home/projects from the live overview, with the Git evidence state of each project', async () => {
    const { app, ctx, root } = testApp();
    const folder = path.join(root, 'scratch');
    fs.mkdirSync(folder);
    const made = await call(app, 'POST', '/api/projects', { name: 'Scratch', rootPath: folder });
    expect(made.status).toBe(201);
    // a project with nothing behind it was never touched: it is quiet, and the quiet count says so
    const r = await call(app, 'GET', '/api/home/projects');
    expect(r.status).toBe(200);
    expect(r.json.days).toBe(30);
    expect(r.json.projects).toEqual([]);
    expect(r.json.quiet).toBe(ctx.store.state.projects.filter((p) => !p.archived).length);
    expect(typeof r.json.checkedAt).toBe('string');
  });
});

// ---------------------------------------------------------------- the feed reader

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
<title>Example &amp; Co</title><link>https://example.test/</link>
<item><title><![CDATA[First <b>post</b> &amp; more]]></title><link>https://example.test/first</link><guid isPermaLink="false">abc-1</guid><pubDate>Sat, 07 Nov 2026 09:30:00 GMT</pubDate></item>
<item><title>Second &#8217;quoted&#x2019;</title><guid>https://example.test/second</guid><pubDate>Fri, 06 Nov 2026 12:00:00 +0000</pubDate></item>
<item><title>Old one</title><link>https://example.test/old</link><pubDate>Mon, 05 Oct 2026 12:00:00 GMT</pubDate></item>
<item><title></title><link>https://example.test/untitled</link></item>
<item><title>Bad link</title><link>javascript:alert(1)</link><pubDate>Sat, 07 Nov 2026 08:00:00 GMT</pubDate></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom source</title><link href="https://atom.test/" rel="alternate"/>
<entry><title type="html">Entry &lt;one&gt;</title><link rel="self" href="https://atom.test/self"/><link rel="alternate" href="https://atom.test/one"/><id>tag:atom.test,2026:1</id><published>2026-11-07T10:15:00Z</published><updated>2026-11-07T11:00:00Z</updated></entry>
<entry><title>Entry two</title><link href="https://atom.test/two"/><id>tag:atom.test,2026:2</id><updated>2026-11-01T00:00:00Z</updated></entry>
</feed>`;

describe('the feed reader', () => {
  it('reads RSS 2.0: CDATA and entities unwrapped, markup dropped, a permalink guid as the link, untitled items left out', () => {
    const f = parseFeed(RSS);
    expect(f.title).toBe('Example & Co');
    expect(f.items.map((i) => i.title)).toEqual(['First post & more', 'Second ’quoted’', 'Old one', 'Bad link']);
    expect(f.items[0]).toMatchObject({ link: 'https://example.test/first', guid: 'abc-1', publishedAt: '2026-11-07T09:30:00.000Z' });
    expect(f.items[1]!.link).toBe('https://example.test/second');
    expect(f.items[3]!.link, 'a link that is not http(s) is dropped').toBeUndefined();
  });

  it('reads Atom: the alternate link, published before updated', () => {
    const f = parseFeed(ATOM);
    expect(f.title).toBe('Atom source');
    expect(f.items).toEqual([
      { title: 'Entry <one>', link: 'https://atom.test/one', publishedAt: '2026-11-07T10:15:00.000Z', guid: 'tag:atom.test,2026:1' },
      { title: 'Entry two', link: 'https://atom.test/two', publishedAt: '2026-11-01T00:00:00.000Z', guid: 'tag:atom.test,2026:2' },
    ]);
  });

  it('refuses what is not a feed, and decodes entities without inventing any', () => {
    expect(() => parseFeed('<!DOCTYPE html><html><body>Not found</body></html>')).toThrow(/not an RSS or Atom feed/);
    expect(decodeEntities('a &amp; b &lt;c&gt; &#65;&#x42; &unknown; &#0;')).toBe('a & b <c> AB &unknown; &#0;');
  });
});

describe('the news config', () => {
  it('OR-24 starts without unavailable Reddit feeds and keeps an explicit saved source', () => {
    expect(resolveNewsConfig(undefined).config.feeds.map(f => f.name)).toEqual(['OpenAI', 'Anthropic', 'In the World of AI']);
    const saved = { name: 'Custom', url: 'https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day', max: 8 };
    expect(resolveNewsConfig({ enabled: true, feeds: [saved] }).config.feeds).toEqual([expect.objectContaining(saved)]);
  });

  it('is off by default with the default feeds, which Home can show while it is off', () => {
    const { config, problems } = resolveNewsConfig(undefined);
    expect(config).toEqual({ enabled: false, feeds: DEFAULT_NEWS_FEEDS, refreshMinutes: 60 });
    expect(problems).toEqual([]);
    for (const f of DEFAULT_NEWS_FEEDS) expect(feedUrlProblem(f.url), f.url).toBeUndefined();
  });

  it('keeps only https feeds (and loopback http for stand-ins), names a feed by its host when unnamed, and clamps the schedule', () => {
    const { config, problems } = resolveNewsConfig({ enabled: true, refreshMinutes: 2, feeds: [{ name: 'Mine', url: 'https://mine.test/feed' }, { url: 'https://unnamed.test/rss' }, { url: 'http://plain.test/feed' }, { url: 'http://127.0.0.1:4999/feed.xml' }, { url: 'not a url' }, { url: 'https://user:pw@secret.test/feed' }, { name: 'Again', url: 'https://mine.test/feed' }, { name: 'A page', url: 'https://page.test/news', kind: 'page', match: '/news/', max: 500 }, { name: 'Pageless', url: 'https://page.test/other', kind: 'page' }, { name: 'Capped', url: 'https://cap.test/rss', max: 5 }] });
    expect(config.enabled).toBe(true);
    expect(config.refreshMinutes).toBe(15);
    expect(config.feeds).toEqual([{ name: 'Mine', url: 'https://mine.test/feed' }, { name: 'unnamed.test', url: 'https://unnamed.test/rss' }, { name: '127.0.0.1', url: 'http://127.0.0.1:4999/feed.xml' }, { name: 'A page', url: 'https://page.test/news', kind: 'page', match: '/news/', max: 40 }, { name: 'Capped', url: 'https://cap.test/rss', max: 5 }]);
    expect(problems).toEqual(['news.feeds[2] dropped: only https feeds are read', 'news.feeds[4] dropped: not a url', 'news.feeds[5] dropped: credentials in a url are never read', 'news.feeds[8] dropped: a page source needs "match" (the path its headlines link to, such as "/news/")']);
    expect(resolveNewsConfig({ refreshMinutes: 99999 }).config.refreshMinutes).toBe(1440);
    expect(resolveNewsConfig({ feeds: 'nope' }).problems).toEqual(['news.feeds is not a list; the default feeds are used.']);
  });
});

/** A stand-in fetch: answers by url (a status alone, or one with its Retry-After, other headers and a body), records every call, and can hang until its signal aborts. */
type Answer = string | number | 'hang' | { status: number; retryAfter?: string; headers?: Record<string, string>; body?: string };
function fakeFetch(answers: Record<string, Answer>) {
  const calls: string[] = [];
  const fetcher = async (url: string, init: { signal: AbortSignal }) => {
    calls.push(url);
    const a = answers[url];
    if (a === 'hang') {
      await new Promise<void>((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))));
    }
    if (typeof a === 'object') {
      const head: Record<string, string> = { ...(a.retryAfter ? { 'retry-after': a.retryAfter } : {}), ...a.headers };
      return { ok: a.status >= 200 && a.status < 300, status: a.status, headers: { get: (name: string) => head[name.toLowerCase()] ?? null }, body: null, text: async () => a.body ?? '' };
    }
    if (typeof a === 'number') return { ok: false, status: a, body: null, text: async () => '' };
    const text = typeof a === 'string' ? a : '';
    return { ok: true, status: 200, body: null, text: async () => text };
  };
  return { calls, fetcher };
}

const cfg = (feeds: NewsConfig['feeds'], enabled = true): NewsConfig => ({ enabled, feeds, refreshMinutes: 60 });

describe('the news service', () => {
  it('reads nothing while off, and says so when a refresh is asked for', async () => {
    const { calls, fetcher } = fakeFetch({});
    const svc = new NewsService(tmpDir('aos-home-'), cfg([{ name: 'A', url: 'https://a.test/rss' }], false), { fetcher, now: () => NOW, background: true });
    expect(svc.status()).toMatchObject({ enabled: false, items: [], refreshing: false, feeds: [{ name: 'A', url: 'https://a.test/rss', kind: 'feed', count: 0 }] });
    await expect(svc.refresh(true)).rejects.toThrow(/AI news is off/);
    expect(calls).toEqual([]);
    svc.stop();
  });

  it('reads every feed once with a timeout each, keeps the last eight days newest first, says the source and time of each item, and writes the cache', async () => {
    const dir = tmpDir('aos-home-');
    const { calls, fetcher } = fakeFetch({ 'https://a.test/rss': RSS, 'https://b.test/atom': ATOM, 'https://c.test/404': 404 });
    const svc = new NewsService(dir, cfg([{ name: 'Example', url: 'https://a.test/rss' }, { name: 'Atom', url: 'https://b.test/atom' }, { name: 'Gone', url: 'https://c.test/404' }]), { fetcher, now: () => NOW });
    const s = await svc.refresh(true);
    expect(calls.sort()).toEqual(['https://a.test/rss', 'https://b.test/atom', 'https://c.test/404']);
    expect(s.fetchedAt).toBe(new Date(NOW).toISOString());
    // "Old one" (33 days) is out; the rest newest first, each with its source
    expect(s.items.map((i) => [i.title, i.source])).toEqual([['Entry <one>', 'Atom'], ['First post & more', 'Example'], ['Bad link', 'Example'], ['Second ’quoted’', 'Example'], ['Entry two', 'Atom']]);
    expect(s.items[0]).toMatchObject({ publishedAt: '2026-11-07T10:15:00.000Z', link: 'https://atom.test/one' });
    expect(s.items.every((i) => /^n_[0-9a-f]{16}$/.test(i.id))).toBe(true);
    expect(s.feeds).toEqual([
      { name: 'Example', url: 'https://a.test/rss', kind: 'feed', fetchedAt: s.fetchedAt, count: 3 },
      { name: 'Atom', url: 'https://b.test/atom', kind: 'feed', fetchedAt: s.fetchedAt, count: 2 },
      { name: 'Gone', url: 'https://c.test/404', kind: 'feed', fetchedAt: undefined, triedAt: s.fetchedAt, count: 0, error: 'answered 404' },
    ]);
    const cached = JSON.parse(fs.readFileSync(path.join(dir, 'home', 'news.json'), 'utf8'));
    expect(cached.items).toHaveLength(5);
    // a second service over the same folder starts from the cache, before any read
    const again = new NewsService(dir, cfg([{ name: 'Example', url: 'https://a.test/rss' }, { name: 'Atom', url: 'https://b.test/atom' }, { name: 'Gone', url: 'https://c.test/404' }]), { fetcher: fakeFetch({}).fetcher, now: () => NOW });
    expect(again.status().items).toHaveLength(5);
    expect(again.status().configChanged).toBeUndefined();
    // a changed feed list is said, so Home can say the cache is from an earlier list
    const changed = new NewsService(dir, cfg([{ name: 'Only', url: 'https://only.test/rss' }]), { fetcher: fakeFetch({}).fetcher, now: () => NOW });
    expect(changed.status().configChanged).toBe(true);
  });

  it('a feed that never answers is cut off at the timeout, keeps its last items and records why; reads are at least a minute apart', async () => {
    const dir = tmpDir('aos-home-');
    let now = NOW;
    const first = fakeFetch({ 'https://a.test/rss': RSS });
    const svc = new NewsService(dir, cfg([{ name: 'Example', url: 'https://a.test/rss' }]), { fetcher: first.fetcher, now: () => now });
    await svc.refresh(true);
    expect(svc.status().items).toHaveLength(3);
    // the same service, its fetch now hanging: AbortSignal.timeout fires at NEWS_LIMITS.timeoutMs (12 s is too long for a
    // test, so the hanging fetch itself honours the signal and the test aborts it through a shorter stand-in)
    const hanging = fakeFetch({ 'https://a.test/rss': 'hang' });
    (svc as unknown as { fetcher: typeof hanging.fetcher }).fetcher = async (url, init) => {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 30);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return hanging.fetcher(url, { signal: ctl.signal });
    };
    // past the schedule (60 min), so the schedule's own read takes this source again
    now += 61 * 60_000;
    const s = await svc.refresh();
    expect(s.feeds[0]).toMatchObject({ count: 3, error: 'no answer within 12 s' });
    expect(s.items.map((i) => i.title)).toEqual(['First post & more', 'Bad link', 'Second ’quoted’']);
    // asked again at once (not forced): the cache, no read
    const before = hanging.calls.length;
    await svc.refresh();
    expect(hanging.calls.length).toBe(before);
  });

  it('reads a page with no feed: headlines are the matching links, navigation links left out, a first-seen date kept across reads, and a per-source cap', async () => {
    const PAGE = `<!DOCTYPE html><html><head><title>Co</title><script>var x = '<a href="/news/not-this">script</a>';</script></head><body>
<nav><a href="/news/">News</a><a href="/news/announcements">Announcements</a></nav>
<a href="/news/first-story?utm=1"><article><h3>The first story has a long enough headline</h3><p>excerpt</p></article></a>
<a href="https://co.test/news/first-story#top"><h3>The first story has a long enough headline</h3></a>
<a href="/news/dated-story"><h2>A dated story about model evaluations</h2><time datetime="2026-11-06T09:00:00Z">Nov 6, 2026</time></a>
<a href="https://elsewhere.test/news/other-site">A long headline on another site entirely</a>
<a href="/news/third-story">A third headline, plain text in the link itself</a>
<a href="/news/fourth-story">A fourth headline that the cap leaves out</a>
</body></html>`;
    expect(parsePageHeadlines(PAGE, 'https://co.test/news', '/news/')).toEqual([
      { title: 'The first story has a long enough headline', link: 'https://co.test/news/first-story', publishedAt: undefined },
      { title: 'A dated story about model evaluations', link: 'https://co.test/news/dated-story', publishedAt: '2026-11-06T09:00:00.000Z' },
      { title: 'A third headline, plain text in the link itself', link: 'https://co.test/news/third-story', publishedAt: undefined },
      { title: 'A fourth headline that the cap leaves out', link: 'https://co.test/news/fourth-story', publishedAt: undefined },
    ]);
    const dir = tmpDir('aos-home-');
    const { fetcher } = fakeFetch({ 'https://co.test/news': PAGE });
    const first = new NewsService(dir, cfg([{ name: 'Co', url: 'https://co.test/news', kind: 'page', match: '/news/', max: 3 }]), { fetcher, now: () => NOW });
    const s1 = await first.refresh(true);
    expect(s1.feeds[0]).toMatchObject({ kind: 'page', count: 3 });
    expect(s1.items.map((i) => [i.title.slice(0, 11), i.publishedAt])).toEqual([['The first s', new Date(NOW).toISOString()], ['A third hea', new Date(NOW).toISOString()], ['A dated sto', '2026-11-06T09:00:00.000Z']]);
    // an hour later the undated headlines still carry the time they were first seen
    const later = new NewsService(dir, cfg([{ name: 'Co', url: 'https://co.test/news', kind: 'page', match: '/news/', max: 3 }]), { fetcher, now: () => NOW + 3_600_000 });
    const s2 = await later.refresh(true);
    expect(s2.items.find((i) => i.title.startsWith('The first'))!.publishedAt).toBe(new Date(NOW).toISOString());
  });

  it('reads two sources on one host in turn 20 s apart when the host states no budget, other hosts alongside', async () => {
    const pauses: number[] = [];
    const order: string[] = [];
    const fetcher = async (url: string) => { order.push(url); return { ok: true, status: 200, body: null, text: async () => ATOM }; };
    const svc = new NewsService(tmpDir('aos-home-'), cfg([{ name: 'r/a', url: 'https://www.reddit.com/r/a/top/.rss' }, { name: 'r/b', url: 'https://www.reddit.com/r/b/top/.rss' }, { name: 'Other', url: 'https://other.test/atom' }, { name: 'r/c', url: 'https://www.reddit.com/r/c/top/.rss' }]), { fetcher, now: () => NOW, pause: async (ms) => { pauses.push(ms); } });
    const s = await svc.refresh(true);
    expect(pauses).toEqual([20_000, 20_000]);
    expect(order.filter((u) => u.includes('reddit'))).toEqual(['https://www.reddit.com/r/a/top/.rss', 'https://www.reddit.com/r/b/top/.rss', 'https://www.reddit.com/r/c/top/.rss']);
    expect(s.feeds.map((f) => f.name), 'the cache keeps the configured order').toEqual(['r/a', 'r/b', 'Other', 'r/c']);
  });

  const RA = 'https://www.reddit.com/r/a/top/.rss', RB = 'https://www.reddit.com/r/b/top/.rss', RC = 'https://www.reddit.com/r/c/top/.rss', OTHER = 'https://other.test/rss';
  const MIN = 60_000, HOUR = 60 * MIN;

  it('reads a Retry-After as seconds or a date, within one minute and a day; without one, the wait doubles from 15 min up to 4 h', () => {
    expect(retryAfterMs('120', NOW)).toBe(120_000);
    expect(retryAfterMs(new Date(NOW + HOUR).toUTCString(), NOW)).toBe(HOUR);
    expect(retryAfterMs(undefined, NOW)).toBeUndefined();
    expect(retryAfterMs('soon', NOW)).toBeUndefined();
    expect(nextSlowDown(undefined, 0, NOW)).toEqual({ until: new Date(NOW + MIN).toISOString(), refusals: 1 });
    expect(nextSlowDown({ until: '', refusals: 2 }, 30 * 24 * HOUR, NOW)).toEqual({ until: new Date(NOW + 24 * HOUR).toISOString(), refusals: 3 });
    expect(nextSlowDown(undefined, undefined, NOW).until).toBe(new Date(NOW + 15 * MIN).toISOString());
  });

  it('a 429 stops that host\'s round and leaves it alone until its Retry-After, keeping its items; other hosts still read, and the page\'s button does not ask it either', async () => {
    let now = NOW;
    const answers: Record<string, Answer> = { [RA]: ATOM, [RB]: ATOM, [RC]: ATOM, [OTHER]: RSS };
    const { calls, fetcher } = fakeFetch(answers);
    const svc = new NewsService(tmpDir('aos-home-'), cfg([{ name: 'r/a', url: RA }, { name: 'r/b', url: RB }, { name: 'Other', url: OTHER }, { name: 'r/c', url: RC }]), { fetcher, now: () => now, pause: async () => undefined });
    await svc.refresh(true);
    // two hours on, the schedule's read: r/a answers 429 with Retry-After: 600, so r/b and r/c are not asked; Other is
    now = NOW + 2 * HOUR;
    calls.length = 0;
    answers[RA] = { status: 429, retryAfter: '600' };
    const s = await svc.refresh();
    expect(calls.sort()).toEqual([OTHER, RA]);
    const until = new Date(now + 600_000).toISOString();
    expect(s.slowDowns).toEqual({ 'reddit.com': { until, refusals: 1 } });
    expect(s.feeds.map((f) => [f.name, f.slowedBy, f.retryAt, f.error, f.count])).toEqual([['r/a', 'reddit.com', until, undefined, 2], ['r/b', 'reddit.com', until, undefined, 2], ['Other', undefined, undefined, undefined, 3], ['r/c', 'reddit.com', until, undefined, 2]]);
    expect(s.feeds[0]).toMatchObject({ fetchedAt: new Date(NOW).toISOString(), triedAt: new Date(now).toISOString() });
    expect(s.feeds[1]!.triedAt, 'r/b was not asked').toBeUndefined();
    expect(s.items.filter((i) => i.source.startsWith('r/')), 'the last good items stay on Home').toHaveLength(6);
    expect(svc.nextReadAt()).toBe(Date.parse(until));
    // inside the wait, a forced read asks the other host only
    now += 5 * MIN;
    calls.length = 0;
    await svc.refresh(true);
    expect(calls).toEqual([OTHER]);
    // once the wait is over the schedule asks the host again (Other is not due); a 429 with a date this time, and a refusal in a row
    now = Date.parse(until) + 1000;
    calls.length = 0;
    answers[RA] = { status: 429, retryAfter: new Date(now + 3 * HOUR).toUTCString() };
    const s2 = await svc.refresh();
    expect(calls).toEqual([RA]);
    expect(s2.slowDowns).toEqual({ 'reddit.com': { until: new Date(now + 3 * HOUR).toISOString(), refusals: 2 } });
  });

  it('without a Retry-After the wait starts at 15 min and doubles with each refusal in a row, up to 4 h; a good read ends it', async () => {
    let now = NOW;
    const answers: Record<string, Answer> = { [RA]: { status: 429 }, [RB]: ATOM };
    const { calls, fetcher } = fakeFetch(answers);
    const svc = new NewsService(tmpDir('aos-home-'), cfg([{ name: 'r/a', url: RA }, { name: 'r/b', url: RB }]), { fetcher, now: () => now, pause: async () => undefined });
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await svc.refresh(true);
      const until = Date.parse(s.slowDowns!['reddit.com']!.until);
      waits.push((until - now) / MIN);
      now = until;
    }
    expect(waits).toEqual([15, 30, 60, 120, 240, 240]);
    expect(calls, 'r/b is never asked while its host refuses').toEqual(Array(6).fill(RA));
    answers[RA] = ATOM;
    const s = await svc.refresh(true);
    expect(s.slowDowns).toBeUndefined();
    expect(s.feeds.map((f) => [f.name, f.slowedBy, f.retryAt, f.count])).toEqual([['r/a', undefined, undefined, 2], ['r/b', undefined, undefined, 2]]);
  });

  // Reddit's unauthenticated feeds, measured 2026-11-14: one request a window of about a minute, stated on every answer
  const FIVE = [1, 2, 3, 4, 5].map((k) => ({ name: `r/s${k}`, url: `https://www.reddit.com/r/s${k}/top/.rss` }));
  const SPENT = (reset: string): Answer => ({ status: 200, body: ATOM, headers: { 'x-ratelimit-used': '1', 'x-ratelimit-remaining': '0.0', 'x-ratelimit-reset': reset } });
  const newsRows = async (s: NewsStatus, at: number) => healthChecks({ now: () => at, news: () => s } as unknown as HealthSources).find((c) => c.id === 'news')!.run();

  it('reads a host\'s stated budget from any answer: x-ratelimit-remaining and -reset (seconds), else the IETF spellings', () => {
    const h = (o: Record<string, string>) => ({ get: (name: string) => o[name.toLowerCase()] ?? null });
    expect(rateLimitBudget(h({ 'x-ratelimit-used': '1', 'x-ratelimit-remaining': '0.0', 'x-ratelimit-reset': '45' }))).toEqual({ remaining: 0, resetMs: 45_000 });
    expect(rateLimitBudget(h({ 'ratelimit-remaining': '7', 'ratelimit-reset': '12' }))).toEqual({ remaining: 7, resetMs: 12_000 });
    expect(rateLimitBudget(h({ 'x-ratelimit-remaining': '3', 'ratelimit-remaining': '9', 'ratelimit-reset': '20' })), 'the x- spelling first, field by field').toEqual({ remaining: 3, resetMs: 20_000 });
    expect(rateLimitBudget(h({ 'x-ratelimit-reset': '34' }))).toEqual({ resetMs: 34_000 });
    expect(rateLimitBudget(h({ 'x-ratelimit-remaining': 'none', 'x-ratelimit-reset': '-5' }))).toBeUndefined();
    expect(rateLimitBudget(h({}))).toBeUndefined();
    expect(rateLimitBudget(undefined)).toBeUndefined();
  });

  it('five feeds on one host that each say none remains, reset in 34 s: all five read in one round, each after the reset and 2 s, nothing refused, nothing for Health to warn of', async () => {
    let now = NOW;
    const pauses: number[] = [];
    const { calls, fetcher } = fakeFetch(Object.fromEntries(FIVE.map((f) => [f.url, SPENT('34')])));
    const svc = new NewsService(tmpDir('aos-home-'), cfg(FIVE), { fetcher, now: () => now, pause: async (ms) => { pauses.push(ms); now += ms; } });
    const s = await svc.refresh(true);
    expect(calls).toEqual(FIVE.map((f) => f.url));
    expect(pauses).toEqual([36_000, 36_000, 36_000, 36_000]);
    expect(s.slowDowns).toBeUndefined();
    expect(s.feeds.map((f) => [f.name, f.count, f.slowedBy, f.retryAt, f.error])).toEqual(FIVE.map((f) => [f.name, 2, undefined, undefined, undefined]));
    expect(s.budgetWaits, 'the last answer\'s window is kept').toEqual({ 'reddit.com': new Date(now + 36_000).toISOString() });
    for (const r of await newsRows(s, now)) expect(`${r.part}: ${r.state}`).toMatch(/: ok$/);
    // the page's button 10 s later waits for that window (26 s more) before its first request, then keeps the pace
    now += 10_000;
    await svc.refresh(true);
    expect(pauses.slice(4)).toEqual([26_000, 36_000, 36_000, 36_000, 36_000]);
  });

  it('a 429 with x-ratelimit-reset and no Retry-After holds the host for that reset and 2 s, at least a minute, never doubled: about a minute, not 15', async () => {
    let now = NOW;
    const answers: Record<string, Answer> = { [RA]: { status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '40' } }, [RB]: ATOM };
    const { calls, fetcher } = fakeFetch(answers);
    const svc = new NewsService(tmpDir('aos-home-'), cfg([{ name: 'r/a', url: RA }, { name: 'r/b', url: RB }]), { fetcher, now: () => now, pause: async () => undefined });
    const s = await svc.refresh(true);
    expect(calls).toEqual([RA]);
    expect(s.slowDowns).toEqual({ 'reddit.com': { until: new Date(NOW + MIN).toISOString(), refusals: 1 } });
    expect(s.feeds.map((f) => [f.slowedBy, f.retryAt])).toEqual([['reddit.com', new Date(NOW + MIN).toISOString()], ['reddit.com', new Date(NOW + MIN).toISOString()]]);
    expect(svc.nextReadAt()).toBe(NOW + MIN);
    // a second refusal in a row with a reset of 90 s: 92 s, the stated wait as it is
    now = NOW + MIN;
    answers[RA] = { status: 429, headers: { 'x-ratelimit-reset': '90' } };
    expect((await svc.refresh(true)).slowDowns).toEqual({ 'reddit.com': { until: new Date(now + 92_000).toISOString(), refusals: 2 } });
  });

  it('within a host the stalest source goes first, so a host that takes one request a round still reaches every source (r/OpenAI went 33 h unread, 2026-11-14)', async () => {
    let now = NOW, granted = false;
    const calls: string[] = [];
    // the host answers the first request of each round and refuses the next, stating nothing
    const fetcher = async (url: string) => {
      calls.push(url);
      if (granted) return { ok: false, status: 429, body: null, text: async () => '' };
      granted = true;
      return { ok: true, status: 200, body: null, text: async () => ATOM };
    };
    const svc = new NewsService(tmpDir('aos-home-'), cfg(FIVE), { fetcher, now: () => now, pause: async () => undefined });
    const goodReads = new Map<string, number>();
    for (let round = 1; round <= 8; round++) {
      granted = false;
      calls.length = 0;
      const s = await svc.refresh(round === 1);
      expect(calls, `round ${round}: one read and one refusal`).toHaveLength(2);
      for (const f of s.feeds) if (f.fetchedAt === new Date(now).toISOString()) goodReads.set(f.name, (goodReads.get(f.name) ?? 0) + 1);
      now = svc.nextReadAt();
    }
    expect([...goodReads.keys()].sort(), 'every source had a good read').toEqual(FIVE.map((f) => f.name));
  });

  it('a stated reset past two minutes is not sat out inside the round: the host\'s other sources wait until its budget is back, with no refusal and nothing for Health to warn of', async () => {
    let now = NOW;
    const answers: Record<string, Answer> = Object.fromEntries(FIVE.map((f) => [f.url, ATOM]));
    const { calls, fetcher } = fakeFetch(answers);
    const svc = new NewsService(tmpDir('aos-home-'), cfg(FIVE), { fetcher, now: () => now, pause: async (ms) => { now += ms; } });
    await svc.refresh(true);
    // two hours on, the schedule's read: the first answer says none remains for five minutes
    now = NOW + 2 * HOUR;
    calls.length = 0;
    for (const f of FIVE) answers[f.url] = SPENT('300');
    const s = await svc.refresh();
    const back = new Date(now + 302_000).toISOString();
    expect(calls).toEqual([FIVE[0]!.url]);
    expect(s.slowDowns).toBeUndefined();
    expect(s.budgetWaits).toEqual({ 'reddit.com': back });
    expect(s.feeds.slice(1).map((f) => [f.name, f.slowedBy, f.retryAt, f.count])).toEqual(FIVE.slice(1).map((f) => [f.name, undefined, back, 2]));
    expect(svc.nextReadAt()).toBe(Date.parse(back));
    const rows = await newsRows(s, now);
    expect(rows.map((r) => r.state)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(rows[1]!.sentence).toMatch(/^r\/s2: left for a later read to keep within reddit\.com’s request limit; next read at \d\d:\d\d( tomorrow)?; showing what it read 2 h ago\.$/);
    // the page's button inside that wait asks the host nothing and changes no source's state
    now += MIN;
    calls.length = 0;
    expect((await svc.refresh(true)).feeds).toEqual(s.feeds);
    expect(calls).toEqual([]);
    // once the budget is back the schedule reads the four left, at the host's pace, and not r/s1, read at the last round
    now = Date.parse(back);
    for (const f of FIVE) answers[f.url] = SPENT('34');
    const s2 = await svc.refresh();
    expect(calls).toEqual(FIVE.slice(1).map((f) => f.url));
    expect(s2.feeds.map((f) => [f.retryAt, f.slowedBy])).toEqual(FIVE.map(() => [undefined, undefined]));
  });

  it('a host\'s turn starts no read after 10 min, so a round ends inside the shortest schedule; what it left goes first in the next round', async () => {
    let now = NOW;
    const many = Array.from({ length: NEWS_LIMITS.feeds }, (_, k) => ({ name: `r/m${k}`, url: `https://www.reddit.com/r/m${k}/top/.rss` }));
    const { calls, fetcher } = fakeFetch(Object.fromEntries(many.map((f) => [f.url, SPENT('58')])));
    const svc = new NewsService(tmpDir('aos-home-'), cfg(many), { fetcher, now: () => now, pause: async (ms) => { now += ms; } });
    const perRound: number[] = [];
    for (let round = 1; round <= 3; round++) {
      calls.length = 0;
      const start = now;
      const s = await svc.refresh(round === 1);
      perRound.push(calls.length);
      expect(now - start, `round ${round}`).toBeLessThanOrEqual(NEWS_LIMITS.hostTurnMaxMs);
      expect(s.slowDowns).toBeUndefined();
      if (round === 3) expect(s.feeds.every((f) => f.fetchedAt && !f.retryAt), 'every source read').toBe(true);
      now = svc.nextReadAt();
    }
    expect(perRound).toEqual([11, 11, 2]);
    // the worst round: a host's last read starts at 10 min and runs to its timeout
    expect(NEWS_LIMITS.hostTurnMaxMs + NEWS_LIMITS.timeoutMs).toBeLessThan(15 * MIN);
  });

  it('a start reads only what is due: a restart inside the hour reads nothing, and a host that asked to wait is still left alone after it', async () => {
    const dir = tmpDir('aos-home-');
    const feeds = [{ name: 'Other', url: OTHER }, { name: 'r/a', url: RA }, { name: 'r/b', url: RB }];
    await new NewsService(dir, cfg(feeds), { fetcher: fakeFetch({ [OTHER]: RSS, [RA]: { status: 429 }, [RB]: ATOM }).fetcher, now: () => NOW, pause: async () => undefined }).refresh(true);
    // ten minutes later, a restart: the saved items at once, and the schedule's own read finds nothing due
    const quiet = fakeFetch({ [OTHER]: RSS, [RA]: ATOM, [RB]: ATOM });
    const restarted = new NewsService(dir, cfg(feeds), { fetcher: quiet.fetcher, now: () => NOW + 10 * MIN, pause: async () => undefined });
    expect(restarted.status().items.map((i) => i.source)).toContain('Other');
    await restarted.refresh();
    expect(quiet.calls).toEqual([]);
    // the real service's timer, on a stand-in clock: nothing at the start, reddit when its 15 min are over, Other on the hour
    vi.useFakeTimers({ now: NOW + 10 * MIN });
    try {
      const timed = fakeFetch({ [OTHER]: RSS, [RA]: ATOM, [RB]: ATOM });
      const svc = new NewsService(dir, cfg(feeds), { fetcher: timed.fetcher, now: () => Date.now(), background: true, pause: async () => undefined });
      expect(svc.nextReadAt()).toBe(NOW + 15 * MIN);
      await vi.advanceTimersByTimeAsync(4 * MIN);
      expect(timed.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(2 * MIN);
      expect(timed.calls).toEqual([RA, RB]);
      await vi.advanceTimersByTimeAsync(45 * MIN);
      expect(timed.calls).toEqual([RA, RB, OTHER]);
      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cache from before slow-downs: "answered 429" is read as the slow-down it was, next asked a schedule after that read', () => {
    const dir = tmpDir('aos-home-');
    const at = new Date(NOW - 10 * MIN).toISOString(), good = new Date(NOW - 27 * HOUR).toISOString();
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home', 'news.json'), JSON.stringify({ schemaVersion: 1, fetchedAt: at, items: [], feeds: [{ name: 'r/a', url: RA, kind: 'feed', fetchedAt: good, count: 0, error: 'answered 429' }, { name: 'Gone', url: 'https://c.test/404', kind: 'feed', count: 0, error: 'answered 404' }] }));
    const svc = new NewsService(dir, cfg([{ name: 'r/a', url: RA }, { name: 'Gone', url: 'https://c.test/404' }]), { fetcher: fakeFetch({}).fetcher, now: () => NOW });
    const retryAt = new Date(NOW + 50 * MIN).toISOString();
    expect(svc.status().feeds).toEqual([
      { name: 'r/a', url: RA, kind: 'feed', fetchedAt: good, triedAt: at, count: 0, slowedBy: 'reddit.com', retryAt },
      { name: 'Gone', url: 'https://c.test/404', kind: 'feed', triedAt: at, count: 0, error: 'answered 404' },
    ]);
    expect(svc.nextReadAt()).toBe(NOW + 50 * MIN);
  });

  it('answers GET /api/home/news to the page and takes a refresh only from the page, refused while off', async () => {
    const { app } = testApp();
    // a read like every other: the page key since 2026-11-10 (security review H2)
    expect((await call(app, 'GET', '/api/home/news', undefined, NO_PAGE_KEY)).status).toBe(403);
    const r = await call(app, 'GET', '/api/home/news');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enabled: false, items: [], refreshing: false, refreshMinutes: 60 });
    expect(r.json.feeds.map((f: { url: string }) => f.url)).toEqual(DEFAULT_NEWS_FEEDS.map((f) => f.url));
    expect((await call(app, 'POST', '/api/home/news/refresh', {}, NO_PAGE_KEY)).status).toBe(403);
    const off = await call(app, 'POST', '/api/home/news/refresh', {});
    expect(off.status).toBe(400);
    expect(off.json.error).toMatch(/AI news is off/);
  });
});

describe('the news reader\'s redirects (S6, 2026-11-20)', () => {
  /** A stand-in fetch: a redirect (a status and its Location) or a feed by url; records each address asked and how. */
  type Hop = { status: number; location?: string; body?: string };
  function hops(answers: Record<string, Hop>) {
    const asked: Array<{ url: string; redirect: string }> = [];
    const fetcher = async (url: string, init: { redirect: string }) => {
      asked.push({ url, redirect: init.redirect });
      const a = answers[url] ?? { status: 404 };
      return { ok: a.status >= 200 && a.status < 300, status: a.status, headers: { get: (name: string) => (name.toLowerCase() === 'location' ? a.location ?? null : null) }, body: null, text: async () => a.body ?? '' };
    };
    return { asked, fetcher };
  }
  const read = async (feeds: NewsConfig['feeds'], answers: Record<string, Hop>, more: { allowLoopbackHttp?: boolean } = {}) => {
    const h = hops(answers);
    const status = await new NewsService(tmpDir('aos-home-'), cfg(feeds), { fetcher: h.fetcher, now: () => NOW, pause: async () => undefined, ...more }).refresh(true);
    return { ...h, byName: Object.fromEntries(status.feeds.map((f) => [f.name, f])) };
  };

  it('follows a redirect to another https address once it is checked, and never one to this PC over plain http', async () => {
    const r = await read([{ name: 'A', url: 'https://a.test/rss' }, { name: 'C', url: 'https://c.test/rss' }, { name: 'D', url: 'https://d.test/rss' }, { name: 'E', url: 'https://e.test/rss' }], {
      'https://a.test/rss': { status: 301, location: 'https://b.test/feed' },
      'https://b.test/feed': { status: 200, body: RSS },
      'https://c.test/rss': { status: 302, location: 'http://127.0.0.1:4871/api/agents' },
      'https://d.test/rss': { status: 307, location: '/moved' },
      'https://d.test/moved': { status: 200, body: ATOM },
      'https://e.test/rss': { status: 308, location: 'http://[::1]:4871/api/agents' },
    });
    // every request is made with redirect: 'manual', and no loopback address was asked
    expect(r.asked.every((a) => a.redirect === 'manual')).toBe(true);
    expect(r.asked.map((a) => a.url).sort()).toEqual(['https://a.test/rss', 'https://b.test/feed', 'https://c.test/rss', 'https://d.test/moved', 'https://d.test/rss', 'https://e.test/rss']);
    expect(r.byName.A!.error).toBeUndefined();
    expect(r.byName.A!.count).toBeGreaterThan(0);
    expect(r.byName.D!.error).toBeUndefined();
    expect(r.byName.D!.count).toBeGreaterThan(0);
    // the reason names the redirect's origin only, never its path
    expect(r.byName.C!.error).toBe('sent on to http://127.0.0.1:4871, which is refused: a loopback http address is read only by a stand-in');
    expect(r.byName.E!.error).toBe('sent on to http://[::1]:4871, which is refused: a loopback http address is read only by a stand-in');
    expect(r.byName.C!.count).toBe(0);
  });

  it('refuses a chain of more than five redirects, a redirect with no address, and one to plain http elsewhere', async () => {
    const chain: Record<string, Hop> = {};
    for (let i = 0; i <= 6; i++) chain[`https://loop.test/${i}`] = { status: 302, location: `https://loop.test/${i + 1}` };
    const r = await read([{ name: 'Loop', url: 'https://loop.test/0' }, { name: 'Bare', url: 'https://bare.test/rss' }, { name: 'Plain', url: 'https://plain.test/rss' }], {
      ...chain,
      'https://bare.test/rss': { status: 301 },
      'https://plain.test/rss': { status: 301, location: 'http://plain.test/rss' },
    });
    expect(r.byName.Loop!.error).toBe(`sent on more than ${NEWS_LIMITS.redirects} times`);
    // the source and its five redirects were asked, and nothing after them
    expect(r.asked.filter((a) => a.url.startsWith('https://loop.test/')).map((a) => a.url)).toEqual([0, 1, 2, 3, 4, 5].map((i) => `https://loop.test/${i}`));
    expect(r.byName.Bare!.error).toBe('answered 301 without saying where to go');
    expect(r.byName.Plain!.error).toBe('sent on to http://plain.test, which is refused: only https feeds are read');
    expect(r.asked.some((a) => a.url.startsWith('http://'))).toBe(false);
  });

  it('reads a loopback http source, or follows a redirect to one, only where it was made to allow it (a stand-in)', async () => {
    const feeds = [{ name: 'Local', url: 'http://127.0.0.1:4911/rss.xml' }, { name: 'Sent', url: 'https://sent.test/rss' }];
    const answers: Record<string, Hop> = { 'http://127.0.0.1:4911/rss.xml': { status: 200, body: RSS }, 'https://sent.test/rss': { status: 302, location: 'http://localhost:4911/atom.xml' }, 'http://localhost:4911/atom.xml': { status: 200, body: ATOM } };
    // a real install: the list keeps the address (resolveNewsConfig), the reader asks nothing of it
    expect(resolveNewsConfig({ feeds }).config.feeds.map((f) => f.url)).toEqual(feeds.map((f) => f.url));
    expect(feedUrlProblem('http://127.0.0.1:4911/rss.xml')).toBe('a loopback http address is read only by a stand-in');
    expect(feedUrlProblem('http://127.0.0.1:4911/rss.xml', { loopbackHttp: true })).toBeUndefined();
    const strict = await read(feeds, answers);
    expect(strict.byName.Local!.error).toBe('a loopback http address is read only by a stand-in');
    expect(strict.byName.Sent!.error).toBe('sent on to http://localhost:4911, which is refused: a loopback http address is read only by a stand-in');
    expect(strict.asked.map((a) => a.url)).toEqual(['https://sent.test/rss']);
    // a stand-in made to allow it reads both
    const standIn = await read(feeds, answers, { allowLoopbackHttp: true });
    expect(standIn.byName.Local!.error).toBeUndefined();
    expect(standIn.byName.Local!.count).toBeGreaterThan(0);
    expect(standIn.byName.Sent!.error).toBeUndefined();
    expect(standIn.asked.map((a) => a.url).sort()).toEqual(['http://127.0.0.1:4911/rss.xml', 'http://localhost:4911/atom.xml', 'https://sent.test/rss']);
  });
});

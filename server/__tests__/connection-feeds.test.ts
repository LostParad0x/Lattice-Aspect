import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_NEWS_FEEDS, NewsService, checkNewFeed } from '../home/news.js';
import { feedId } from '../connections/feeds.js';
import { CONFIG_VERSION } from '../config/migrations.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';

/** Feeds in Connections (upgrade plan 4b.4, 2026-11-10): the news reader's sources, changed through the config writer. */
const ORIGIN = 'http://127.0.0.1:4871';
const NEW = { name: 'Example AI', url: 'https://example.com/ai/feed.xml', kind: 'feed' as const };

function setup(opts: Parameters<typeof testApp>[0] = {}) {
  const h = testApp({ ownerName: 'Robin', ...opts });
  const file = path.join(h.config.dataDir, 'config.json');
  return { ...h, file, page: { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken } };
}
const backups = (dataDir: string) => fs.readdirSync(dataDir).filter((n) => /^config\.json\.feeds-.+\.bak$/.test(n)).sort();
const feedRows = (json: { rows: Array<{ id: string }> }) => json.rows.filter((r) => r.id.startsWith('source:feed:'));

describe('a feed to add, by the news reader\'s own rules', () => {
  it('refuses http, a page without its match path, a duplicate and a list that is full', () => {
    expect(checkNewFeed({ ...NEW, url: 'http://example.com/feed.xml' }, [])).toEqual({ problem: 'Not added: only https feeds are read.' });
    expect(checkNewFeed({ ...NEW, url: 'https://user:pw@example.com/feed' }, []).problem).toMatch(/credentials/);
    expect(checkNewFeed({ ...NEW, kind: 'page' }, []).problem).toMatch(/A page needs the path/);
    expect(checkNewFeed({ ...NEW, url: 'https://EXAMPLE.com/ai/feed.xml' }, [{ name: 'x', url: NEW.url }]).problem).toMatch(/already/);
    expect(checkNewFeed({ ...NEW, name: '  ' }, []).problem).toMatch(/name/);
    expect(checkNewFeed(NEW, Array.from({ length: 24 }, (_, i) => ({ name: `f${i}`, url: `https://f${i}.example/` }))).problem).toMatch(/at most 24/);
    expect(checkNewFeed({ name: 'Page', url: 'https://example.com/news', kind: 'page', match: '/news/' }, [])).toEqual({ feed: { name: 'Page', url: 'https://example.com/news', kind: 'page', match: '/news/' } });
  });

  it('a feed turned off stays in the list and is never fetched', async () => {
    const fetched: string[] = [];
    const rss = '<rss><channel><item><title>A story long enough to keep</title><link>https://a.example/1</link></item></channel></rss>';
    const news = new NewsService(tmpDir(), { enabled: true, refreshMinutes: 60, feeds: [{ name: 'A', url: 'https://a.example/rss' }, { name: 'B', url: 'https://b.example/rss', off: true }] }, { fetcher: async (url) => { fetched.push(url); return { ok: true, status: 200, body: null, text: async () => rss }; }, pause: async () => undefined });
    await news.refresh(true);
    expect(fetched).toEqual(['https://a.example/rss']);
    news.reconfigure({ ...news.config, feeds: [{ name: 'B', url: 'https://b.example/rss' }] });
    await news.refresh(true);
    expect(fetched).toEqual(['https://a.example/rss', 'https://b.example/rss']);
  });
});

describe('feeds in Connections', () => {
  it('turns on the built-in sources for a new user without writing a copy of the defaults', async () => {
    const h = setup();
    const before = await call(h.app, 'GET', '/api/home/news');
    expect(before.json.enabled).toBe(false);
    expect(before.json.feeds.map((feed: { url: string }) => feed.url)).toEqual(DEFAULT_NEWS_FEEDS.map(f => f.url));
    const result = await call(h.app, 'POST', '/api/connections/sources/reader', { enabled: true }, h.page);
    expect(result.status).toBe(200);
    expect(result.json.enabled).toBe(true);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).news).toEqual({ enabled: true });
    expect(h.ctx.news!.status().refreshing).toBe(false);
  });

  it('requires a deliberate, approved opt-in and changes the reader immediately without replacing other settings', async () => {
    const h = setup(), url = '/api/connections/sources/reader';
    const before = { configVersion: CONFIG_VERSION, ownerName: 'Pat', news: { custom: 'kept', refreshMinutes: 45, feeds: [NEW] } };
    fs.writeFileSync(h.file, JSON.stringify(before));
    const current = { enabled: false, refreshMinutes: 45, feeds: [{ name: NEW.name, url: NEW.url }] };
    h.ctx.config.news = current;
    h.ctx.news!.reconfigure(current);
    for (const headers of [{ ...h.page, ...NO_PAGE_KEY }, {}, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' }]) {
      expect((await call(h.app, 'POST', url, { enabled: true }, headers)).status).toBe(403);
    }
    for (const body of [{ enabled: 1 }, { enabled: 'true' }, { enabled: true, feeds: [] }, {}]) {
      expect((await call(h.app, 'POST', url, body, h.page)).status).toBe(400);
    }
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8'))).toEqual(before);
    expect(h.ctx.news!.status().enabled).toBe(false);
    const on = await call(h.app, 'POST', url, { enabled: true }, h.page);
    expect(on.status).toBe(200);
    expect(on.json.enabled).toBe(true);
    expect((await call(h.app, 'GET', '/api/home/news')).json.enabled).toBe(true);
    expect((await call(h.app, 'GET', '/api/connections')).json.sources).toMatchObject({ enabled: true, live: true });
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8'))).toEqual({ ...before, news: { ...before.news, enabled: true } });
    expect(backups(h.config.dataDir)).toHaveLength(1);
    expect((await call(h.app, 'POST', url, { enabled: false }, h.page)).json.enabled).toBe(false);
    expect((await call(h.app, 'POST', '/api/home/news/refresh', {}, h.page)).status).toBe(400);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8'))).toEqual({ ...before, news: { ...before.news, enabled: false } });
  });

  it('does not enable a disabled module or silently opt in after an external source change or invalid config', async () => {
    const off = setup({ modulesOff: ['news'] }), h = setup();
    const enable = (test: ReturnType<typeof setup>) => call(test.app, 'POST', '/api/connections/sources/reader', { enabled: true }, test.page);
    expect((await enable(off)).status).toBe(503);
    expect(fs.existsSync(off.file)).toBe(false);
    for (const raw of ['{not json', '{"news":false}', JSON.stringify({ news: { feeds: [NEW] } })]) {
      fs.writeFileSync(h.file, raw);
      expect((await enable(h)).status).toBe(409);
      expect(fs.readFileSync(h.file, 'utf8')).toBe(raw);
      expect(h.ctx.news!.status().enabled).toBe(false);
    }
  });

  it('schedules the first read after opt-in and aborts an outstanding read without following redirects or replacing the cache', async () => {
    const cfg = { enabled: false, refreshMinutes: 60, feeds: [{ name: 'Example', url: NEW.url }] };
    let signal: AbortSignal | undefined, finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const calls: string[] = [];
    vi.useFakeTimers();
    const service = new NewsService(tmpDir(), cfg, { background: true, fetcher: async (url, init) => {
      calls.push(url);
      signal = init.signal;
      await wait;
      return { ok: false, status: 302, headers: new Headers({ location: '/other' }), body: null, text: async () => '' };
    } });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toEqual([]);
      service.reconfigure({ ...cfg, enabled: true });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(calls).toEqual([NEW.url]);
      const waiting = service.refresh();
      service.reconfigure(cfg);
      expect(signal?.aborted).toBe(true);
      expect(service.status()).toMatchObject({ enabled: false, refreshing: false });
      finish();
      await waiting;
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(calls).toEqual([NEW.url]);
      expect(fs.existsSync(service.file)).toBe(false);
    } finally {
      finish();
      service.stop();
      vi.useRealTimers();
    }
  });

  it('stops a queued same-host request even if the reader is turned on again before its pause ends', async () => {
    let resume!: () => void, paused!: () => void;
    const delay = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => { paused = resolve; });
    const calls: string[] = [];
    const cfg = { enabled: true, refreshMinutes: 60, feeds: [{ name: NEW.name, url: NEW.url }, { name: 'Second', url: NEW.url + '2' }] };
    const svc = new NewsService(tmpDir(), cfg, { pause: async () => { paused(); await delay; }, fetcher: async (url) => {
      calls.push(url);
      return { ok: true, status: 200, body: null, text: async () => '<rss><channel></channel></rss>' };
    } });
    const running = svc.refresh(true);
    await started;
    svc.reconfigure({ ...cfg, enabled: false });
    svc.reconfigure(cfg);
    resume();
    await running;
    expect(calls).toEqual([NEW.url]);
    expect(fs.existsSync(svc.file)).toBe(false);
    expect(svc.status()).toMatchObject({ enabled: true, refreshing: false });
  });

  it('lists the reader\'s feeds as source rows that read nothing, use the network and cannot act', async () => {
    const h = setup();
    const read = await call(h.app, 'GET', '/api/connections');
    expect(read.status).toBe(200);
    const rows = feedRows(read.json);
    expect(rows.map((r: { manifest: { name: string } }) => r.manifest.name)).toEqual(DEFAULT_NEWS_FEEDS.map((f) => f.name));
    expect(rows[1]).toMatchObject({ id: feedId('https://www.anthropic.com/news'), recorded: false, on: true, manifest: { kind: 'source', may: { reads: 'nothing', scripts: false, network: true, acts: [] }, assumed: [] }, source: { url: 'https://www.anthropic.com/news', feedKind: 'page', match: '/news/', count: 0 }, can: { toggle: true, scope: false, remove: true } });
    expect(read.json.sources).toMatchObject({ module: true, enabled: false, live: true, turnOn: expect.stringContaining('news reader is off') });
  });

  it('adds, turns off and removes a feed behind the page key and approval token, through the config writer with its backup', async () => {
    const h = setup();
    expect(fs.existsSync(h.file)).toBe(false);
    for (const headers of [{ ...h.page, ...NO_PAGE_KEY }, {}, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' }]) {
      expect((await call(h.app, 'POST', '/api/connections/sources/add', NEW, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/connections/sources/remove', { id: feedId(DEFAULT_NEWS_FEEDS[0]!.url) }, headers)).status).toBe(403);
    }
    expect(fs.existsSync(h.file)).toBe(false);

    // the first change writes the whole list (the defaults and the new one) into a new file at this version
    const added = await call(h.app, 'POST', '/api/connections/sources/add', NEW, h.page);
    expect(added.status).toBe(200);
    expect(added.json).toEqual({ id: feedId(NEW.url), live: true });
    const first = JSON.parse(fs.readFileSync(h.file, 'utf8'));
    expect(first.configVersion).toBe(CONFIG_VERSION);
    expect(first.news.feeds.map((f: { url: string }) => f.url)).toEqual([...DEFAULT_NEWS_FEEDS.map((f) => f.url), NEW.url]);
    expect(first.news.feeds.at(-1)).toEqual({ name: 'Example AI', url: NEW.url });
    expect(h.ctx.news!.config.feeds.at(-1)).toMatchObject({ url: NEW.url });
    expect(h.ctx.config.news!.feeds).toHaveLength(DEFAULT_NEWS_FEEDS.length + 1);
    expect(h.ctx.connections.get(feedId(NEW.url))).toMatchObject({ on: true, manifest: { kind: 'source', name: 'Example AI' } });

    // refusals change nothing
    expect((await call(h.app, 'POST', '/api/connections/sources/add', NEW, h.page)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/connections/sources/add', { ...NEW, url: 'http://example.com/x.xml' }, h.page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/connections/sources/add', { name: 'P', url: 'https://example.com/p', kind: 'page' }, h.page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/connections/scope', { id: feedId(NEW.url), scope: { everyone: false, projects: ['p'] } }, h.page)).status).not.toBe(200);
    expect(backups(h.config.dataDir)).toEqual([]);

    // turning one off is a config change: the file is copied first, the entry kept with "off", the record says so
    const before = fs.readFileSync(h.file, 'utf8');
    const off = await call(h.app, 'POST', '/api/connections/on', { id: feedId(NEW.url), on: false }, h.page);
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ on: false, backup: expect.stringContaining('config.json.feeds-') });
    expect(backups(h.config.dataDir)).toHaveLength(1);
    expect(fs.readFileSync(path.join(h.config.dataDir, backups(h.config.dataDir)[0]!), 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).news.feeds.at(-1)).toEqual({ name: 'Example AI', url: NEW.url, off: true });
    expect(h.ctx.news!.config.feeds.at(-1)).toMatchObject({ off: true });
    const row = feedRows((await call(h.app, 'GET', '/api/connections')).json).find((r: { id: string }) => r.id === feedId(NEW.url));
    expect(row).toMatchObject({ on: false, recorded: true });

    // a default feed with no record yet is recorded as the config lists it, then changed
    const anthropic = feedId('https://www.anthropic.com/news');
    expect((await call(h.app, 'POST', '/api/connections/sources/remove', { id: anthropic }, h.page)).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).news.feeds.map((f: { url: string }) => f.url)).not.toContain('https://www.anthropic.com/news');
    expect(backups(h.config.dataDir)).toHaveLength(2);
    expect((await call(h.app, 'POST', '/api/connections/sources/remove', { id: feedId(NEW.url) }, h.page)).status).toBe(200);
    expect(h.ctx.connections.get(feedId(NEW.url))).toBeUndefined();
    expect(h.ctx.connections.changes().slice(0, 4).map((c) => c.change)).toEqual(['removed', 'removed', 'off', 'added']);
    expect((await call(h.app, 'POST', '/api/connections/sources/remove', { id: feedId(NEW.url) }, h.page)).status).toBe(404);
    // the rest of the file is kept as it was
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).configVersion).toBe(CONFIG_VERSION);
  });

  it('keeps every other setting of an existing config, and refuses to rewrite one that is not JSON', async () => {
    const h = setup();
    fs.writeFileSync(h.file, JSON.stringify({ ownerName: 'Robin', news: { enabled: true, refreshMinutes: 30, feeds: [{ name: 'Mine', url: 'https://mine.example/rss' }] } }));
    h.ctx.config.news = { enabled: true, refreshMinutes: 30, feeds: [{ name: 'Mine', url: 'https://mine.example/rss' }] };
    expect((await call(h.app, 'POST', '/api/connections/sources/add', NEW, h.page)).status).toBe(200);
    const after = JSON.parse(fs.readFileSync(h.file, 'utf8'));
    expect(after).toEqual({ ownerName: 'Robin', news: { enabled: true, refreshMinutes: 30, feeds: [{ name: 'Mine', url: 'https://mine.example/rss' }, { name: 'Example AI', url: NEW.url }] } });
    expect(backups(h.config.dataDir)).toHaveLength(1);
    fs.writeFileSync(h.file, '{ not json');
    const refused = await call(h.app, 'POST', '/api/connections/sources/remove', { id: feedId(NEW.url) }, h.page);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toMatch(/Nothing was changed/);
    expect(fs.readFileSync(h.file, 'utf8')).toBe('{ not json');
  });

  it('with the AI news module off, says so and how to turn it on, and a change waits for a restart', async () => {
    const h = setup({ modulesOff: ['news'] });
    const read = await call(h.app, 'GET', '/api/connections');
    expect(read.json.sources).toMatchObject({ module: false, live: false, turnOn: expect.stringContaining('Settings › Modules') });
    expect(feedRows(read.json)[0].note).toMatch(/restart/);
    const added = await call(h.app, 'POST', '/api/connections/sources/add', NEW, h.page);
    expect(added.json).toMatchObject({ live: false });
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).news.feeds.at(-1)).toMatchObject({ url: NEW.url });
  });
});

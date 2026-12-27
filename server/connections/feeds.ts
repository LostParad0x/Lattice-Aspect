import { createHash } from 'node:crypto';
import { coded } from '../lib/http.js';
import { writeConfigChange } from '../config/file.js';
import { checkNewFeed, resolveNewsConfig, type NewsConfig, type NewsFeedConfig, type NewsService } from '../home/news.js';
import type { ConnectionsRegistry } from './registry.js';
import { EVERYONE, FEED_POWERS, validateManifest, type ConnectionManifest, type ConnectionRecord, type ConnectionRow, type SourcesGroup } from '../../shared/connections.js';

/**
 * Feeds in Connections (upgrade plan 4b.4, 2026-11-10): the AI news reader's sources (home/news.ts) as data sources, each
 * with its address, its kind, when it last answered and whether it failed, and added, turned off and removed from the
 * page instead of by editing data/config.json.
 *
 * The list lives where it always has, in "news": { "feeds": [...] } of data/config.json, and every change is written
 * there through the config writer (config/file.ts writeConfigChange: the file copied beside itself first, then written
 * whole). A list that was never written (the reader's defaults) is written out whole on the first change, so adding one
 * feed never drops the others. The running reader takes the new list at once; with the AI news module off it is saved and
 * read when the module next starts, and each row says so. A feed is checked by the reader's own rules (checkNewFeed).
 *
 * Each feed is also a Connections record (kind source, id "source:feed:<hash of its address>"), declared as reading
 * nothing of the user's, using the network and acting on nothing. Whether it is read follows the config ("off": true);
 * its record follows that, so the change record shows it. A feed has no per-agent scope: the reader reads it for Home.
 */
export interface FeedsDeps {
  dataDir: string;
  /** The service's settings; `news` is replaced with the new list after each change. */
  config: { news?: NewsConfig };
  news: () => NewsService | undefined;
  moduleOn: () => boolean;
  registry: ConnectionsRegistry;
  now?: () => Date;
}

export const feedId = (url: string): string => `source:feed:${createHash('sha256').update(url.trim().toLowerCase()).digest('hex').slice(0, 16)}`;
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
export const SCOPE_NOTE = 'The news reader reads it for Home, not for an agent, so it has no per-agent scope.';

export function feedManifest(f: NewsFeedConfig): ConnectionManifest {
  const page = f.kind === 'page';
  return validateManifest({
    schema: 1, id: feedId(f.url), kind: 'source', name: f.name, version: page ? 'page' : 'feed',
    description: `${page ? 'A page' : 'A feed'} the AI news reader reads for Home: titles, links and dates only.`,
    origin: { type: 'built-in', note: `AI news reader, ${hostOf(f.url)}` }, needs: {}, may: { ...FEED_POWERS, acts: [] },
  }).manifest!;
}

type RawFeed = Record<string, unknown>;
const urlOf = (x: unknown): string | undefined => (x && typeof x === 'object' && typeof (x as RawFeed).url === 'string' ? ((x as RawFeed).url as string) : undefined);

export class FeedsService {
  constructor(private readonly deps: FeedsDeps) {}

  private newsConfig(): NewsConfig { return this.deps.config.news ?? resolveNewsConfig(undefined).config; }
  private feeds(): NewsFeedConfig[] { return this.newsConfig().feeds; }
  private live(): boolean { return this.deps.moduleOn() && !!this.deps.news(); }

  group(): SourcesGroup {
    const cfg = this.newsConfig(), moduleOn = this.deps.moduleOn();
    const turnOn = !moduleOn
      ? 'The AI news module is off. Enable it in Settings › Modules and restart Lattice Aspect. Your saved sources stay here.'
      : !cfg.enabled ? 'The news reader is off. Turning it on contacts the selected sources for titles, links and dates.' : undefined;
    return { module: moduleOn, enabled: cfg.enabled, live: this.live(), refreshMinutes: cfg.refreshMinutes, ...(turnOn ? { turnOn } : {}) };
  }

  /** A separate opt-in from showing the Home region. Save first, so a failed write never starts a reader. */
  setReader(enabled: boolean) {
    const service = this.deps.news();
    if (!this.deps.moduleOn() || !service) throw coded('Enable AI news in Settings › Modules and restart Lattice Aspect first.', 'UNAVAILABLE');
    const current = this.newsConfig();
    writeConfigChange(this.deps.dataDir, 'feeds', (raw) => {
      if (raw.news !== undefined && (!raw.news || typeof raw.news !== 'object' || Array.isArray(raw.news))) {
        throw coded('The saved news settings cannot be read. Nothing changed.', 'CONFLICT');
      }
      const news = { ...(raw.news as RawFeed | undefined), enabled };
      const saved = resolveNewsConfig(news).config;
      if (enabled && (saved.refreshMinutes !== current.refreshMinutes || JSON.stringify(saved.feeds) !== JSON.stringify(current.feeds))) {
        throw coded('The news sources or schedule changed on disk. Restart Lattice Aspect and check the list before turning on the reader.', 'CONFLICT');
      }
      raw.news = news;
    }, this.deps.now ? { now: this.deps.now } : {});
    this.deps.config.news = { ...current, enabled };
    service.reconfigure(this.deps.config.news);
    return service.status();
  }

  private find(id: string): NewsFeedConfig {
    const f = this.feeds().find((x) => feedId(x.url) === id);
    if (!f) throw coded('There is no such feed.', 'NOT_FOUND');
    return f;
  }

  rows(): ConnectionRow[] {
    const states = new Map((this.deps.news()?.status().feeds ?? []).map((s) => [s.url, s])), live = this.live();
    return this.feeds().map((f): ConnectionRow => {
      const id = feedId(f.url), rec = this.deps.registry.get(id), state = states.get(f.url), on = !f.off;
      const base: ConnectionRecord = rec ? { ...rec, on } : { id, manifest: feedManifest(f), on, scope: EVERYONE, updatedAt: new Date().toISOString() };
      return {
        ...base, recorded: !!rec,
        source: { url: f.url, feedKind: f.kind === 'page' ? 'page' : 'feed', ...(f.match ? { match: f.match } : {}), ...(state?.fetchedAt ? { lastAnswered: state.fetchedAt } : {}), ...(state?.error ? { failed: state.error } : {}), count: state?.count ?? 0 },
        can: { toggle: true, scope: false, remove: true },
        note: live ? SCOPE_NOTE : `${SCOPE_NOTE} A change here is saved in data/config.json and needs AI news to start again (a restart of Lattice Aspect) before the reader uses it.`,
      };
    });
  }

  /** Writes the feeds list through the config writer, with its backup, and hands the reader the new list. */
  private write(edit: (feeds: unknown[]) => unknown[]): { backup?: string } {
    let next: NewsConfig | undefined;
    const { backup } = writeConfigChange(this.deps.dataDir, 'feeds', (raw) => {
      const news: RawFeed = raw.news && typeof raw.news === 'object' && !Array.isArray(raw.news) ? { ...(raw.news as RawFeed) } : {};
      // the list as written in the file, its entries kept as they are; the reader's defaults when none was ever written
      const list: unknown[] = Array.isArray(news.feeds) ? news.feeds.map((x) => (x && typeof x === 'object' ? { ...(x as RawFeed) } : x)) : this.feeds().map((f) => ({ ...f }));
      news.feeds = edit(list);
      raw.news = news;
      next = resolveNewsConfig(news).config;
    }, this.deps.now ? { now: this.deps.now } : {});
    if (next) { this.deps.config.news = next; this.deps.news()?.reconfigure(next); }
    return backup ? { backup } : {};
  }

  private same(id: string) { return (x: unknown) => { const u = urlOf(x); return !!u && feedId(u) === id; }; }

  /** A feed found in the config is recorded here before its first change. */
  ensureRecorded(id: string, by: string): void {
    if (this.deps.registry.get(id)) return;
    const f = this.find(id);
    this.deps.registry.add(feedManifest(f), by, { on: !f.off, summary: `${f.name} recorded as data/config.json lists it.` });
  }

  add(input: { name: string; url: string; kind?: 'feed' | 'page'; match?: string }, by: string): { id: string; backup?: string; live: boolean } {
    const { feed, problem } = checkNewFeed(input, this.feeds());
    if (!feed) throw coded(problem ?? 'Not added.', /already/.test(problem ?? '') ? 'CONFLICT' : 'BAD_REQUEST');
    const id = feedId(feed.url), written = this.write((list) => [...list, feed]);
    const summary = `${feed.name} added to the AI news reader (${feed.url}).`;
    if (this.deps.registry.get(id)) this.deps.registry.noteChange(id, 'added', by, summary);
    else this.deps.registry.add(feedManifest(feed), by, { on: true, summary });
    return { id, ...written, live: this.live() };
  }

  setOn(id: string, on: boolean, by: string): ConnectionRecord & { backup?: string } {
    const f = this.find(id);
    // recorded as it is now first, so the record says the change
    this.ensureRecorded(id, by);
    let written: { backup?: string } = {};
    if (!f.off !== on) written = this.write((list) => list.map((x) => { if (!this.same(id)(x)) return x; const { off: _off, ...rest } = x as RawFeed; return on ? rest : { ...rest, off: true }; }));
    return { ...this.deps.registry.setOn(id, on, by), ...written };
  }

  remove(id: string, by: string): { removed: string; backup?: string } {
    const f = this.find(id), written = this.write((list) => list.filter((x) => !this.same(id)(x)));
    const summary = `${f.name} removed from the AI news reader.`;
    if (this.deps.registry.get(id)) this.deps.registry.remove(id, by, summary);
    else this.deps.registry.noteChange({ id, manifest: feedManifest(f) }, 'removed', by, summary);
    return { removed: id, ...written };
  }
}

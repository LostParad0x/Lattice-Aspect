import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as waitForHost } from 'node:timers/promises';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';

/**
 * AI news for the Home screen (the owner, 2026-11-07; later that day, the sources he wants:
 * "Updates from Open AI, Anthropic, Major Reddit threads from Local LLM, ClaudeCode, Codex, OpenAI, Lets get updates from
 * https://intheworldofai.com/"). The one outbound fetch the service makes for itself: a short, visible list of sources,
 * read on a schedule with a hard timeout and kept in data/home/news.json, so the page reads the cache and never a
 * source. Two kinds of source: a `feed` (RSS or Atom) and a `page` (a site with no feed, whose headlines are the links on
 * one page that match a path, such as Anthropic's /news/). Off until "news": { "enabled": true } is in data/config.json
 * (docs/DECISIONS.md, "Home replaces the empty state"); the default list is shown on Home while it is off. Only https (or
 * a loopback address, for a stand-in made to allow it) is ever fetched, a redirect's address included; nothing is sent
 * beyond the request itself, and a source's text is reduced to titles, links and dates.
 */
export type NewsSourceKind = 'feed' | 'page';
export interface NewsFeedConfig {
  name: string;
  url: string;
  /** `feed` (the default): RSS or Atom. `page`: an HTML page; its headlines are the links whose path contains `match`. */
  kind?: NewsSourceKind;
  /** For a page: the path fragment a headline's link must contain (for example "/news/"). */
  match?: string;
  /** The most items kept from this source each read (1 to 40; default 40 for a feed, 12 for a page). */
  max?: number;
  /** Turned off in Connections (upgrade plan 4b.4): kept in the list, never read. */
  off?: boolean;
}
export interface NewsConfig {
  enabled: boolean;
  feeds: NewsFeedConfig[];
  /** How often the sources are read while enabled (15 to 1440 minutes; default 60). */
  refreshMinutes: number;
}
export interface NewsItem {
  id: string;
  title: string;
  link?: string;
  source: string;
  /** The item's own date, or for a page headline with none, when this reader first saw it. */
  publishedAt: string;
}
export interface NewsFeedState {
  name: string;
  url: string;
  kind: NewsSourceKind;
  /** The last read's outcome: how many items it gave, or why it gave none. */
  fetchedAt?: string;
  count: number;
  error?: string;
  /** When it was last asked, set when that read gave nothing (`fetchedAt` stays the last good read). */
  triedAt?: string;
  /** Its host answered 429 (asked for fewer requests): the host, and when the reader asks it again. No `error` then. */
  slowedBy?: string;
  /** When the reader asks it again: after its host's 429 (with `slowedBy`), or, without `slowedBy`, when a round left it
   * for later to keep within its host's stated budget (nothing was refused, nothing is counted). */
  retryAt?: string;
}
/** A host that answered 429: when it may be asked again, and how many refusals in a row (the wait grows with them). */
export interface NewsSlowDown {
  until: string;
  refusals: number;
}
export interface NewsCache {
  schemaVersion: 1;
  fetchedAt?: string;
  feeds: NewsFeedState[];
  items: NewsItem[];
  /** By host (as `hostOf` names it), kept across restarts so a start never asks a host that asked to be left alone. */
  slowDowns?: Record<string, NewsSlowDown>;
  /** By host: when its request budget comes back, as its last answer stated it (none remaining, reset in so many seconds);
   * no source of it is asked before then. Not a refusal. Older builds ignore it. */
  budgetWaits?: Record<string, string>;
}
export interface NewsStatus extends Omit<NewsCache, 'schemaVersion'> {
  enabled: boolean;
  refreshMinutes: number;
  /** A read is running now. */
  refreshing: boolean;
  /** Set when the cache is from an earlier list of sources (the config changed since it was written). */
  configChanged?: boolean;
}

/** Defaults for new profiles. Saved sources, including custom Reddit feeds, stay in the user's list. */
export const DEFAULT_NEWS_FEEDS: NewsFeedConfig[] = [
  { name: 'OpenAI', url: 'https://openai.com/news/rss.xml' },
  { name: 'Anthropic', url: 'https://www.anthropic.com/news', kind: 'page', match: '/news/', max: 12 },
  { name: 'In the World of AI', url: 'https://intheworldofai.com/', kind: 'page', match: '/p/', max: 12 },
];

export const NEWS_LIMITS = {
  feeds: 24,
  nameChars: 60,
  urlChars: 600,
  /** Bytes read from one source; the rest is never read. */
  bodyBytes: 2 * 1024 * 1024,
  /** One source's whole request, connect to last byte (its redirects included). */
  timeoutMs: 12_000,
  /** Redirects followed for one source, each to an address the same rules allow (S6, 2026-11-20). */
  redirects: 5,
  /** Items kept per source (the cap on `max`) and in all. */
  perFeed: 40,
  perPage: 12,
  total: 240,
  /** Items older than this are dropped: Home shows today and this week. */
  keepDays: 8,
  titleChars: 240,
  /** Reads run at most this often, however often they are asked for. */
  minGapMs: 60_000,
  /**
   * Two sources on one host are read at least this far apart (Reddit refused five feeds 3 s apart, 2026-11-12); longer when
   * the host's last answer said nothing remains of its budget (see budgetMarginMs).
   */
  sameHostGapMs: 20_000,
  /** Added to a host's stated reset (`x-ratelimit-reset`) before its next request. */
  budgetMarginMs: 2_000,
  /** The longest a round waits for a host's stated reset; beyond it the host's other sources are left for when its budget
   * returns, with no refusal counted. */
  budgetWaitMaxMs: 120_000,
  /**
   * A host's turn in one round starts no read after this long; its sources left are due, so the next round (a minute
   * later at the soonest) takes them, stalest first. So the longest round is this plus one timeout, about 10 min, inside
   * the shortest schedule (15 min), and rounds never overlap (a read asked for while one runs is answered by that one).
   * Reddit at one request a minute: five feeds take about four minutes.
   */
  hostTurnMaxMs: 10 * 60_000,
  /** The first look after a start, so the service is up first; only the sources that are due are read then. */
  startDelayMs: 5_000,
  /** After a 429 with no Retry-After, the host is left alone this long, doubled for each refusal in a row, up to the cap. */
  slowDownMs: 15 * 60_000,
  slowDownMaxMs: 4 * 3_600_000,
  /** The longest wait a Retry-After header is taken for. */
  retryAfterMaxMs: 24 * 3_600_000,
  /** A page headline shorter than this is a navigation link, not a story. */
  minHeadlineChars: 24,
} as const;

const DEFAULT_REFRESH = 60;

/** The news block of data/config.json, checked: a bad entry is dropped with a reason, never guessed at. */
export function resolveNewsConfig(raw: unknown): { config: NewsConfig; problems: string[] } {
  const problems: string[] = [];
  const r = (raw && typeof raw === 'object' ? raw : {}) as { enabled?: unknown; feeds?: unknown; refreshMinutes?: unknown };
  const enabled = r.enabled === true;
  let feeds = DEFAULT_NEWS_FEEDS;
  if (r.feeds !== undefined) {
    if (!Array.isArray(r.feeds)) problems.push('news.feeds is not a list; the default feeds are used.');
    else {
      const seen = new Set<string>();
      feeds = [];
      for (const [i, f] of (r.feeds as unknown[]).entries()) {
        const e = (f && typeof f === 'object' ? f : {}) as { name?: unknown; url?: unknown; kind?: unknown; match?: unknown; max?: unknown };
        const url = typeof e.url === 'string' ? e.url.trim() : '';
        // a loopback http address stays in the list; whether it is read is the reader's (NewsService allowLoopbackHttp)
        const why = feedUrlProblem(url, { loopbackHttp: true });
        if (why) {
          problems.push(`news.feeds[${i}] dropped: ${why}`);
          continue;
        }
        if (seen.has(url.toLowerCase())) continue;
        seen.add(url.toLowerCase());
        const kind: NewsSourceKind = e.kind === 'page' ? 'page' : 'feed';
        const match = typeof e.match === 'string' && e.match.trim() ? e.match.trim().slice(0, 120) : undefined;
        if (kind === 'page' && !match) {
          problems.push(`news.feeds[${i}] dropped: a page source needs "match" (the path its headlines link to, such as "/news/")`);
          continue;
        }
        const name = (typeof e.name === 'string' && e.name.trim() ? e.name.trim() : hostOf(url)).slice(0, NEWS_LIMITS.nameChars);
        const maxRaw = Number(e.max);
        const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.max(1, Math.min(NEWS_LIMITS.perFeed, Math.round(maxRaw))) : undefined;
        feeds.push({ name, url, ...(kind === 'page' ? { kind, match } : {}), ...(max ? { max } : {}), ...((e as { off?: unknown }).off === true ? { off: true } : {}) });
        if (feeds.length >= NEWS_LIMITS.feeds) {
          problems.push(`news.feeds: only the first ${NEWS_LIMITS.feeds} are read.`);
          break;
        }
      }
    }
  }
  const minutes = Number(r.refreshMinutes);
  const refreshMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.max(15, Math.min(1440, Math.round(minutes))) : DEFAULT_REFRESH;
  return { config: { enabled, feeds, refreshMinutes }, problems };
}

/**
 * Why a source address is refused: not https, too long, or not a URL. A loopback http address passes only with
 * `loopbackHttp` (S6, 2026-11-20): the list keeps one (a stand-in's fixture server), and the reader reads one, or follows a
 * redirect to one, only where it was made with allowLoopbackHttp (tests and stand-ins); a real install refuses it.
 */
export function feedUrlProblem(url: string, opts: { loopbackHttp?: boolean } = {}): string | undefined {
  if (!url) return 'no url';
  if (url.length > NEWS_LIMITS.urlChars) return 'the url is too long';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'not a url';
  }
  if (u.username || u.password) return 'credentials in a url are never read';
  if (u.protocol === 'https:') return undefined;
  if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return opts.loopbackHttp ? undefined : 'a loopback http address is read only by a stand-in';
  return 'only https feeds are read';
}

/**
 * A feed to add (Connections, upgrade plan 4b.4), checked by the reader's own rules before anything is written: a name,
 * an https address (a loopback http one is kept, as in the config, and read only by a stand-in), a page only with its
 * "match" path, not one the list has already (by address, ignoring case), and no more than the reader reads.
 */
export function checkNewFeed(input: { name?: string; url?: string; kind?: string; match?: string }, existing: readonly NewsFeedConfig[]): { feed?: NewsFeedConfig; problem?: string } {
  const name = (input.name ?? '').replace(/\s+/g, ' ').trim().slice(0, NEWS_LIMITS.nameChars);
  if (!name) return { problem: 'Give the feed a name.' };
  const url = (input.url ?? '').trim();
  const why = feedUrlProblem(url, { loopbackHttp: true });
  if (why) return { problem: `Not added: ${why}.` };
  if (input.kind !== undefined && input.kind !== 'feed' && input.kind !== 'page') return { problem: 'The kind is a feed (RSS or Atom) or a page.' };
  const kind: NewsSourceKind = input.kind === 'page' ? 'page' : 'feed';
  const match = (input.match ?? '').trim().slice(0, 120);
  if (kind === 'page' && !match) return { problem: 'A page needs the path its headlines link to, such as "/news/".' };
  if (existing.some((f) => f.url.trim().toLowerCase() === url.toLowerCase())) return { problem: 'That address is in the list already.' };
  if (existing.length >= NEWS_LIMITS.feeds) return { problem: `The reader reads at most ${NEWS_LIMITS.feeds} sources; remove one first.` };
  return { feed: { name, url, ...(kind === 'page' ? { kind, match } : {}) } };
}

/** A redirect's target as a refusal names it: its origin only, never its path or query. */
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return 'another address';
  }
};

/** A source's host as the reader paces it and names it (slow-downs, budgets, Health): without "www.". */
export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

// ---------------------------------------------------------------- the parser: RSS 2.0, RSS 1.0 (RDF) and Atom, titles,
// links and dates only. A small tolerant reader, not an XML parser: entities and CDATA are unwrapped, markup is dropped.

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** The text of an element: CDATA unwrapped, the markup inside it removed, then entities decoded (so escaped angle
 * brackets stay as text), whitespace folded. */
function clean(raw: string | undefined): string {
  if (!raw) return '';
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  s = s.replace(/<[^>]*>/g, '');
  s = decodeEntities(s);
  return s.replace(/\s+/g, ' ').trim();
}

const tag = (block: string, name: string): string | undefined => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`, 'i').exec(block);
  return m?.[1];
};
const attr = (el: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(el);
  return m ? (m[2] ?? m[3]) : undefined;
};

function atomLink(entry: string): string | undefined {
  const links = entry.match(/<link\b[^>]*\/?>/gi) ?? [];
  let fallback: string | undefined;
  for (const l of links) {
    const href = attr(l, 'href');
    if (!href) continue;
    const rel = (attr(l, 'rel') ?? 'alternate').toLowerCase();
    if (rel === 'alternate') return href;
    fallback ??= href;
  }
  return fallback;
}

function safeLink(raw: string | undefined, base?: string): string | undefined {
  const s = clean(raw);
  if (!s) return undefined;
  try {
    const u = base ? new URL(s, base) : new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, NEWS_LIMITS.urlChars) : undefined;
  } catch {
    return undefined;
  }
}

function when(...candidates: Array<string | undefined>): string | undefined {
  for (const c of candidates) {
    const s = clean(c);
    if (!s) continue;
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return undefined;
}

export interface ParsedFeed {
  title?: string;
  items: Array<{ title: string; link?: string; publishedAt?: string; guid?: string }>;
}

/** Items of an RSS or Atom document, in document order. Throws when the text is neither. */
export function parseFeed(xml: string): ParsedFeed {
  const text = xml.replace(/^\uFEFF/, '');
  const isAtom = /<feed[\s>]/i.test(text) && !/<rss[\s>]|<rdf:RDF[\s>]/i.test(text);
  const isRss = /<rss[\s>]|<rdf:RDF[\s>]|<channel[\s>]/i.test(text);
  if (!isAtom && !isRss) throw new Error('not an RSS or Atom feed');
  const items: ParsedFeed['items'] = [];
  if (isAtom) {
    const title = clean(tag(text.split(/<entry[\s>]/i)[0] ?? '', 'title')) || undefined;
    for (const m of text.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry\s*>/gi)) {
      const e = m[1]!;
      const t = clean(tag(e, 'title')).slice(0, NEWS_LIMITS.titleChars);
      if (!t) continue;
      items.push({ title: t, link: safeLink(atomLink(e)), publishedAt: when(tag(e, 'published'), tag(e, 'updated'), tag(e, 'issued')), guid: clean(tag(e, 'id')) || undefined });
    }
    return { title, items };
  }
  const head = text.split(/<item[\s>]/i)[0] ?? '';
  const title = clean(tag(head, 'title')) || undefined;
  for (const m of text.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)) {
    const e = m[1]!;
    const t = clean(tag(e, 'title')).slice(0, NEWS_LIMITS.titleChars);
    if (!t) continue;
    // RSS 2.0 has <link>text</link>; RDF items may carry it as an attribute; a permalink guid is a link too
    const guidEl = /<guid\b[^>]*>([\s\S]*?)<\/guid\s*>/i.exec(e);
    const guidPerma = guidEl && !/isPermaLink\s*=\s*["']false["']/i.test(guidEl[0]) ? safeLink(guidEl[1]) : undefined;
    const link = safeLink(tag(e, 'link')) ?? (/<link\b[^>]*\/>/i.test(e) ? safeLink(attr(/<link\b[^>]*\/>/i.exec(e)![0], 'href')) : undefined) ?? guidPerma;
    items.push({ title: t, link, publishedAt: when(tag(e, 'pubDate'), tag(e, 'dc:date'), tag(e, 'published'), tag(e, 'updated')), guid: clean(guidEl?.[1]) || undefined });
  }
  return { title, items };
}

/**
 * Headlines of a page with no feed: every link whose path contains `match`, in page order, each once. A headline is the
 * first heading inside the link, else the link's own text; a short one is a navigation link and is left out. A date is
 * taken from a <time> inside the link when it has one; otherwise the caller supplies when it first saw the headline.
 */
export function parsePageHeadlines(html: string, pageUrl: string, match: string): Array<{ title: string; link: string; publishedAt?: string }> {
  const out: Array<{ title: string; link: string; publishedAt?: string }> = [];
  const seen = new Set<string>();
  const body = html.replace(/<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>/gi, '');
  for (const m of body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const href = attr(` ${m[1]}`, 'href');
    if (!href) continue;
    const link = safeLink(href, pageUrl);
    if (!link) continue;
    let pathPart: string;
    try {
      const u = new URL(link);
      pathPart = u.pathname;
      if (u.origin !== new URL(pageUrl).origin) continue;
    } catch {
      continue;
    }
    if (!pathPart.includes(match) || pathPart.replace(/\/+$/, '') === match.replace(/\/+$/, '')) continue;
    const key = link.replace(/[#?].*$/, '').replace(/\/+$/, '');
    if (seen.has(key)) continue;
    const inner = m[2]!;
    const heading = /<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]\s*>/i.exec(inner);
    const title = clean(heading ? heading[1] : inner).slice(0, NEWS_LIMITS.titleChars);
    if (title.length < NEWS_LIMITS.minHeadlineChars) continue;
    seen.add(key);
    const time = /<time\b([^>]*)>([\s\S]*?)<\/time\s*>/i.exec(inner);
    out.push({ title, link: key, publishedAt: time ? when(attr(` ${time[1]}`, 'datetime'), time[2]) : undefined });
  }
  return out;
}

// ---------------------------------------------------------------- the service

/** One request, never following a redirect itself: the reader follows each one after checking where it leads. */
type Fetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'manual' }) => Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null; text(): Promise<string> }>;
const REDIRECTS = [301, 302, 303, 307, 308];

/** A Retry-After header's wait in ms: delay-seconds or an HTTP date. Undefined when there is none or it cannot be read. */
export function retryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const s = (value ?? '').trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t - now : undefined;
}

/** A host's request budget as one of its answers states it. */
export interface RateBudget {
  /** Requests left in the host's current window. */
  remaining?: number;
  /** Until that window resets, in ms. */
  resetMs?: number;
}

/**
 * The request budget a host states on an answer, 200 and 429 alike: `x-ratelimit-remaining` and `x-ratelimit-reset`
 * (seconds until the window resets), as Reddit sends them, else the IETF spellings `ratelimit-remaining` and
 * `ratelimit-reset`. Undefined when neither is stated or readable. Reddit's unauthenticated feeds, measured 2026-11-14:
 * `x-ratelimit-used: 1`, `x-ratelimit-remaining: 0.0`, `x-ratelimit-reset: 45` on a 200, so one request a window.
 */
export function rateLimitBudget(headers: { get(name: string): string | null } | undefined): RateBudget | undefined {
  const num = (name: string): number | undefined => {
    const s = (headers?.get(name) ?? '').trim();
    return /^\d+(\.\d+)?$/.test(s) ? Number(s) : undefined;
  };
  const remaining = num('x-ratelimit-remaining') ?? num('ratelimit-remaining');
  const reset = num('x-ratelimit-reset') ?? num('ratelimit-reset');
  if (remaining === undefined && reset === undefined) return undefined;
  return { ...(remaining !== undefined ? { remaining } : {}), ...(reset !== undefined ? { resetMs: Math.round(reset * 1000) } : {}) };
}

/** When a host's budget comes back by an answer received at `at`: its reset plus the margin, once nothing remains;
 * undefined while some remains or no reset is stated. */
const budgetBackAt = (b: RateBudget | undefined, at: number): number | undefined =>
  b && b.remaining !== undefined && b.remaining < 1 && b.resetMs !== undefined ? at + b.resetMs + NEWS_LIMITS.budgetMarginMs : undefined;

/** The next slow-down for a host that answered 429: its Retry-After (within limits), else a wait that doubles per refusal in a row. */
export function nextSlowDown(prev: NewsSlowDown | undefined, retryAfter: number | undefined, now: number): NewsSlowDown {
  const refusals = (prev?.refusals ?? 0) + 1;
  const wait = retryAfter !== undefined ? Math.max(NEWS_LIMITS.minGapMs, Math.min(NEWS_LIMITS.retryAfterMaxMs, retryAfter)) : Math.min(NEWS_LIMITS.slowDownMaxMs, NEWS_LIMITS.slowDownMs * 2 ** (refusals - 1));
  return { until: new Date(now + wait).toISOString(), refusals };
}

/** A read's outcome, with the budget its host stated on the answer (none when there was no answer). */
type ReadResult = ({ state: NewsFeedState; items: NewsItem[]; good: boolean } | { refused: true; retryAfter?: number }) & { budget?: RateBudget };

/** Reads at most `max` bytes of a response, then stops reading; the rest never arrives. */
async function readCapped(res: Awaited<ReturnType<Fetcher>>, max: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      size += value.byteLength;
      if (size >= max) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  }
  return Buffer.concat(chunks).toString('utf8').slice(0, max);
}

/** What the reader says it is. Reddit asks for a descriptive agent and refuses the generic ones. */
export const NEWS_USER_AGENT = 'Agentic-OS/1 (news reader; local desktop app; titles and links only)';

export class NewsService {
  readonly file: string;
  private cache: NewsCache;
  private inflight: Promise<NewsStatus> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastRunAt = 0;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;
  private readonly pause: (ms: number, signal: AbortSignal) => Promise<void>;
  private round: AbortController | undefined;
  private readonly background: boolean;
  private readonly allowLoopbackHttp: boolean;
  private stopped = false;

  /** allowLoopbackHttp: plain http to 127.0.0.1, localhost or [::1], a source's own address or a redirect's: tests' and
   * stand-ins' fixture servers only (as local/models.ts). Off in the app. */
  constructor(dataDir: string, public config: NewsConfig, opts: { background?: boolean; fetcher?: Fetcher; now?: () => number; pause?: (ms: number) => Promise<void>; allowLoopbackHttp?: boolean } = {}) {
    this.file = path.join(dataDir, 'home', 'news.json');
    this.fetcher = opts.fetcher ?? ((url, init) => fetch(url, init));
    this.allowLoopbackHttp = opts.allowLoopbackHttp === true;
    this.now = opts.now ?? Date.now;
    this.pause = opts.pause ?? ((ms, signal) => waitForHost(ms, undefined, { signal }).catch((err) => {
      if (!signal.aborted) throw err;
    }));
    this.background = !!opts.background;
    this.cache = this.load();
    // a little after start, so the service is up first, and then only for what is due: a source read within the
    // schedule, or a host that asked to be left alone, waits, so restarts in a morning cause no extra reads
    this.schedule(NEWS_LIMITS.startDelayMs);
  }

  private load(): NewsCache {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<NewsCache>;
      if (raw && raw.schemaVersion === 1 && Array.isArray(raw.items) && Array.isArray(raw.feeds)) {
        const fetchedAt = typeof raw.fetchedAt === 'string' ? raw.fetchedAt : undefined;
        const slowDowns: Record<string, NewsSlowDown> = {};
        for (const [host, s] of Object.entries(raw.slowDowns && typeof raw.slowDowns === 'object' ? raw.slowDowns : {})) {
          if (s && typeof s.until === 'string' && Number.isFinite(Date.parse(s.until))) slowDowns[host] = { until: s.until, refusals: Math.max(1, Math.round(Number(s.refusals) || 1)) };
        }
        const budgetWaits: Record<string, string> = {};
        for (const [host, until] of Object.entries(raw.budgetWaits && typeof raw.budgetWaits === 'object' ? raw.budgetWaits : {})) {
          if (typeof until === 'string' && Number.isFinite(Date.parse(until))) budgetWaits[host] = until;
        }
        const feeds = raw.feeds.map((f): NewsFeedState => {
          const state: NewsFeedState = { ...f, kind: f.kind ?? 'feed' };
          // a cache from before triedAt: every source was asked at each read, so the cache's own time is its last try
          if (state.error && !state.triedAt && fetchedAt) state.triedAt = fetchedAt;
          // and before slow-downs, a 429 was an error: it is read as the slow-down it was, next asked when it is due
          if (state.error === 'answered 429' && state.triedAt) {
            const host = hostOf(state.url), until = new Date(Date.parse(state.triedAt) + this.config.refreshMinutes * 60_000).toISOString();
            slowDowns[host] ??= { until, refusals: 1 };
            delete state.error;
            Object.assign(state, { slowedBy: host, retryAt: slowDowns[host].until });
          }
          return state;
        });
        return { schemaVersion: 1, fetchedAt, feeds, items: raw.items, ...(Object.keys(slowDowns).length ? { slowDowns } : {}), ...(Object.keys(budgetWaits).length ? { budgetWaits } : {}) };
      }
    } catch {
      // no cache yet, or one this build cannot read: Home says the news has not been read
    }
    return { schemaVersion: 1, feeds: this.read().map((f) => ({ name: f.name, url: f.url, kind: f.kind ?? 'feed', count: 0 })), items: [] };
  }

  /** The sources that are read: the list without the ones turned off. */
  private read(): NewsFeedConfig[] { return this.config.feeds.filter((f) => !f.off); }

  /** A new list of sources from Connections (4b.4), taken at once: the next read uses it, with no restart. */
  reconfigure(config: NewsConfig): void {
    const changed = config.enabled !== this.config.enabled;
    this.config = config;
    if (changed || this.round) {
      this.cancelRead();
      this.schedule(NEWS_LIMITS.startDelayMs);
    }
  }

  private cancelRead(): void {
    this.round?.abort();
    this.round = undefined;
    this.inflight = undefined;
  }

  status(): NewsStatus {
    const { schemaVersion: _v, ...rest } = this.cache;
    const configured = new Set(this.read().map((f) => f.url));
    const cached = new Set(this.cache.feeds.map((f) => f.url));
    const changed = this.cache.fetchedAt !== undefined && (configured.size !== cached.size || [...configured].some((u) => !cached.has(u)));
    // When asking for permission show the actual addresses a read would contact, even if the cache is older.
    const feeds = this.config.enabled ? rest.feeds : this.read().map((f): NewsFeedState => {
      const saved = rest.feeds.find((item) => item.url === f.url);
      return { ...saved, name: f.name, url: f.url, kind: f.kind ?? 'feed', count: saved?.count ?? 0 };
    });
    return { ...rest, feeds, enabled: this.config.enabled, refreshMinutes: this.config.refreshMinutes, refreshing: !!this.inflight, ...(changed ? { configChanged: true } : {}) };
  }

  /**
   * Reads the sources once (hosts in parallel, two sources on one host a pause apart, each read with its own timeout),
   * keeps the items of the last keepDays and writes the cache. Refused while off. Asked again within minGapMs, it
   * answers the cache (a page cannot make the service hammer the sources). A source that fails keeps its last items and
   * records why. The schedule's own reads take only the sources that are due; a forced read (the page's button) takes
   * every source, but never one whose host asked to be left alone until a time not yet reached. A round lasts as long as
   * its slowest host's turn: Reddit's five feeds at one request a minute about four minutes, never past hostTurnMaxMs and
   * a timeout; while it runs, `refreshing` is true and a refresh asked for is answered by this one.
   */
  async refresh(force = false): Promise<NewsStatus> {
    if (!this.config.enabled || this.stopped) throw coded('AI news is off. Turn on the news reader on Home or in Connections.', 'BAD_REQUEST');
    if (this.inflight) return this.inflight;
    if (!force && this.now() - this.lastRunAt < NEWS_LIMITS.minGapMs) return this.status();
    this.lastRunAt = this.now();
    const round = this.round = new AbortController();
    this.inflight = this.run(force, round.signal).finally(() => {
      if (this.round !== round) return;
      this.round = undefined;
      this.inflight = undefined;
      this.schedule();
    });
    return this.inflight;
  }

  /**
   * When a source is next due: its retryAt when it has one (its host's slow-down, or a round that left it for later), else
   * a schedule's length after it was last asked (never asked: now); and never before its host's slow-down ends or its
   * host's stated budget comes back. A new source of a host that is being left alone waits for that host too.
   */
  private dueAt(feed: NewsFeedConfig): number {
    const prev = this.cache.feeds.find((f) => f.url === feed.url);
    const retry = Date.parse(prev?.retryAt ?? ''), last = Date.parse(prev?.triedAt ?? prev?.fetchedAt ?? '');
    const due = Number.isFinite(retry) ? retry : Number.isFinite(last) ? last + this.config.refreshMinutes * 60_000 : -Infinity;
    const host = hostOf(feed.url), hold = this.cache.slowDowns?.[host], back = Date.parse(this.cache.budgetWaits?.[host] ?? '');
    return Math.max(due, hold ? Date.parse(hold.until) : -Infinity, Number.isFinite(back) ? back : -Infinity);
  }

  /** When the schedule next reads anything: the earliest source due (none listed: a schedule's length from now). */
  nextReadAt(): number {
    const due = this.read().map((f) => this.dueAt(f));
    return due.length ? Math.min(...due) : this.now() + this.config.refreshMinutes * 60_000;
  }

  /** The timer, on the real service only: set for the earliest source due, never sooner than `floorMs` from now. */
  private schedule(floorMs: number = NEWS_LIMITS.minGapMs): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.background || this.stopped || !this.config.enabled) return;
    const delay = Math.min(NEWS_LIMITS.retryAfterMaxMs, Math.max(floorMs, this.nextReadAt() - this.now()));
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  /** A scheduled read; a read that did not run (asked again within minGapMs) still leaves the next one set. */
  private async tick(): Promise<void> {
    await this.refresh().catch(() => undefined);
    if (!this.inflight) this.schedule();
  }

  private async readOne(feed: NewsFeedConfig, startedAt: string, keepFrom: number, previous: Map<string, NewsFeedState>, before: Map<string, NewsItem>, signal: AbortSignal): Promise<ReadResult> {
    const kind: NewsSourceKind = feed.kind === 'page' ? 'page' : 'feed';
    const max = feed.max ?? (kind === 'page' ? NEWS_LIMITS.perPage : NEWS_LIMITS.perFeed);
    let budget: RateBudget | undefined;
    try {
      const init = { signal: AbortSignal.any([signal, AbortSignal.timeout(NEWS_LIMITS.timeoutMs)]), headers: { accept: kind === 'page' ? 'text/html, */*;q=0.5' : 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5', 'user-agent': NEWS_USER_AGENT }, redirect: 'manual' as const };
      // the source's address, then each redirect's, checked by the same rules before it is asked (S6, 2026-11-20): a feed
      // cannot send the reader on to an address it would refuse in the list, a loopback one among them
      let url = feed.url;
      let res!: Awaited<ReturnType<Fetcher>>;
      for (let hop = 0; ; hop += 1) {
        const bad = feedUrlProblem(url, { loopbackHttp: this.allowLoopbackHttp });
        if (bad) throw new Error(hop ? `sent on to ${originOf(url)}, which is refused: ${bad}` : bad);
        init.signal.throwIfAborted();
        res = await this.fetcher(url, init);
        if (!REDIRECTS.includes(res.status)) break;
        const location = res.headers?.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location) throw new Error(`answered ${res.status} without saying where to go`);
        if (hop + 1 > NEWS_LIMITS.redirects) throw new Error(`sent on more than ${NEWS_LIMITS.redirects} times`);
        try { url = new URL(location, url).toString(); } catch { throw new Error(`answered ${res.status} with an address that is not a url`); }
      }
      // the host's own budget, read from every answer: how long its next request must wait
      budget = rateLimitBudget(res.headers);
      // 429 is the host asking for fewer requests, not a dead source: the caller leaves the host alone for its Retry-After,
      // else until its stated window resets (with the margin), else for the doubling wait
      if (res.status === 429) {
        await res.body?.cancel().catch(() => undefined);
        return { refused: true, retryAfter: retryAfterMs(res.headers?.get('retry-after'), this.now()) ?? (budget?.resetMs !== undefined ? budget.resetMs + NEWS_LIMITS.budgetMarginMs : undefined), budget };
      }
      if (!res.ok) throw new Error(`answered ${res.status}`);
      const text = await readCapped(res, NEWS_LIMITS.bodyBytes);
      let items: NewsItem[];
      if (kind === 'page') {
        // a headline with no date of its own keeps the time this reader first saw it, so it ages like the rest
        items = parsePageHeadlines(text, feed.url, feed.match ?? '/').map((it): NewsItem => {
          const id = itemId(feed.url, it.link);
          return { id, title: it.title, link: it.link, source: feed.name, publishedAt: it.publishedAt ?? before.get(id)?.publishedAt ?? startedAt };
        });
      } else {
        items = parseFeed(text).items.map((it, i): NewsItem => ({ id: itemId(feed.url, it.guid ?? it.link ?? `${it.title}#${i}`), title: it.title, ...(it.link ? { link: it.link } : {}), source: feed.name, publishedAt: it.publishedAt ?? startedAt }));
      }
      items = items.filter((it) => Date.parse(it.publishedAt) >= keepFrom).slice(0, max);
      return { state: { name: feed.name, url: feed.url, kind, fetchedAt: startedAt, count: items.length }, items, good: true, budget };
    } catch (err) {
      const prev = previous.get(feed.url);
      const kept = this.kept(feed, keepFrom);
      const error = (err as Error).name === 'TimeoutError' ? `no answer within ${NEWS_LIMITS.timeoutMs / 1000} s` : (err as Error).message.slice(0, 200);
      return { state: { name: feed.name, url: feed.url, kind, fetchedAt: prev?.fetchedAt, triedAt: startedAt, count: kept.length, error }, items: kept, good: false, budget };
    }
  }

  /** A source's items from the cache that are still inside keepDays: what is shown while it is not read or gives nothing. */
  private kept(feed: NewsFeedConfig, keepFrom: number): NewsItem[] {
    return this.cache.items.filter((it) => it.source === feed.name && Date.parse(it.publishedAt) >= keepFrom);
  }

  private async run(force: boolean, signal: AbortSignal): Promise<NewsStatus> {
    const now = this.now();
    const startedAt = new Date(now).toISOString();
    const keepFrom = now - NEWS_LIMITS.keepDays * 86_400_000;
    const previous = new Map(this.cache.feeds.map((f) => [f.url, f]));
    const before = new Map(this.cache.items.map((it) => [it.id, it]));
    // sources grouped by host: hosts in parallel, the sources of one host in turn, as far apart as the host's budget asks
    const byHost = new Map<string, NewsFeedConfig[]>();
    const sources = this.read();
    for (const f of sources) byHost.set(hostOf(f.url), [...(byHost.get(hostOf(f.url)) ?? []), f]);
    const slowDowns: Record<string, NewsSlowDown> = {};
    for (const [host, s] of Object.entries(this.cache.slowDowns ?? {})) if (byHost.has(host)) slowDowns[host] = s;
    const budgetWaits: Record<string, string> = {};
    for (const [host, until] of Object.entries(this.cache.budgetWaits ?? {})) if (byHost.has(host) && Date.parse(until) > now) budgetWaits[host] = until;
    // within a host the stalest first (never read, then the oldest last good read; the list's order between equals), so
    // the host's one request a window cannot keep going to the sources at the top of the list
    const lastGood = (f: NewsFeedConfig) => { const t = Date.parse(previous.get(f.url)?.fetchedAt ?? ''); return Number.isFinite(t) ? t : -1; };
    const results = new Map<string, { state: NewsFeedState; items: NewsItem[] }>();
    let asked = 0;
    await Promise.all([...byHost.entries()].map(async ([host, feeds]) => {
      let hold = slowDowns[host] && Date.parse(slowDowns[host].until) > now ? slowDowns[host] : undefined;
      // when the host's budget comes back, as its last answer stated it (this round's, or the last of an earlier round)
      let backAt = budgetWaits[host] ? Date.parse(budgetWaits[host]) : undefined;
      const turn = feeds.filter((f) => force || this.dueAt(f) <= now + 1000).sort((a, b) => lastGood(a) - lastGood(b));
      const turnStart = this.now();
      let refused: string | undefined, left = new Set<string>();
      for (const [i, feed] of turn.entries()) {
        if (hold) break;
        // the fixed gap between two of its sources, or longer: until its stated budget comes back
        const wait = Math.max(i ? NEWS_LIMITS.sameHostGapMs : 0, (backAt ?? 0) - this.now());
        if (wait > NEWS_LIMITS.budgetWaitMaxMs || this.now() + wait - turnStart > NEWS_LIMITS.hostTurnMaxMs) {
          // too long to sit in the round for, or the host's turn has run long enough: the rest wait for a later round,
          // with nothing refused and nothing counted (a source only the page's button asked for keeps its own schedule)
          left = new Set(turn.slice(i).filter((f) => this.dueAt(f) <= now + 1000).map((f) => f.url));
          break;
        }
        if (wait > 0) await this.pause(wait, signal);
        if (signal.aborted) return;
        asked++;
        const r = await this.readOne(feed, startedAt, keepFrom, previous, before, signal);
        if (signal.aborted) return;
        backAt = budgetBackAt(r.budget, this.now());
        if ('refused' in r) {
          // the host asked for fewer requests: none of its other sources is asked this round, nor until the wait ends
          hold = slowDowns[host] = nextSlowDown(slowDowns[host], r.retryAfter, this.now());
          refused = feed.url;
          break;
        }
        if (r.good) delete slowDowns[host];
        results.set(feed.url, r);
      }
      // kept for the next round, so even the page's button does not ask the host before its budget comes back
      if (!hold && backAt !== undefined && backAt > this.now()) budgetWaits[host] = new Date(backAt).toISOString();
      else delete budgetWaits[host];
      const leftUntil = new Date(Math.max(backAt ?? 0, this.now())).toISOString();
      for (const feed of feeds) {
        if (results.has(feed.url)) continue;
        const prev = previous.get(feed.url), items = this.kept(feed, keepFrom);
        if (hold) {
          // left alone: its last good items stay and the state says who asked and until when, with no error
          const triedAt = feed.url === refused ? startedAt : prev?.triedAt;
          results.set(feed.url, { state: { name: feed.name, url: feed.url, kind: feed.kind === 'page' ? 'page' : 'feed', ...(prev?.fetchedAt ? { fetchedAt: prev.fetchedAt } : {}), ...(triedAt ? { triedAt } : {}), count: items.length, slowedBy: host, retryAt: hold.until }, items });
        } else if (left.has(feed.url)) {
          // left for later by the host's pace: its last items stay and it is asked when the budget is back; no slowedBy, as
          // nothing was refused (an earlier slow-down's mark goes)
          const base: NewsFeedState = prev ?? { name: feed.name, url: feed.url, kind: feed.kind === 'page' ? 'page' : 'feed', count: 0 };
          const { slowedBy: _s, retryAt: _r, ...was } = base;
          results.set(feed.url, { state: { ...was, name: feed.name, count: items.length, retryAt: leftUntil }, items });
        } else results.set(feed.url, { state: { ...(prev ?? { name: feed.name, url: feed.url, kind: feed.kind === 'page' ? 'page' : 'feed' }), name: feed.name, count: items.length }, items });
      }
    }));
    if (signal.aborted) return this.status();
    const ordered = sources.map((f) => results.get(f.url)!);
    const items = ordered
      .flatMap((r) => r.items)
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, NEWS_LIMITS.total);
    this.cache = { schemaVersion: 1, fetchedAt: asked ? startedAt : this.cache.fetchedAt, feeds: ordered.map((r) => r.state), items, ...(Object.keys(slowDowns).length ? { slowDowns } : {}), ...(Object.keys(budgetWaits).length ? { budgetWaits } : {}) };
    try {
      writeJsonAtomic(this.file, this.cache);
    } catch (err) {
      console.warn(`[news] the cache could not be written: ${(err as Error).message}`);
    }
    return this.status();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRead();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** A stable id for an item: its source and its guid or link (or title), hashed short. */
function itemId(feedUrl: string, key: string): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of `${feedUrl}\u0000${key}`) {
    h ^= BigInt(ch.codePointAt(0)!);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `n_${h.toString(16).padStart(16, '0')}`;
}

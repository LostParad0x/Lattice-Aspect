import type { Context } from 'hono';
import { coded, fail } from '../lib/http.js';
import type { ServerModule } from '../modules/registry.js';
import { NewsService, resolveNewsConfig } from './news.js';

/**
 * The AI news module (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): Home's headlines. It owns the news service (its
 * cache in data/news/ and, in the real service while "news": { "enabled": true }, its timer) and the two routes below.
 * With "modules": { "news": false } the service is never made, so nothing is read from disk or from the web, the routes
 * say the module is off and Home shows no news region.
 *
 * This is a different switch from "news.enabled", which the module itself reads: off there, the module still runs,
 * answers its status and tells the page how to turn the feeds on.
 */
export const newsModule: ServerModule = {
  id: 'news',

  start(ctx, { real }) {
    // the cache is read at once; the feeds only on the real service's schedule, and only while the owner has them on.
    // A loopback http source, or a redirect to one, is read only by a stand-in started with AGENTIC_OS_NEWS_LOOPBACK_HTTP=1
    // (its fixture feed server; qa/home-shot.mjs); the app never sets it (S6, 2026-11-20)
    ctx.news = new NewsService(ctx.config.dataDir, ctx.config.news ?? resolveNewsConfig(undefined).config, { background: real, allowLoopbackHttp: process.env.AGENTIC_OS_NEWS_LOOPBACK_HTTP === '1' });
  },

  routes(api, ctx) {
    const wrap = (fn: (news: NewsService) => unknown) => async (c: Context) => {
      try {
        if (!ctx.news) throw coded('AI news is not running in this service.', 'UNAVAILABLE');
        return c.json((await fn(ctx.news)) ?? { ok: true });
      } catch (err) {
        return fail(c, err);
      }
    };
    api.get('/home/news', wrap((news) => news.status()));
    // the one change a page can ask of Home: a fresh read of the feeds, refused while the news is off
    api.post('/home/news/refresh', wrap((news) => news.refresh(true)));
  },
};

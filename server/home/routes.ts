import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import type { Digest } from '../../shared/digest.js';
import type { TranscriptFile } from '../agents/transcripts.js';
import { fail } from '../lib/http.js';
import { isSummaryRun } from '../projects/service.js';
import { buildDigest, promptsInTranscript, type TeamWork } from './digest.js';
import { LastActive } from './last-active.js';
import { homeProjects } from './service.js';

/**
 * The Home screen's routes (2026-11-07): what is shown when no workspace is open. It reads. The threads and the to-do
 * list come from routes that already exist (GET /api/agents, GET /api/managed/status and the checklists under
 * /api/tasks). The news has its own routes, which belong to the AI news module and are registered only while it is on
 * (home/news-module.ts, upgrade plan 1.10).
 *
 * "Since you were last here" (upgrade plan 2.5): GET /api/home/digest reads what happened after `since` (default: the
 * last-active record), POST /api/home/active is the page saying it was focused or used (written at most once a minute),
 * and POST /api/home/digest/seen moves the digest's start to now. The two posts change only that record.
 */
export function registerHomeRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json((await fn(c)) ?? { ok: true });
    } catch (err) {
      return fail(c, err);
    }
  };
  api.get('/home/projects', wrap(async () => homeProjects(await ctx.projects.overview())));

  const lastActive = new LastActive(ctx.config.dataDir);
  api.get('/home/digest', wrap(async (c) => {
    const asked = c.req.query('since');
    const askedMs = asked ? Date.parse(asked) : NaN;
    if (asked && Number.isNaN(askedMs)) throw Object.assign(new Error('"since" must be a date and time.'), { code: 'BAD_REQUEST' });
    const rec = lastActive.since();
    return homeDigest(ctx, asked ? new Date(Math.min(askedMs, Date.now())).toISOString() : rec.at, asked ? 'asked' : rec.from);
  }));
  api.post('/home/active', wrap(() => lastActive.touch()));
  api.post('/home/digest/seen', wrap(() => lastActive.seen()));
}

/** The digest from what the service already holds: the agents list and its facts, the turn log, managed records, teams. */
export async function homeDigest(ctx: AppContext, since: string, sinceFrom: Digest['sinceFrom']): Promise<Digest> {
  const { agents, facts, turns } = await ctx.agents.attentionFacts();
  let teamWork: TeamWork[] = [];
  try {
    teamWork = ctx.rooms?.teams.workSince(since) ?? [];
  } catch {
    // the teams' store unreadable now: the entries carry no team work, which only means none is shown
  }
  let index: Promise<Map<string, TranscriptFile>> | undefined;
  return buildDigest({
    since,
    sinceFrom,
    agents,
    facts,
    turns,
    managed: (a) => (a.managedId ? ctx.agents.managed?.digestFacts(a.managedId, since) : undefined),
    teamWork,
    promptsSince: async (a) => promptsInTranscript((await (index ??= ctx.agents.transcriptIndex())).get(a.key), since),
    skip: (a) => isSummaryRun(a, ctx.config.dataDir),
  });
}

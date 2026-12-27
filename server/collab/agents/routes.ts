import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { AGENT_BODY_MAX, AGENT_LIMITS, agentRouteBodies, type AgentOp, type CollabAgentCode } from '../../../shared/collab/agents.js';
import { LOCAL_AGENT_ID_RE, OPAQUE_ID_RE, SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { CollabService } from '../service.js';

/**
 * Offered agents and their runs in a shared project (package 5A), registered by the collaboration module beside the
 * room's, only while the module is on (off, each answers 404 MODULE_OFF from the module registry):
 *
 *   GET  /api/collab/projects/:id/agents                 the offered agents, their terms, availability and load
 *   POST /api/collab/projects/:id/agents/offer           offer one of the owner's own agents on this PC (W1; starts nothing)
 *   POST /api/collab/projects/:id/agents/:agent/withdraw withdraw one of this PC's offered agents (W1)
 *   POST /api/collab/projects/:id/agents/:agent/offer    what one of this device's offered agents may do here (its owner's)
 *   POST /api/collab/projects/:id/agents/plan            who would answer: each agent asked, and whether it would take the work
 *   GET  /api/collab/projects/:id/agents/usage           each person's offered capacity and the project's use of it, as each shares it
 *   GET  /api/collab/projects/:id/runs                   runs, newest first (?mine=1&after=&limit=)
 *   POST /api/collab/projects/:id/runs                   ask an offered agent for work (one run per initiating event and agent)
 *   GET  /api/collab/projects/:id/runs/:run              one run with its receipts
 *   POST /api/collab/projects/:id/runs/:run/cancel       ask for a stop ("stop requested" until the device confirms it)
 *   POST /api/collab/projects/:id/runs/:run/retry        a new attempt of a failed or stopped run, under the same operation id
 *
 * Reads need the page key, as every read. Every POST needs the page key (checked before any route runs), this start's
 * approval token and the app's own Origin, checked before the body is read; no body above AGENT_BODY_MAX is read (413).
 * The executor's own ops (claim, report, local) are the service's coordination adapter's and have no route.
 *
 * The remote door (`AGENT_DOOR_ALLOWED`): reading everything, asking who would answer, and stopping a run (it widens
 * nobody's access and starts nothing). Offering an agent, asking for work and retrying answer 403 through the door.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Offering agents, asking them for work and retrying runs happen only in Lattice Aspect on the PC.';
const AGENTS = '/collab/projects/:id/agents';
const RUNS = '/collab/projects/:id/runs';

export const AGENT_DOOR_ALLOWED: ReadonlySet<string> = new Set([`POST ${AGENTS}/plan`, `POST ${RUNS}/:run/cancel`]);

export class AgentRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  readonly current?: unknown;
  constructor(message: string, code: string, status: AgentRouteError['status'], current?: unknown) {
    super(message);
    this.name = 'AgentRouteError';
    this.code = code;
    this.status = status;
    if (current !== undefined) this.current = current;
  }
}

const REFUSAL: Record<CollabAgentCode, [string, AgentRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], conflict: ['CONFLICT', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], failed: ['ENGINE_FAILED', 502],
};
/** The host's refusals of a change (the core's reject codes); a hidden run or agent answers exactly as a missing one. */
const REJECTED: Record<string, [string, AgentRouteError['status'], string]> = {
  'revision-conflict': ['CONFLICT', 409, 'The task changed since you read it; read it again.'],
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'unknown-scope': ['NOT_FOUND', 404, 'There is no such scope you hold.'],
  'unknown-agent': ['NOT_FOUND', 404, 'That agent is not offered to this project.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  exists: ['CONFLICT', 409, 'This was already asked for; one event plans once for each agent.'],
  'no-change': ['CONFLICT', 409, 'Nothing changed: it is already that way.'],
  limit: ['LIMIT', 429, 'A bound was reached; ask again when work finishes.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof AgentRouteError) return c.json({ error: error.message, code: error.code, ...(error.current !== undefined ? { current: error.current } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw new AgentRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'agents.offers'>['projectId'];
const runOf = (c: Context) => { const v = param(c, 'run', OPAQUE_ID_RE, 'a run\'s id'); if (!v.startsWith('run_')) throw new AgentRouteError('That is not a run\'s id.', 'BAD_REQUEST', 400); return v as CollabBody<'agents.run'>['runId']; };
const agentOf = (c: Context) => param(c, 'agent', LOCAL_AGENT_ID_RE, 'an agent\'s id on this device');

/**
 * Package W1: one of the owner's own managed agents on this PC, by its conversation id (5B's `localAgentId`), with the
 * label and runtime the offer records. Archived agents and conversations made for a shared run are not offered.
 */
export function ownAgent(ctx: AppContext, localAgentId: string): { id: string; label: string; runtime: string } {
  const notOurs = () => new AgentRouteError('That is not one of your agents on this PC.', 'NOT_FOUND', 404);
  const managed = ctx.agents?.managed;
  if (!managed) throw notOurs();
  let session: ReturnType<typeof managed.get>;
  try { session = managed.get(localAgentId); } catch { throw notOurs(); }
  // the listing also finds a conversation by its key: only its own id names it here
  if (session.id !== localAgentId || session.archivedAt || session.key.startsWith('shared-run:')) throw notOurs();
  const label = (session.title || session.provider).trim().slice(0, COLLAB_LIMITS.label) || session.provider;
  return { id: session.id, label, runtime: session.provider };
}

/**
 * Follows the engine's agent events for this service, once (package W1): the ids-only `agent-change` (an offer or a run
 * this person may see) becomes the existing live message (`{ type: 'collab', k: 'project', p }`), so the Agents tab reads
 * again at once. Nothing of the run travels in it.
 */
const attached = new WeakSet<CollabService>();
export function attachAgents(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  attached.add(s);
  s.supervisor.on('agent-change', (e) => { s.feed.change('project', e.projectId); });
}

export function registerAgentRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachAgents(ctx);
    return ctx.collab;
  };
  const ask = async <O extends AgentOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabAgentCode; message?: string };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new AgentRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  const changed = <T extends { durability: string; code: string | null; current?: unknown }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new AgentRouteError(text, code, status, r.current ?? undefined);
  };

  const limit = bodyLimit({ maxSize: AGENT_BODY_MAX, onError: (c) => c.json({ error: `An agents request is at most ${AGENT_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (path: string, fn: (s: CollabService, c: Context) => unknown) => api.get(path, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (path: string, fn: (s: CollabService, c: Context) => unknown) => {
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !AGENT_DOOR_ALLOWED.has(`POST ${path}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read(AGENTS, async (s, c) => ({ offers: (await ask(s, 'agents.offers', { projectId: projectOf(c) })).offers }));
  // package W1: offering one of the owner's own agents on this PC, and withdrawing one this PC offered. The agent must be
  // one of this PC's managed agents (the app's own listing), not archived and not a conversation made for a shared run;
  // its label and runtime are read from that listing, never from the body. Offering starts nothing and sends nothing.
  post(`${AGENTS}/offer`, async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, agentRouteBodies.offerAdd);
    const agent = ownAgent(ctx, b.localAgentId);
    return changed(await ask(s, 'agents.offer.add', { projectId, localAgentId: agent.id, label: agent.label, runtime: agent.runtime, ...(b.requestKey ? { requestKey: b.requestKey } : {}) }));
  });
  post(`${AGENTS}/:agent/withdraw`, async (s, c) => {
    const projectId = projectOf(c), localAgentId = agentOf(c);
    const b = await body(c, agentRouteBodies.change);
    return changed(await ask(s, 'agents.offer.withdraw', { projectId, localAgentId, ...b }));
  });
  post(`${AGENTS}/:agent/offer`, async (s, c) => {
    const projectId = projectOf(c), localAgentId = agentOf(c);
    const b = await body(c, agentRouteBodies.offer);
    return changed(await ask(s, 'agents.offer.set', { projectId, localAgentId, ...b }));
  });
  post(`${AGENTS}/plan`, async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, agentRouteBodies.plan);
    return { entries: (await ask(s, 'agents.plan', { projectId, ...b })).entries };
  });
  read(`${AGENTS}/usage`, async (s, c) => ({ people: (await ask(s, 'agents.usage', { projectId: projectOf(c) })).people }));
  read(RUNS, async (s, c) => {
    const mine = c.req.query('mine'), after = c.req.query('after') || undefined, rawLimit = c.req.query('limit');
    if (mine !== undefined && mine !== '' && mine !== '1' && mine !== '0') throw new AgentRouteError('mine is 1 or 0.', 'BAD_REQUEST', 400);
    if (after !== undefined && !/^p[0-9]{1,15}$/.test(after)) throw new AgentRouteError('after is a page position this route gave.', 'BAD_REQUEST', 400);
    let lim: number | undefined;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > AGENT_LIMITS.pageItems) throw new AgentRouteError(`limit is a whole number from 1 to ${AGENT_LIMITS.pageItems}.`, 'BAD_REQUEST', 400);
      lim = Number(rawLimit);
    }
    const r = await ask(s, 'agents.runs', { projectId: projectOf(c), ...(mine === '1' ? { mine: true } : {}), ...(after ? { after } : {}), ...(lim ? { limit: lim } : {}) });
    return { runs: r.runs, next: r.next };
  });
  post(RUNS, async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, agentRouteBodies.assign);
    return changed(await ask(s, 'agents.assign', { projectId, ...b }));
  });
  read(`${RUNS}/:run`, async (s, c) => { const r = await ask(s, 'agents.run', { projectId: projectOf(c), runId: runOf(c) }); return { run: r.run, receipts: r.receipts }; });
  post(`${RUNS}/:run/cancel`, async (s, c) => { const projectId = projectOf(c), runId = runOf(c); const b = await body(c, agentRouteBodies.change); return changed(await ask(s, 'agents.cancel', { projectId, runId, ...b })); });
  post(`${RUNS}/:run/retry`, async (s, c) => { const projectId = projectOf(c), runId = runOf(c); const b = await body(c, agentRouteBodies.change); return changed(await ask(s, 'agents.retry', { projectId, runId, ...b })); });
}

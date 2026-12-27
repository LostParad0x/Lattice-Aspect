import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError } from '../../../shared/collab/ipc.js';
import { WAKE_BODY_MAX, wakeRouteBodies } from '../../../shared/collab/wake.js';
import type { CollabService } from '../service.js';
import { RoomWake, WakeRefusal } from './service.js';

/**
 * Room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md), registered by the collaboration module beside the agents' routes,
 * only while the module is on (off, each answers 404 MODULE_OFF from the module registry):
 *
 *   GET  /api/collab/projects/:id/wake          this PC's offered agents, who can wake each, the limits, the last hour, the record
 *   POST /api/collab/projects/:id/wake/agents   one agent: whether members' messages wake it (with the grant), whether Studio results do
 *   POST /api/collab/projects/:id/wake/pause    one press: wake-ups in this project stop, or start again
 *
 * Reads need the page key, as every read. Every POST needs the page key (checked before any route runs), this start's
 * approval token and the app's Origin, checked before the body is read; no body above WAKE_BODY_MAX is read (413).
 *
 * The remote door: reading, and pausing (it stops work and widens nothing). Resuming and every agent switch answer 403
 * through the door: they let another person's message start work on this PC.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Choosing what may wake your agents, and resuming wake-ups, happen only in Lattice Aspect on the PC. Pausing works from here.';
const WAKE = '/collab/projects/:id/wake';

const attached = new WeakMap<CollabService, RoomWake>();

/** The service's one RoomWake, following the engine's room events from the module's start until the module stops. */
export function attachWake(ctx: AppContext): RoomWake | undefined {
  const s = ctx.collab;
  if (!s) return undefined;
  const known = attached.get(s);
  if (known) return known;
  const wake = new RoomWake({
    dataDir: ctx.config.dataDir,
    engine: {
      request: (op, b) => s.supervisor.request(op, b),
      onEvent: (fn) => { const off = [s.supervisor.on('room-agent-mention', fn), s.supervisor.on('room-change', fn)]; return () => { for (const o of off) o(); }; },
    },
    agent: (localAgentId) => {
      const managed = ctx.agents?.managed;
      if (!managed) return null;
      try {
        const a = managed.get(localAgentId);
        // only its own id names it, never a key; an archived agent and a conversation made for a shared run are not offered
        return a.id === localAgentId && !a.archivedAt && !a.key.startsWith('shared-run:') ? { provider: a.provider, config: a.config } : null;
      } catch { return null; }
    },
    event: (e) => {
      const local = s.table.get(e.projectId)?.localProjectId ?? null;
      ctx.store.appendEvent({ type: e.type, entityType: 'project', entityId: local ?? e.projectId, ...(local ? { projectId: local } : {}), actor: { kind: 'system', name: 'Shared projects' }, summary: e.summary, payload: e.payload });
    },
    changed: (projectId) => s.feed.change('project', projectId),
    log: (line) => { try { process.stderr.write(`${line}\n`); } catch { /* nowhere to say it */ } },
  }).attach();
  attached.set(s, wake);
  s.onStop(() => wake.detach());
  return wake;
}

function answer(c: Context, error: unknown) {
  if (error instanceof WakeRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again.', code: 'ENGINE_TIMEOUT' }, 504);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const projectOf = (c: Context): string => {
  const v = c.req.param('id') ?? '';
  if (!SHARED_PROJECT_ID_RE.test(v)) throw new WakeRefusal('That is not a shared project\'s id.', 'BAD_REQUEST', 400);
  return v;
};

export function registerWakeRoutes(api: Hono, ctx: AppContext): void {
  const wake = (): RoomWake => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    return attachWake(ctx)!;
  };
  const limit = bodyLimit({ maxSize: WAKE_BODY_MAX, onError: (c) => c.json({ error: `A wake-up request is at most ${WAKE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const post = (path: string, fn: (w: RoomWake, c: Context) => Promise<unknown>) => {
    api.post(path, limit, async (c) => {
      try {
        const w = wake();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        return c.json(await fn(w, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  api.get(WAKE, async (c) => { try { return c.json(await wake().view(projectOf(c))); } catch (error) { return answer(c, error); } });
  post(`${WAKE}/agents`, async (w, c) => {
    if (c.get('listener')?.door) throw coded(DOOR_TEXT, 'FORBIDDEN');
    const projectId = projectOf(c);
    const b = await body(c, wakeRouteBodies.agent);
    return w.setAgent(projectId, b.localAgentId, { ...(b.members !== undefined ? { members: b.members } : {}), ...(b.studio !== undefined ? { studio: b.studio } : {}) });
  });
  post(`${WAKE}/pause`, async (w, c) => {
    const projectId = projectOf(c);
    const b = await body(c, wakeRouteBodies.pause);
    // through the door only the stop: resuming lets other people's messages start work here again
    if (c.get('listener')?.door && !b.paused) throw coded(DOOR_TEXT, 'FORBIDDEN');
    return w.setPaused(projectId, b.paused);
  });
}

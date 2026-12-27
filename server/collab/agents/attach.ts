import path from 'node:path';
import type { AppContext } from '../../app.js';
import type { HostTool } from '../../agents/managed/host-tools.js';
import { isInside } from '../../lib/paths.js';
import type { CollabEvent } from '../../../shared/collab/ipc.js';
import type { CollabService } from '../service.js';
import { SharedRunCoordinator, type CoordinatorEngine } from './coordinator.js';
import { AppSharedRunScheduler } from './scheduler.js';
import { sharedProjectHostTools, type SharedRunFolders } from './tools.js';

/**
 * The service side of shared runs, attached when the collaboration module starts (package 5B; module.ts) and stopped
 * with it (CollabService.stop): 5A's coordination adapter, driving the scheduler side (scheduler.ts) over the app's own
 * RoomService and managed conversations, and the engine's events and ops through the module's own supervisor. While the
 * module is off nothing of this exists: no adapter, no engine, and a conversation made for a shared run earlier gets no
 * tool of the app's (sharedRunToolsFor).
 *
 * It starts an agent only for a run the engine says may start: one of this device's own agents, offered by its owner to
 * that project, accepted by the host and claimed here (the claim checks the requester's access again), under that agent's
 * own configured policy. Nothing here lets a role, a message or another member start or widen anything.
 */

interface Attached { scheduler: AppSharedRunScheduler; coordinator: SharedRunCoordinator; engine: CoordinatorEngine }
const attached = new WeakMap<CollabService, Attached>();

export function attachSharedRuns(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  const engine: CoordinatorEngine = {
    request: (op, body) => s.supervisor.request(op, body),
    onEvent: (fn: (e: CollabEvent) => void) => {
      const off = [s.supervisor.on('agent-run-ready', fn), s.supervisor.on('agent-run-cancel', fn)];
      return () => { for (const o of off) o(); };
    },
  };
  const log = (line: string) => { try { process.stderr.write(`${line}\n`); } catch { /* nowhere to say it */ } };
  const scheduler = new AppSharedRunScheduler({
    rooms: () => ctx.rooms,
    managed: () => ctx.agents.managed,
    localProject: (projectId) => {
      const local = s.table.get(projectId)?.localProjectId;
      const p = local ? ctx.store.state.projects.find((x) => x.id === local && !x.archived && x.rootPath) : undefined;
      return p ? { id: p.id, name: p.name } : null;
    },
    paused: () => ctx.pause?.holding(),
    engine,
    log,
  });
  const coordinator = new SharedRunCoordinator(engine, scheduler, { log }).attach();
  attached.set(s, { scheduler, coordinator, engine });
  s.onStop(() => { coordinator.detach(); scheduler.stopAll(); });
}

/**
 * turnTools' shared-run provider (app.ts): the project tools of a conversation made for a shared run, [] for such a
 * conversation whose run is not running here (or while the module is off), undefined for any other conversation.
 */
export function sharedRunToolsFor(ctx: AppContext, sessionId: string): HostTool[] | undefined {
  const a = ctx.collab ? attached.get(ctx.collab) : undefined;
  if (!a) {
    let shared = false;
    try { shared = !!ctx.rooms?.sharedRunOf({ sessionId }); } catch { shared = false; }
    return shared ? [] : undefined;
  }
  return sharedProjectHostTools(a.scheduler, a.engine, sessionId, runFolders(ctx));
}

/**
 * Package W1: a shared run's own folder on this PC: its conversation's folder, when that is inside the folder of the local
 * project attached to the shared project (the scheduler makes the conversation there). Anything else is no folder at all.
 */
export function runFolders(ctx: AppContext): SharedRunFolders {
  return {
    folderOf(sessionId, projectId) {
      const s = ctx.collab, managed = ctx.agents?.managed;
      if (!s || !managed) return null;
      const localId = s.table.get(projectId)?.localProjectId;
      const project = localId ? ctx.store.state.projects.find((p) => p.id === localId && !p.archived) : undefined;
      if (!project?.rootPath || !path.isAbsolute(project.rootPath)) return null;
      let cwd: string;
      try { const session = managed.get(sessionId); if (session.id !== sessionId) return null; cwd = session.cwd; } catch { return null; }
      return cwd && path.isAbsolute(cwd) && isInside(project.rootPath, cwd) ? cwd : null;
    },
  };
}

/** For tests and diagnostics: the scheduler side attached to this service, if any. */
export function sharedRunsOf(s: CollabService): { scheduler: AppSharedRunScheduler; coordinator: SharedRunCoordinator } | undefined {
  const a = attached.get(s);
  return a ? { scheduler: a.scheduler, coordinator: a.coordinator } : undefined;
}

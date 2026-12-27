import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { DeviceId, PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import type { EngineRegistrar, OpCall } from '../engine/host.js';
import type { HostSession, ReplicaSession } from '../session/index.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * What the lifecycle's engine service (engine.ts, package 7B) reads of the engine binding (package 2D), and the few
 * things it asks of it, each through the binding's own path with its own checks: submitting a command (keyed, so a retry
 * makes nothing new), leaving a project (it stops syncing and is not reopened at start), and forgetting one (the store's
 * `destroy`, never a folder deleted; a hosted project others hold is refused there). Handed over at boot by one line in
 * the binding's `register`, keyed by the engine host both register with, as the room's port is (room/port.ts).
 */

export interface LifecycleProject {
  projectId: SharedProjectId;
  role: 'host' | 'replica';
  store: ProjectStore;
  host: HostSession | null;
  replica: ReplicaSession | null;
}

export interface LifecycleBindingPort {
  /** `<data folder>/collab`, or null when the engine was given no data folder. */
  readonly root: string | null;
  /** This device's person and device while an identity is held. */
  local(): { personId: PersonId; deviceId: DeviceId } | null;
  /** The projects open now. */
  projects(): LifecycleProject[];
  /** The binding's project.submit, with its request keys, deadlines and refusals. */
  submit(body: CollabBody<'project.submit'>, call: OpCall): Promise<CollabResult<'project.submit'>>;
  /** The binding's project.leave. */
  leave(projectId: SharedProjectId, call: OpCall): Promise<CollabResult<'project.leave'>>;
  /** The binding's project.forget. */
  forget(body: CollabBody<'project.forget'>, call: OpCall): Promise<CollabResult<'project.forget'>>;
  /** The binding's project.status. */
  status(projectId: SharedProjectId): Promise<CollabResult<'project.status'>>;
  /** Package 7C: Move hosting to a device (the hosting layer's planned move: preflight, barrier, transfer, fence). */
  moveHosting?(projectId: SharedProjectId, to: DeviceId, call: OpCall): Promise<{ ok: boolean; code: string | null; detail: string | null; moveId: string | null }>;
}

const ports = new WeakMap<EngineRegistrar, LifecycleBindingPort>();

/** Called by the binding in its `register`. */
export function bindLifecyclePort(engine: EngineRegistrar, port: LifecycleBindingPort): void {
  ports.set(engine, port);
}

export function lifecyclePortOf(engine: EngineRegistrar): LifecycleBindingPort | null {
  return ports.get(engine) ?? null;
}

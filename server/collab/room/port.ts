import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { DeviceId, PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import type { EngineRegistrar, OpCall } from '../engine/host.js';
import type { HostSession, ReplicaSession } from '../session/index.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * What the room's engine service (engine.ts) reads of the engine binding (package 2D), and the one thing it asks of it:
 * submitting a command through the binding's own keyed submit, so a request key means one command and a retry after a
 * lost answer makes nothing new. The binding hands this over at boot (one line in its `register`), keyed by the engine
 * host both services register with, so two in-process engines in a test each pair with their own binding and nothing
 * here is a process-wide singleton.
 *
 * Reading only: the room service never changes a session, a store's own tables or the binding's state, and it never
 * holds a project after the binding closes it (each call to `projects()` is the binding's current list).
 */

export interface RoomProject {
  projectId: SharedProjectId;
  role: 'host' | 'replica';
  /** This device's person and device, as the binding holds the identity. */
  personId: PersonId;
  deviceId: DeviceId;
  store: ProjectStore;
  /** The host's session (its log and state), or null on a replica. */
  host: HostSession | null;
  /** The replica's session (its copy, its outbox, its presence), or null on the host. */
  replica: ReplicaSession | null;
}

export interface RoomBindingPort {
  /** The projects open now, with an identity held; empty when the engine has none. */
  projects(): RoomProject[];
  /** The binding's project.submit, with its request keys, deadlines and refusals. */
  submit(body: CollabBody<'project.submit'>, call: OpCall): Promise<CollabResult<'project.submit'>>;
}

const ports = new WeakMap<EngineRegistrar, RoomBindingPort>();

/** Called by the binding in its `register`: its port for the engine host it registers with. */
export function bindRoomPort(engine: EngineRegistrar, port: RoomBindingPort): void {
  ports.set(engine, port);
}

/** The binding's port on this engine host, once the binding registered (it is earlier in ENGINE_SERVICES). */
export function roomPortOf(engine: EngineRegistrar): RoomBindingPort | null {
  return ports.get(engine) ?? null;
}

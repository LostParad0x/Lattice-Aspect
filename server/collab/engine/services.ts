import type { EngineServiceFactory } from './host.js';
import { storeService } from '../store/engine-service.js';
import { bindingService } from './binding-service.js';
import { documentsService } from '../documents/entry.js';
import { roomService } from '../room/engine.js';
import { knowledgeService } from '../knowledge/engine.js';
import { agentsService } from '../agents/engine.js';
import { sourceService } from '../source/engine.js';
import { shareService } from '../share/engine.js';
import { lifecycleService } from '../lifecycle/engine.js';
import { workService } from '../work/engine.js';
import { callService } from '../call/engine.js';

/**
 * The engine's services, in start order (package 1B: none yet). A later package adds one line here for its service (the
 * store, the network node, the documents), declares its ops in shared/collab/ipc.ts and registers their handlers in its
 * service's `register` (server/collab/engine/host.ts, EngineService). main.ts is never edited for that.
 */
export const ENGINE_SERVICES: readonly EngineServiceFactory[] = [
  // package 1C: each shared project's database and blob store (server/collab/store/)
  () => storeService(),
  // package 2D: the peer node, the gate and the sessions of every shared project (server/collab/engine/binding-service.ts)
  () => bindingService(),
  // package 4C: each shared project's live documents, the docs channel and the disk bridge (server/collab/documents/)
  () => documentsService(),
  // package 3B: the shared room's records, read back from the binding's open projects (server/collab/room/engine.ts)
  () => roomService(),
  // package 3D: the shared knowledge set, its search index and the decision log (server/collab/knowledge/engine.ts)
  () => knowledgeService(),
  // package 5A: offered agents' terms and runs, and the executor's claims and receipts (server/collab/agents/engine.ts)
  () => agentsService(),
  // package 4D: source proposals, review and integration, and their content on the blobs channel (server/collab/source/engine.ts)
  () => sourceService(),
  // package 6B: offered terminals and previews on the tunnel lane (server/collab/share/engine.ts)
  () => shareService(),
  // package 7B: lifecycle, administration, backup, export and retention, through the binding's port (server/collab/lifecycle/engine.ts)
  () => lifecycleService(),
  // package 3C: artifacts (and their bytes on the blobs channel), shared issues and evidence (server/collab/work/engine.ts)
  () => workService(),
  // package 6A: the shared call's signalling on each project's call channel, and TURN credentials (server/collab/call/engine.ts)
  () => callService(),
];

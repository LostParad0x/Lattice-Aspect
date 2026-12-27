import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { collabPorts } from './projects/ports.js';
import { registerCollabRoutes } from './routes.js';
import { attachRoom } from './room/notify.js';
import { registerRoomRoutes } from './room/routes.js';
import { attachKnowledge, registerKnowledgeRoutes } from './knowledge/routes.js';
import { attachAgents, registerAgentRoutes } from './agents/routes.js';
import { attachSource, registerSourceRoutes } from './source/routes.js';
import { attachShares } from './share/notify.js';
import { attachCompute } from '../compute/attach.js';
import { registerShareRoutes } from './share/routes.js';
import { registerLifecycleRoutes } from './lifecycle/routes.js';
import { attachWork, registerWorkRoutes } from './work/routes.js';
import { attachSharedRuns } from './agents/attach.js';
import { registerCallRoutes } from './call/routes.js';
import { callSideOf } from './call/side.js';
import { attachDocuments } from './doc-routes/hub.js';
import { registerDocumentRoutes } from './doc-routes/routes.js';
import { registerHostingRoutes } from './hosting/routes.js';
import { attachWake, registerWakeRoutes } from './wake/routes.js';

/**
 * The collaboration module, Shared projects (2026-11-22; docs/collab/ARCHITECTURE.md decision 16, docs/MODULES.md). Off
 * until the owner turns it on, on any setup (optIn, shared/modules.ts). While it is off there is no engine process, its
 * routes say the module is off, and the page is offered nothing of it. While it is on, only the real service starts the
 * engine. Its stop is explicit, in server/start.ts, since modules have no stop hook: the service asks the engine to close
 * its projects, then stops it (package 2E).
 *
 * The identity service (package 1D, ctx.collab.identity) is deliberately not started here: turning the module on, or
 * starting the app with it on, reads no key, writes no file and makes no secret-store entry. An identity exists only
 * after the owner sets one up through its routes, and its keys are read the first time something asks for them (A01).
 * The start hands the service the parts of the app it reads (ports.ts) and nothing else; it shares, joins and listens on
 * nothing by itself.
 */
export const collaborationModule: ServerModule = {
  id: 'collaboration',
  routes(api, ctx) {
    registerCollabRoutes(api as unknown as Hono, ctx);
    registerRoomRoutes(api as unknown as Hono, ctx); // package 3B: the shared room (room/routes.ts)
    registerKnowledgeRoutes(api as unknown as Hono, ctx); // package 3D: shared knowledge and the decision log (knowledge/routes.ts)
    registerAgentRoutes(api as unknown as Hono, ctx); // package 5A: offered agents and their runs (agents/routes.ts)
    registerSourceRoutes(api as unknown as Hono, ctx); // package 4D: source proposals (source/routes.ts)
    registerShareRoutes(api as unknown as Hono, ctx); // package 6B: offered terminals and previews (share/routes.ts)
    registerLifecycleRoutes(api as unknown as Hono, ctx); // package 7B: lifecycle, administration, backup, export (lifecycle/routes.ts)
    registerWorkRoutes(api as unknown as Hono, ctx); // package 3C: artifacts, shared issues and evidence (work/routes.ts)
    registerCallRoutes(api as unknown as Hono, ctx); // package 6A: the shared call (call/routes.ts)
    registerDocumentRoutes(api as unknown as Hono, ctx); // package 4E: shared documents (doc-routes/routes.ts)
    registerHostingRoutes(api as unknown as Hono, ctx); // package 7A: hosting, moving hosting and recovery (hosting/routes.ts)
    registerWakeRoutes(api as unknown as Hono, ctx); // list 2: what may wake this PC's agents from the room (wake/routes.ts)
  },
  start(ctx, { real }) {
    // (package 6A's side reads no secret at start: only the engine's first heartbeat sends the settings, and the secret
    // store is opened only when a TURN server is named)
    ctx.collab?.attach(collabPorts(ctx));
    ctx.collab?.start({ real });
    attachRoom(ctx); // package 3B: the room's events become the live message and notices (room/notify.ts)
    attachKnowledge(ctx); // package 3D: knowledge changes become the live message (knowledge/routes.ts)
    attachShares(ctx); // package 6B: share events, input for offered terminals, letting go of them (share/notify.ts)
    attachCompute(ctx); // 2026-12-22: computers used between people (server/compute/attach.ts)
    attachSharedRuns(ctx); // package 5B: shared runs reach the app's scheduler, and stop with the module (agents/attach.ts)
    if (ctx.collab && real) callSideOf(ctx.collab, ctx.config.dataDir); // package 6A: the call's settings reach each engine run (call/side.ts)
    attachDocuments(ctx); // package 4E: document events become hints for open editors and the live message (doc-routes/hub.ts)
    attachSource(ctx); // package W1: source changes become the live message (source/routes.ts)
    attachWork(ctx); // package W1: artifact, shared issue and evidence changes become the live message (work/routes.ts)
    attachAgents(ctx); // package W1: offer and run changes become the live message (agents/routes.ts)
    attachWake(ctx); // list 2: a room message wakes the agents of this PC it concerns, by the owner's choices (wake/service.ts)
  },
};

import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerRemoteRoutes } from './routes.js';

/**
 * The Remote door module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md, docs/REMOTE-COMPANION.md): the second listener
 * Tailscale Serve forwards to, pairing and devices. The door's state is made through the registry (createContext,
 * modules.make), so with "modules": { "remote": false } remote.json is not read, the door never opens whatever its
 * own switch says (server/start.ts), its routes say the module is off and the page hides its settings and pairing
 * requests. Off on a new install. With the module on, the door itself stays off until its owner turns it on, as before.
 */
export const remoteModule: ServerModule = {
  id: 'remote',
  routes(api, ctx) {
    registerRemoteRoutes(api as unknown as Hono, ctx);
  },
};

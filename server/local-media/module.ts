import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerLocalMediaRoutes } from './routes.js';
import { attachStudioShare } from './share.js';
import { attachStudioCards } from './component.js';

/**
 * Image and video (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md, docs/MODULES.md): ComfyUI found in a folder the owner
 * adds, its launch profiles, Start and Stop, its health and the memory guard while it runs, and the Generate tab (cockpit plan
 * M3: workflows sent to a ComfyUI of ours, generate.ts), the Advanced Workflow Editor's one press (quick-start, the one start
 * both modes use) and Creative Studio (recipes and the gallery, studio.ts). The service (service.ts) is made through the
 * registry (createContext, modules.make). With "modules": { "local-media": false } its routes say the module is off,
 * nothing of data/local-media/ is read, no ComfyUI is started and the page offers no Image and video panel. Its start
 * follows the Studio's run ends for the per-project choice of sharing what you make (share.ts), which does nothing until
 * The owner turns that choice on. It also follows them for the Creative Studio result cards (component.ts) and, once, completes
 * every open card whose run ended while Lattice Aspect was not watching; that writes records and sends nothing.
 */
export const localMediaModule: ServerModule = {
  id: 'local-media',
  routes(api, ctx) {
    registerLocalMediaRoutes(api as unknown as Hono, ctx);
  },
  start(ctx) {
    attachStudioShare(ctx);
    attachStudioCards(ctx);
  },
};

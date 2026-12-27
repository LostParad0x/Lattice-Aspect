import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerLocalRoutes } from './routes.js';

/**
 * The Local models module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md, docs/LOCAL-MODELS.md): the model servers on this
 * PC, their Start and Stop, hardware and backend detection, launch profiles, the model manager, the catalog (cockpit plan
 * C1, 2026-11-21), a llama.cpp build's capabilities and devices (cockpit plan C2, 2026-11-21), Hugging Face as a model
 * source (cockpit plan C3, 2026-11-22), installing llama.cpp builds (cockpit plan C4, 2026-11-22), the owner's own catalog
 * files (cockpit plan C6, 2026-11-22), the one-click setup (2026-11-22) and the Local runtimes.
 * Launch profiles, the model manager, the engine installs and the one-click setup are made through the registry
 * (createContext, modules.make).
 * With "modules": { "local-models": false } its routes (hub/assess among them since 2026-11-24) say the module is off, the usage row asks no model server,
 * the managed service refuses a Local agent (createContext's runtimeOff) and a summary set to Local, and the page offers
 * Local nowhere. The Local adapters themselves are untouched.
 */
export const localModelsModule: ServerModule = {
  id: 'local-models',
  routes(api, ctx) {
    registerLocalRoutes(api as unknown as Hono, ctx);
  },
};

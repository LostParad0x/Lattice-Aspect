import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerVoiceRoutes } from './routes.js';

/**
 * The Voice module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md): GPT-Live calls, their transcript and the changes a
 * call asks for. Its service is made through the registry (createContext, modules.make), so with
 * "modules": { "voice": false } there is none: nothing is read from data/voice/ at start, no call can be made or
 * recovered, its routes say the module is off, the gateway's voice actions are told so, the remote door and the pause
 * step back from it, and the page offers no microphone, Voice panel or Voice settings.
 */
export const voiceModule: ServerModule = {
  id: 'voice',
  routes(api, ctx) {
    registerVoiceRoutes(api as unknown as Hono, ctx);
  },
};

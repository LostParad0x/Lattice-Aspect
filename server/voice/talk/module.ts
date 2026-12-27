import type { Hono } from 'hono';
import type { ServerModule } from '../../modules/registry.js';
import { registerTalkRoutes } from './talk-api.js';

/**
 * The Voice talk module (2026-11-17; qa/voice-proof/BUILD-PLAN.md, docs/MODULES.md): a second way to hold a voice call,
 * with speech heard on this PC, a Codex or Claude agent as the brain and a speech engine the owner chooses. It needs the
 * Voice module and is off until turned on (optIn, shared/modules.ts). Because it owns only stateless routes and no
 * background workers, Voice setup can turn it on live without a restart (`liveEnable: true`). While it is off its routes
 * answer 404 MODULE_OFF and every call is held on GPT-Live.
 */
export const voiceTalkModule: ServerModule = {
  id: 'voice-talk',
  liveEnable: true,
  routes(api, ctx) {
    registerTalkRoutes(api as unknown as Hono, ctx);
  },
};

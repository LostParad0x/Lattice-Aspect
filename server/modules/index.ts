import { activityModule } from '../activity/module.js';
import { canvasModule } from '../canvas/module.js';
import { graphModule } from '../graph/module.js';
import { newsModule } from '../home/news-module.js';
import { localModelsModule } from '../local/module.js';
import { localMediaModule } from '../local-media/module.js';
import { notificationsModule } from '../notifications/module.js';
import { mcpGatewayModule } from '../platform/mcp-module.js';
import { remoteModule } from '../remote/module.js';
import { voiceModule } from '../voice/module.js';
import { voiceTalkModule } from '../voice/talk/module.js';
import { issuesModule } from '../issues/module.js';
import { collaborationModule } from '../collab/module.js';
import type { ServerModule } from './registry.js';

/**
 * Every optional module's service side (upgrade plan 1.10 and 5.2, 2026-11-10 and 11; shared/modules.ts lists them).
 * Previews has none: it is drawn by the page alone, and the service only lets its files be larger while it is on
 * (files/service.ts). The services a module owns that the core holds are made in createContext through modules.make.
 */
export const SERVER_MODULES: readonly ServerModule[] = [graphModule, newsModule, voiceModule, voiceTalkModule, remoteModule, canvasModule, localModelsModule, localMediaModule, mcpGatewayModule, notificationsModule, activityModule, issuesModule, collaborationModule];

export { ModuleRegistry, type ModuleApi, type ModuleStartOptions, type ServerModule } from './registry.js';

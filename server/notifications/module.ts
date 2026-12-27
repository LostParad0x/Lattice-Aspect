import type { Hono } from 'hono';
import type { ServerModule } from '../modules/registry.js';
import { registerNotificationRoutes } from './routes.js';

/**
 * The Notifications module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md, docs/NOTIFICATIONS.md): Windows notifications
 * and task reminders. The center is made through the registry (createContext, modules.make), so with
 * "modules": { "notifications": false } there is none: its 15-second check never starts (server/start.ts), its routes
 * say the module is off and the desktop app stops asking. Which conversations have been seen (the core's ctx.seen) is
 * kept either way, and the usage history is still recorded on a timer of the core's own.
 */
export const notificationsModule: ServerModule = {
  id: 'notifications',
  routes(api, ctx) {
    registerNotificationRoutes(api as unknown as Hono, ctx);
  },
};

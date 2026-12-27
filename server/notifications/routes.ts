import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import type { NotificationCenter } from './center.js';

/**
 * Windows notifications (2026-10-27; docs/NOTIFICATIONS.md). The page reads and changes the settings and asks for a
 * test; the desktop app collects what is waiting and says what it handled. Collecting and handling are refused through
 * the remote door: only the desktop app on the PC shows Windows notifications.
 */
const settingsPatch = z.object({ needs: z.boolean(), replies: z.boolean(), reminders: z.boolean(), health: z.boolean(), whenFocused: z.boolean() }).partial().strict();
const handledSchema = z.object({ ids: z.array(z.string().regex(/^ntc_[a-f0-9]{16}$/)).max(100) });

export function registerNotificationRoutes(api: Hono, ctx: AppContext): void {
  // the Notifications module's routes (upgrade plan 5.2, notifications/module.ts): registered only while it is on; the
  // center is read at each request, so registering them touches nothing (the registry also runs this to note the paths)
  const notifications = (): NotificationCenter => { if (!ctx.notifications) throw coded('Notifications aren’t running.', 'UNAVAILABLE'); return ctx.notifications; };
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json((await fn(c)) ?? { ok: true });
    } catch (err) {
      return fail(c, err);
    }
  };
  const onThisPc = (c: Context) => {
    if (c.get('listener')?.door) throw coded('Only the desktop app on the PC collects notifications.', 'FORBIDDEN');
  };

  api.get('/notifications', wrap(() => notifications().status()));
  api.patch('/notifications/settings', wrap(async (c) => notifications().update(await body(c, settingsPatch))));
  api.post('/notifications/test', wrap(() => ({ notice: notifications().test() })));
  api.get('/notifications/pending', wrap((c) => (onThisPc(c), notifications().pending())));
  api.post('/notifications/handled', wrap(async (c) => {
    onThisPc(c);
    return { removed: notifications().handled((await body(c, handledSchema)).ids) };
  }));
}

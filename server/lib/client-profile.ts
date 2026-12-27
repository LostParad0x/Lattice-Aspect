import type { Context } from 'hono';
import type { AppContext } from '../app.js';
import type { ClientProfile } from '../../shared/workspaces.js';
import { desktopCookieName } from '../../shared/windows.js';
import { sameKey } from './page-key.js';

/**
 * Which client a request comes from (2026-11-06, Herdr H4; shared/workspaces.ts `ClientProfile`), decided here and never
 * from anything the page sends: through the remote door, the paired device its cookie named (app.ts set it before any
 * route ran); on the local listener, the desktop window when it holds the shell's own cookie (desktop/main.ts sets it
 * beside the page key's, with the same key); anything else is a tab. An older desktop shell sets no such cookie, so until
 * it is rebuilt its Electron user agent counts too; a browser tab says neither.
 */
export function clientProfileOf(c: Context, ctx: AppContext): ClientProfile {
  const listener = c.get('listener');
  if (listener?.door) return listener.device ? `door:${listener.device.id}` : 'tab';
  const name = desktopCookieName(ctx.config.port);
  for (const part of (c.req.header('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    // the desktop window's cookie holds this start's page credential (review of claude/upgrade-sec-reads, finding 3); an
    // older shell's, the page key
    if (i > 0 && part.slice(0, i).trim() === name && (sameKey(part.slice(i + 1).trim(), ctx.page.session) || sameKey(part.slice(i + 1).trim(), ctx.page.key))) return 'desktop';
  }
  return / Electron\/\d/.test(c.req.header('user-agent') ?? '') ? 'desktop' : 'tab';
}

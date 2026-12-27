import type { AppContext } from '../app.js';
import { configuredEndpoints, localServers } from './routes.js';
import { sameCard, type CardCheck, type CardHolder } from '../../shared/local-cards.js';

/**
 * One card tag across every server the app starts (cockpit plan M1, 2026-11-22; shared/local-cards.ts): before a ComfyUI
 * profile, a launch profile or a configured endpoint with a card label starts, it asks who else holds that card now. Each
 * source is read through ctx at the moment of asking, so a replaced service (a test's) is the one asked:
 *   - ComfyUI profiles (Image and video module) and launch profiles (Local models module) holding it while theirs is
 *     starting, running or stopping;
 *   - configured endpoints (their gpu, data/config.json) starting here or answering their health path, only while the Local
 *     models module is on (off, no model server is checked). An endpoint asking checks the other endpoints itself
 *     (local/servers.ts), so they are not asked twice.
 */
export function cardTags(ctx: AppContext): CardCheck {
  return async (card, asker) => {
    const other = (holders: CardHolder[]) => holders.find(h => !(h.kind === asker.kind && h.id === asker.id));
    const held = other(ctx.localMedia?.cardHolders(card) ?? []) ?? other(ctx.localProfiles?.cardHolders(card) ?? []);
    if (held) return held;
    if (asker.kind === 'endpoint' || !ctx.modules.on('local-models')) return undefined;
    return other(await localServers(ctx).cardHolders(card));
  };
}

/** The card labels model servers use now (configured endpoints' gpu, launch profiles' card), for the ComfyUI form to offer. */
export function knownCardLabels(ctx: AppContext): string[] {
  if (!ctx.modules.on('local-models')) return [];
  const out: string[] = [];
  for (const c of [...configuredEndpoints(ctx).map(e => e.gpu ?? ''), ...(ctx.localProfiles?.report().profiles.map(v => v.profile.card ?? '') ?? [])]) if (c.trim() && !out.some(o => sameCard(o, c))) out.push(c.trim());
  return out;
}

import type { ClientExpiry } from '../mcp-gateway/status.js';
import type { HealthFinding } from './service.js';

/**
 * A gateway client key's expiry, for the health list and its warnings (upgrade plan 1.7, 2026-11-10). A key lasts at most
 * 720 hours and nothing used to say so before it lapsed, which is how outside agents have found themselves cut off.
 *
 * All this reads is what the gateway publishes about its own clients (mcp-gateway/status.ts): an id and an expiry time
 * each. The registry itself, which holds the token hashes, is never opened by the service, and nothing here has a hash,
 * a token or a file to name.
 *
 * A key is fine until a week before it lapses; a warning from then on; failing once it has lapsed, for a week; after
 * that it counts as retired (a key its owner let lapse on purpose should not stay red for good; revoking it removes it).
 * Three notifications at the most per key and expiry: a week before, a day before, and once it has lapsed. Each is keyed
 * by the id, the expiry and the stage, so it is said once, and a rotated key (a new expiry) is warned about afresh.
 */
const HOUR = 3_600_000, DAY = 24 * HOUR;
export const KEY_WEEK_MS = 7 * DAY;
export const KEY_DAY_MS = DAY;
/** How long a lapsed key stays a failure before it counts as retired. */
export const KEY_RETIRED_MS = 7 * DAY;

export type KeyStage = 'week' | 'day' | 'lapsed';

/** Which warning a key is due now: none more than a week out or once it is retired; else the nearest stage it has reached. */
export function keyStage(expiresAt: string, now: number): KeyStage | undefined {
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left > KEY_WEEK_MS || left < -KEY_RETIRED_MS) return undefined;
  return left <= 0 ? 'lapsed' : left <= KEY_DAY_MS ? 'day' : 'week';
}

/** The date alone, as the PC's clock has it: 2026-11-26. */
export function dateOnly(iso: string): string {
  const d = new Date(iso), two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function span(ms: number): string {
  const h = Math.abs(ms) / HOUR;
  return h < 1 ? 'under an hour' : h < 48 ? `${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}` : `${Math.round(h / 24)} days`;
}

/**
 * What to do about a key. Nova's id is its sender name for send_message and team lead rights, so its key is rotated in
 * place by the owner's own script (scripts/rotate-nova-key.mjs: the id stays, the hash and expiry change, the old key
 * stops at once, and the new key goes to a file beside the registry for the owner to paste into Grok). Any other id is
 * rotated in place with the gateway's owner utility, or revoked when it is no longer used.
 */
export function keyFix(id: string): string {
  return id === 'nova'
    ? 'Run “node scripts/rotate-nova-key.mjs” in the Lattice Aspect folder, then paste the new key into Grok’s connector as it tells you. The name stays nova, and the old key stops working straight away.'
    : `Rotate its key in Connections, or revoke it there if ${id} isn’t used any more.`;
}

/** One row per client, soonest to lapse first. */
export function keyFindings(clients: readonly ClientExpiry[], now: number): HealthFinding[] {
  return [...clients].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt)).map((c): HealthFinding => {
    const left = Date.parse(c.expiresAt) - now, on = dateOnly(c.expiresAt), stage = keyStage(c.expiresAt, now), title = `Gateway key: ${c.id}`, part = c.id;
    if (left > 0 && !stage) return { part, title, state: 'ok', sentence: `The key of “${c.id}” expires on ${on}, in ${span(left)}.` };
    if (left > 0) return { part, title, state: 'warning', sentence: `The key of “${c.id}” expires on ${on}, in ${span(left)}. After that, the gateway won’t accept it.`, fix: keyFix(c.id) };
    if (stage === 'lapsed') return { part, title, state: 'failing', sentence: `The key of “${c.id}” expired on ${on}, ${span(left)} ago, so the gateway no longer accepts it.`, fix: keyFix(c.id) };
    return { part, title, state: 'ok', sentence: `The key of “${c.id}” expired on ${on} and hasn’t been replaced, so it counts as retired. Revoke it to remove it from this list.` };
  });
}

export interface KeyNotice { key: string; title: string; body: string }

/** The notification each key is due now, if any: the client's id and the date only, with what to do. */
export function keyNotices(clients: readonly ClientExpiry[], now: number): KeyNotice[] {
  return clients.flatMap((c): KeyNotice[] => {
    const stage = keyStage(c.expiresAt, now);
    if (!stage) return [];
    const on = dateOnly(c.expiresAt);
    const title = stage === 'lapsed' ? `Gateway key “${c.id}” expired on ${on}` : `Gateway key “${c.id}” expires on ${on} (${stage === 'day' ? 'within a day' : 'within a week'})`;
    return [{ key: `health:key:${c.id}:${c.expiresAt}:${stage}`, title, body: keyFix(c.id) }];
  });
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { TurnOffer } from '../../../shared/collab/call.js';

/**
 * Short-lived TURN credentials in coturn's shared-secret scheme (coturn's `use-auth-secret` with `static-auth-secret`,
 * the TURN REST API draft it implements; the relay service's src/turn.ts issues the same for relay grants). The username
 * is `<expiry unix seconds>:<user>` and the password is the base64 HMAC-SHA-1 of the username keyed with the shared
 * secret. coturn recomputes the HMAC and refuses a username whose expiry has passed, so nothing is told to coturn per
 * credential, and the secret itself never leaves the device that holds it (the app's secret store, then the engine's
 * memory). A peer receives only the username, the password and the expiry. SHA-1 is coturn's defined scheme.
 *
 * Once issued, a credential works until its expiry: coturn cannot be told to drop one earlier. So credentials are short
 * (CALL_LIMITS: 60 s to an hour, ten minutes by default) and are issued again for every call setup, never cached across a
 * change of membership: a member removed from the project gets no new credential, and the one they hold stops working
 * within the configured lifetime.
 */

/** The user part of a username: a stable tag for one device in one project, so coturn's per-user quota counts per device. */
export function turnUserTag(projectId: string, deviceId: string): string {
  return createHash('sha256').update(`lattice-call-turn\0${projectId}\0${deviceId}`).digest('hex').slice(0, 24);
}

export function turnCredential(secret: string, expiresAtSeconds: number, user: string): { username: string; credential: string } {
  const username = `${expiresAtSeconds}:${user}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

/** One credential for `user`, lasting `ttlSeconds` from `nowMs`. */
export function issueTurn(opts: { secret: string; urls: readonly string[]; ttlSeconds: number; user: string; nowMs: number }): TurnOffer {
  const expires = Math.floor(opts.nowMs / 1000) + opts.ttlSeconds;
  const { username, credential } = turnCredential(opts.secret, expires, opts.user);
  return { urls: [...opts.urls], username, credential, expiresAt: expires * 1000 };
}

/**
 * What coturn does with a credential under `use-auth-secret`: the username's leading number is its expiry in unix seconds,
 * refused once passed; the password must be the HMAC of the whole username under the secret. Used by the tests to check
 * that issued credentials are the scheme exactly, and that they expire.
 */
export function coturnAccepts(secret: string, username: string, credential: string, nowMs: number): 'ok' | 'expired' | 'bad-password' | 'bad-username' {
  const m = /^(\d{1,12}):(.+)$/.exec(username);
  if (!m) return 'bad-username';
  const want = Buffer.from(createHmac('sha1', secret).update(username).digest('base64'));
  const got = Buffer.from(credential);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return 'bad-password';
  if (Number(m[1]) * 1000 <= nowMs) return 'expired';
  return 'ok';
}

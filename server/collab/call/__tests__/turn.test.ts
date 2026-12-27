import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { coturnAccepts, issueTurn, turnCredential, turnUserTag } from '../turn.js';

/**
 * TURN credentials in coturn's shared-secret scheme (package 6A): the username is `<expiry>:<user>`, the password the base64
 * HMAC-SHA-1 of the username under the shared secret; coturn refuses a username whose expiry has passed. Checked against an
 * HMAC computed here independently, with a fixed clock. Caps: none needed (no process, network or file).
 */

const SECRET = 'a-turn-shared-secret-of-some-length';

describe('TURN credentials (coturn use-auth-secret)', () => {
  it('are the scheme exactly: an expiring username and the HMAC-SHA-1 of it under the secret', () => {
    const now = Date.UTC(2026, 10, 22, 12, 0, 0);
    const offer = issueTurn({ secret: SECRET, urls: ['turn:relay.example.org:3478'], ttlSeconds: 600, user: 'u1', nowMs: now });
    expect(offer.username).toBe(`${now / 1000 + 600}:u1`);
    expect(offer.credential).toBe(createHmac('sha1', SECRET).update(offer.username).digest('base64'));
    expect(offer.expiresAt).toBe(now + 600_000);
    expect(offer.urls).toEqual(['turn:relay.example.org:3478']);
    expect(coturnAccepts(SECRET, offer.username, offer.credential, now)).toBe('ok');
  });

  it('expire: refused once the expiry in the username has passed, and never accepted under another secret or a changed name', () => {
    const now = 1_800_000_000_000;
    const offer = issueTurn({ secret: SECRET, urls: ['turn:relay.example.org:3478'], ttlSeconds: 60, user: 'u2', nowMs: now });
    expect(coturnAccepts(SECRET, offer.username, offer.credential, now + 59_000)).toBe('ok');
    expect(coturnAccepts(SECRET, offer.username, offer.credential, now + 60_000)).toBe('expired');
    expect(coturnAccepts('another-secret-of-some-length!!', offer.username, offer.credential, now)).toBe('bad-password');
    // a holder who moves the expiry forward breaks the password
    const later = `${now / 1000 + 86_400}:u2`;
    expect(coturnAccepts(SECRET, later, offer.credential, now)).toBe('bad-password');
    expect(coturnAccepts(SECRET, 'no-expiry', offer.credential, now)).toBe('bad-username');
  });

  it('name each device in a project by a tag that says nothing of the device or the project', () => {
    const a = turnUserTag('sp_' + 'a'.repeat(32), '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo');
    const b = turnUserTag('sp_' + 'b'.repeat(32), '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo');
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(a).not.toBe(b);
    expect(turnCredential(SECRET, 1, a).username).toBe(`1:${a}`);
  });
});

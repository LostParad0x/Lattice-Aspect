import { describe, expect, it } from 'vitest';
import { invitationCode, parseInvitationText } from '../../session/invitation.js';
import { decodeInvitation, invitationCodeAsync, readInvitationText } from '../invitation-read.js';
import { invitationFor } from './standin.js';

/**
 * The service's asynchronous invitation reader (projects/invitation-read.ts; the first review, item D) against package
 * 2C's synchronous one: the same code for the same fields, the same answer for the same text, so the derivation's
 * parameters repeated there can never drift from 2C's without this failing.
 *
 * Caps: no process, no network, no file; a handful of 32 MiB derivations on Node's worker pool.
 */

describe('the async invitation reader matches package 2C\'s', () => {
  it('derives the same comparison code and gives the same answer for valid, changed, far-off, foreign and versioned texts', async () => {
    const now = Date.now();
    const a = invitationFor({ label: 'Parity' }), b = invitationFor({ lifetimeMs: 60_000, now: now - 20 * 60_000 });
    for (const inv of [a, b]) expect(await invitationCodeAsync(inv.payload)).toBe(invitationCode(inv.payload));
    const changed = `${a.text.slice(0, -6)}${a.text.slice(-6).split('').reverse().join('')}`;
    const far = invitationFor({ now: now + 40 * 86_400_000 }).text;
    for (const text of [a.text, `  ${a.text}\n`, b.text, changed, far, 'not an invitation', `lsi9.${'A'.repeat(40)}`, `lsi1.${'A'.repeat(40)}`, 'lsi2.!!!!', 42 as unknown as string]) {
      const mine = await readInvitationText(text, now);
      const theirs = parseInvitationText(text, now);
      expect(mine).toEqual(theirs);
    }
    expect(decodeInvitation(a.text)?.invitationId).toBe(a.payload.invitationId);
    expect(decodeInvitation('lsi2.nonsense')).toBeNull();
  }, 20_000);
});

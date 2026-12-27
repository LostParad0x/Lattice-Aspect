import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { invitationFor, fixture } from './standin.js';
import { INVITATION_CHECK_BUSY, readInvitationText } from '../invitation-read.js';
import { joinRefusalWords } from '../../../../client/src/collab/flows.js';
import { nextStep } from '../../../../client/src/collab/words.js';
import { COLLAB_API_CODES } from '../../../../shared/collab/api.js';
import type * as InvitationRead from '../invitation-read.js';

/**
 * A pasted invitation whose check could not run (2026-11-26, review item 6): the comparison code's key derivation (async
 * scrypt, 32 MiB) failing on a busy PC was reported as "This is not a valid Lattice Aspect invitation" (400). It is now
 * its own refusal, INVITATION_BUSY (503, try again), and a malformed text is still 400. The route tests make the
 * derivation fail through this file's mock of the reader; nothing else is changed. No process, no network.
 */

const derivation = vi.hoisted(() => ({ fails: false }));
vi.mock('../invitation-read.js', async (original) => {
  const real = await original<typeof InvitationRead>();
  const failing = () => Promise.reject(Object.assign(new Error('Scrypt failed: out of memory'), { code: 'ERR_CRYPTO_OPERATION_FAILED' }));
  // the service calls it with two arguments; this file's reader test passes its own derivation as the third
  return { ...real, readInvitationText: (input: unknown, now: number, derive?: Parameters<typeof real.readInvitationText>[2]) => real.readInvitationText(input, now, derivation.fails ? failing : derive) };
});
const BUSY_WORDS = INVITATION_CHECK_BUSY.detail;

describe('an invitation that could not be checked just now', () => {
  it('the reader: a failed derivation is busy, a well-formed text reads, a malformed one is malformed; none repeats the text', async () => {
    const inv = invitationFor({ label: 'Field notes' });
    const failing = () => Promise.reject(new Error('Scrypt failed'));
    const busy = await readInvitationText(inv.text, Date.now(), failing);
    expect(busy).toEqual({ ok: false, code: 'busy', detail: BUSY_WORDS });
    expect(await readInvitationText(inv.text, Date.now())).toMatchObject({ ok: true, payload: { projectId: inv.payload.projectId } });
    // a malformed text is refused before any derivation, so a failing one never makes it look busy
    const broken = `${inv.text.slice(0, 40)}!!${inv.text.slice(42)}`;
    expect(await readInvitationText(broken, Date.now(), failing)).toMatchObject({ ok: false, code: 'malformed' });
    for (const s of [inv.text.slice(5, 40), inv.secret, inv.payload.code]) expect(BUSY_WORDS).not.toContain(s);
  });

  it('the preview and the join answer 503 INVITATION_BUSY, a malformed text is still 400, and the same join runs once the PC can check it', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Field notes', role: 'reviewer' });
    derivation.fails = true;
    try {
      const preview = await f.act('POST', '/api/collab/join/preview', { text: inv.text });
      expect([preview.status, preview.json?.code, preview.json?.error]).toEqual([503, 'INVITATION_BUSY', BUSY_WORDS]);
      expect(JSON.stringify(preview.json)).not.toContain(inv.text.slice(5, 40));
      const malformed = await f.act('POST', '/api/collab/join/preview', { text: 'not an invitation' });
      expect([malformed.status, malformed.json?.code]).toEqual([400, 'INVITATION_MALFORMED']);
      const body = { text: inv.text, destination: { kind: 'new', name: 'Field notes', folder: path.join(f.root, 'joined') }, requestKey: 'rk-busy-0001' };
      const join = await f.act('POST', '/api/collab/join', body);
      expect([join.status, join.json?.code, join.json?.error]).toEqual([503, 'INVITATION_BUSY', BUSY_WORDS]);
      // the busy join started nothing in the engine
      expect(f.world.opsOf('project.join')).toEqual([]);
      derivation.fails = false;
      // the same request, sent again when the check can run, is not refused as a reused key: a failed first lets it run
      const again = await f.act('POST', '/api/collab/join', body);
      expect([again.status, again.json?.code]).toEqual([200, undefined]);
    } finally { derivation.fails = false; }
  });

  it('the page says it plainly: nothing wrong with the invitation, nothing changed, try again', () => {
    expect(COLLAB_API_CODES).toContain('INVITATION_BUSY');
    const said = joinRefusalWords({ code: 'INVITATION_BUSY', message: BUSY_WORDS });
    expect(said).toBe('This invitation could not be checked just now. Nothing was changed: try again in a moment.');
    expect(said).toMatch(/try again/);
    expect(nextStep('INVITATION_BUSY')).toBe('Nothing was changed. Try again in a moment.');
  });
});

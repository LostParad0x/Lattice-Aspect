import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ManagedAction, ManagedEvent } from '@shared/unified';
import { ApiError } from '../../api';
import { outbox, queuedBehind, reconcile, sendNote, withPutBack, type Echo } from '../outbox';
import { deliverSend, enqueueSend, LOST_TEXT, lostRequest, type SendDeps, type SendInput } from '../send-flow';

// Package A of the speed work (2026-11-12): Enter shows the message at once and empties the composer; the save and the
// POST follow off the keypress, in order; the journal's own record replaces the echo; a refusal or a lost answer is said
// on the message, and its text comes back in one action. The service's side of a send is unchanged and tested where it was.

let seq = 0;
const user = (actionId: string, text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', actionId, generation: 'g', kind: 'user', text, observedAt: '2026-11-12T10:00:00Z', detail: { provenance: 'user' }, ...extra });
const echo = (over: Partial<Echo> = {}): Echo => ({ localId: crypto.randomUUID(), sessionId: 's', text: 'hello', attachments: [], createdAt: '', state: 'sending', after: 0, ...over });
const draft = (version: string, text = '') => ({ text, version });
const action = (id: string, delivery: ManagedAction['delivery'] = 'pending', over: Partial<ManagedAction> = {}) => ({ id, key: id, digest: '', sessionId: 's', kind: 'send', delivery, createdAt: '', updatedAt: '', ...over }) as ManagedAction;

function deps(over: Partial<SendDeps> & { log?: string[] } = {}): SendDeps & { log: string[]; posted: SendInput[]; adopted: unknown[] } {
  const log = over.log ?? [], posted: SendInput[] = [], adopted: unknown[] = [];
  let version = 1;
  return {
    log, posted, adopted,
    commit: async (text) => { log.push(`commit:${text}`); return { version: `v${++version}` }; },
    post: async (input) => { log.push(`post:${input.text}`); posted.push(input); return { ...action(`act-${input.text}`), draft: draft('empty') }; },
    afterSend: (d) => { adopted.push(d); },
    editorText: () => '',
    refreshAttachments: () => undefined,
    refreshSnapshot: () => undefined,
    ...over,
  };
}

describe('the echo and its record (package A)', () => {
  it('shows an echo until the journal has its record, found by action once known and by text before the POST answers', () => {
    const a = echo({ after: 10 }), records = [user('x1', 'hello', { seq: 11 })];
    // the stream brought the record before the POST answered: hidden, not yet forgotten
    expect(reconcile([a], records)).toEqual({ shown: [], settled: [] });
    // an older record of the same words is not its record
    expect(reconcile([a], [user('x0', 'hello', { seq: 9 })]).shown).toEqual([a]);
    // the POST answered with its action: forgotten once its record is in
    const accepted = { ...a, state: 'accepted' as const, actionId: 'x1' };
    expect(reconcile([accepted], records)).toEqual({ shown: [], settled: [accepted.localId] });
    expect(reconcile([accepted], []).shown).toEqual([accepted]);
  });

  it('matches two sends of the same words to their records in order, and never an agent\'s or a room\'s message', () => {
    const one = echo({ after: 0 }), two = echo({ after: 0 });
    const first = user('a', 'hello'), relayed = user('r', 'hello', { detail: { provenance: 'room' } });
    expect(reconcile([one, two], [relayed, first]).shown).toEqual([two]);
    expect(reconcile([one, { ...two, actionId: 'a', state: 'accepted' }], [first]).shown).toEqual([one]);
  });

  it('keeps a refused echo with its reason until it is put back, unless the record turns up after all', () => {
    const refused = echo({ state: 'refused', error: 'Too many messages are waiting in this conversation. Let one go through or cancel one first.' });
    expect(reconcile([refused], []).shown).toEqual([refused]);
    expect(reconcile([refused], [user('late', 'hello')]).settled).toEqual([refused.localId]);
  });

  it('says on a message what became of its send, and offers its text back only where it did not go', () => {
    expect(sendNote(action('a', 'pending'))).toEqual({ tone: 'quiet', text: 'Waiting for the next reply' });
    // taken, its own turn not begun (the service answers before its checks, package B): starting, not queued
    expect(sendNote(action('a', 'pending'), false)).toEqual({ tone: 'quiet', text: 'Starting the reply…' });
    const one = action('one', 'transmitting', { createdAt: '1' }), two = action('two', 'pending', { createdAt: '2' });
    expect(queuedBehind(two, { execution: 'running', activeAction: 'one' }, [one, two])).toBe(true);
    expect(queuedBehind(two, { execution: 'idle' }, [action('one', 'acknowledged', { createdAt: '1' }), two])).toBe(false);
    expect(queuedBehind(two, { execution: 'idle' }, [one, two])).toBe(true);
    expect(sendNote(action('a', 'pending', { failureCode: 'PAUSED' }))?.text).toBe('Held by the pause');
    expect(sendNote(action('a', 'pending', { failureCode: 'UPDATING' }))?.text).toBe('Sent when the update finishes');
    expect(sendNote(action('a', 'failed', { error: 'Claude could not start: no account.' }))).toEqual({ tone: 'warn', text: 'Not delivered: Claude could not start: no account.', recover: true });
    expect(sendNote(action('a', 'held', { error: 'Lattice Aspect could not look at the repository.' }))?.recover).toBe(true);
    expect(sendNote(action('a', 'unknown'))?.recover).toBeUndefined();
    for (const d of ['transmitting', 'acknowledged'] as const) expect(sendNote(action('a', d))).toBeUndefined();
    expect(withPutBack('', 'lost words')).toBe('lost words');
    expect(withPutBack('next message  \n', 'lost words')).toBe('next message\nlost words');
  });
});

describe('a send after Enter (package A)', () => {
  it('saves exactly the sent text, posts it with that draft version, and keeps what was typed since', async () => {
    const d = deps({ editorText: () => 'typing the next one' }), e = outbox.add({ sessionId: 'flow-1', text: 'first', attachments: [], after: 0 });
    await deliverSend('flow-1', e, ['file1'], d);
    expect(d.log).toEqual(['commit:first', 'post:first']);
    expect(d.posted[0]).toMatchObject({ text: 'first', draftVersion: 'v2', attachments: ['file1'] });
    expect(d.posted[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(outbox.list('flow-1')[0]).toMatchObject({ state: 'accepted', actionId: 'act-first' });
    expect(d.adopted).toEqual([draft('empty')]);
    expect(outbox.putBack().has('act-first')).toBe(false);
  });

  it('runs one conversation\'s sends in the order they were made, the second after the first has answered', async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const d = deps({ log, post: async (input) => { log.push(`post:${input.text}`); if (input.text === 'one') await gate; log.push(`answered:${input.text}`); return { ...action(`act-${input.text}`), draft: draft('empty') }; } });
    const one = outbox.add({ sessionId: 'flow-2', text: 'one', attachments: [], after: 0 }), two = outbox.add({ sessionId: 'flow-2', text: 'two', attachments: [], after: 0 });
    const p1 = enqueueSend('flow-2', () => deliverSend('flow-2', one, [], d)), p2 = enqueueSend('flow-2', () => deliverSend('flow-2', two, [], d));
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(['commit:one', 'post:one']);
    release(); await Promise.all([p1, p2]);
    expect(log).toEqual(['commit:one', 'post:one', 'answered:one', 'commit:two', 'post:two', 'answered:two']);
  });

  it('a refusal says the service\'s reason on the message; nothing is kept for a retry of the same request', async () => {
    const d = deps({ post: async () => { throw new ApiError('Too many messages are waiting in this conversation. Let one go through or cancel one first.', 409, 'UNAVAILABLE'); } });
    const e = outbox.add({ sessionId: 'flow-3', text: 'refused', attachments: [], after: 0 });
    await deliverSend('flow-3', e, [], d);
    expect(outbox.list('flow-3')[0]).toMatchObject({ state: 'refused', error: 'Too many messages are waiting in this conversation. Let one go through or cancel one first.' });
    expect(lostRequest(e.localId)).toBeUndefined();
    // a draft save that is refused (another window changed the draft) sends nothing at all
    const stale = deps({ commit: async () => { throw new ApiError('The draft changed in another window.', 409, 'STALE'); } });
    const f = outbox.add({ sessionId: 'flow-3', text: 'stale', attachments: [], after: 0 });
    await deliverSend('flow-3', f, [], stale);
    expect(stale.posted).toEqual([]);
    expect(outbox.list('flow-3')[1]).toMatchObject({ state: 'refused', error: 'The draft changed in another window.' });
  });

  it('a lost answer keeps the exact request, and Retry sends that same request (the service recognises it), never a new one', async () => {
    let fail = true;
    const d = deps({ post: async (input) => { d.posted.push(input); if (fail) { fail = false; throw new TypeError('Failed to fetch'); } return { ...action('act-lost'), draft: draft('empty') }; } });
    const e = outbox.add({ sessionId: 'flow-4', text: 'maybe', attachments: [], after: 0 });
    await deliverSend('flow-4', e, [], d);
    expect(outbox.list('flow-4')[0]).toMatchObject({ state: 'lost', error: LOST_TEXT });
    const kept = lostRequest(e.localId)!;
    expect(kept).toEqual(d.posted[0]);
    await deliverSend('flow-4', outbox.list('flow-4')[0]!, [], d, kept);
    expect(d.posted[1]).toBe(kept);
    expect(d.log.filter((l) => l.startsWith('commit'))).toHaveLength(1);
    expect(outbox.list('flow-4')[0]).toMatchObject({ state: 'accepted', actionId: 'act-lost' });
  });

  it('a send that failed at once, with nothing typed since, has its text back in the composer, as before', async () => {
    const d = deps({ post: async () => ({ ...action('act-failed', 'failed', { error: 'Attachment capture failed before runtime submission.' }), draft: draft('v9', 'failed words') }) });
    const e = outbox.add({ sessionId: 'flow-5', text: 'failed words', attachments: [], after: 0 });
    await deliverSend('flow-5', e, [], d);
    expect(d.adopted).toEqual([draft('v9', 'failed words')]);
    expect(outbox.putBack().has('act-failed')).toBe(true);
  });
});

describe('the composer never locks (package A)', () => {
  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ManagedConversation.tsx'), 'utf8');
  it('has no disabled textarea, and nothing awaited between Enter and the echo', () => {
    // this asserted behaviour replaces the old locked composer (disabled={busy} for the whole send)
    const textarea = /<textarea[^>]*aria-label="Message agent"[^>]*>/.exec(source)![0];
    expect(textarea).not.toMatch(/disabled=/);
    const send = /const send = \(\) => \{([\s\S]*?)\n {2}\};/.exec(source)![1]!;
    expect(send).not.toMatch(/\bawait\b/);
    expect(send.indexOf('outbox.add(')).toBeGreaterThan(-1);
    expect(send.indexOf('outbox.add(')).toBeLessThan(send.indexOf('enqueueSend('));
    expect(send.indexOf('draft.clear()')).toBeLessThan(send.indexOf('enqueueSend('));
  });
});

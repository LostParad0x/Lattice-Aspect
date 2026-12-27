import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { fromB64url, toB64url } from '../../core/bytes.js';
import { TEXT_NAME } from '../../docs/updates.js';
import { Caps, converge, memberSees, shared, stopAll, waitFor, type DocEngine } from './harness.js';

/**
 * The op pair a page's editor will use (package 4C), driven by a stand-in for the page: open a document, read its state
 * in parts, write with the client id the engine gave the editor, push updates and a cursor, and pull what it lacks when it
 * is ready for more (the backpressure). Comments and suggestions through the ops, by the document layer's functions.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2), no engine process, every engine stopped in afterEach
 * even on failure, the test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

/** A page's editor: its own Yjs document, synced with the engine only through doc.open/read/push/pull. */
async function openEditor(e: DocEngine, projectId: SharedProjectId, docId: string) {
  const o = await e.ok('doc.open', { projectId, docId });
  const y = new Y.Doc();
  const parts: Uint8Array[] = [];
  for (let i = 0; i < o.parts; i++) parts.push(fromB64url((await e.ok('doc.read', { projectId, docId, editorId: o.editorId, part: i })).data)!);
  const whole = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { whole.set(p, at); at += p.byteLength; }
  Y.applyUpdate(y, whole);
  if (o.clientId !== null) y.clientID = o.clientId;
  return {
    o, y,
    text: () => y.getText(TEXT_NAME).toString(),
    async type(pos: number, s: string) {
      const sv = Y.encodeStateVector(y);
      y.getText(TEXT_NAME).insert(pos, s);
      return e.ok('doc.push', { projectId, docId, editorId: o.editorId, update: toB64url(Y.encodeStateAsUpdate(y, sv)) });
    },
    async pull(maxBytes?: number) {
      const r = await e.ok('doc.pull', { projectId, docId, editorId: o.editorId, stateVector: toB64url(Y.encodeStateVector(y)), ...(maxBytes ? { maxBytes } : {}) });
      if (r.update) Y.applyUpdate(y, fromB64url(r.update)!);
      return r;
    },
  };
}

describe('the page\'s editor ops', () => {
  it('a stand-in page opens a document in parts, writes under its own client id, pulls what others wrote, and sees cursors; comments and suggestions go through the ops', { timeout: 90_000 }, async () => {
    const { host, member, projectId, guestDev } = await shared(caps, { docs: { limits: { ipcPartBytes: 4096 } } });
    const pid = projectId as SharedProjectId;
    const big = 'line of text for the editor\n'.repeat(1000);
    const doc = await host.ok('doc.create', { projectId: pid, path: 'edited.md', text: big });
    await memberSees(member, projectId, doc.docId);

    const page = await openEditor(member, pid, doc.docId);
    // the state came in several parts, and the page holds exactly the document's text
    expect(page.o.parts).toBeGreaterThan(1);
    expect(page.text()).toBe(big);
    // the engine gave the page's writer a client id of its own (after asking the host)
    await waitFor(() => true, 10, '');
    const clientId = page.o.clientId ?? (await page.pull()).clientId;
    expect(clientId).not.toBeNull();
    page.y.clientID = clientId!;
    expect((await page.type(0, 'FROM-PAGE ')).status).toBe('applied');
    await converge(host, member, projectId, doc.docId, (t) => t.startsWith('FROM-PAGE '));
    // a change made elsewhere reaches the page when it pulls
    await host.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'FROM-HOST ' }] });
    await waitFor(() => true, 10, '');
    const end = Date.now() + 10_000;
    while (!page.text().startsWith('FROM-HOST FROM-PAGE ')) { if (Date.now() > end) throw new Error(`the page never saw the host's change: ${page.text().slice(0, 40)}`); await page.pull(); await new Promise((r) => setTimeout(r, 50)); }
    // nothing more to pull: no update, and a small limit says the difference is too large rather than sending part of it
    expect((await page.pull()).update).toBeNull();
    const fresh = new Y.Doc();
    const tooLarge = await member.ok('doc.pull', { projectId: pid, docId: doc.docId, editorId: page.o.editorId, stateVector: toB64url(Y.encodeStateVector(fresh)), maxBytes: 1024 });
    expect(tooLarge).toMatchObject({ tooLarge: true, update: null });
    // an update over the bound is refused, not cut: the op's schema bounds it, so the service's own client will not send it
    const huge = toB64url(new Uint8Array(170 * 1024));
    await expect(member.request('doc.push', { projectId: pid, docId: doc.docId, editorId: page.o.editorId, update: huge })).rejects.toThrow(/not well formed/);

    // cursors: the page's goes to the host, which shows it to its own editor; it is never part of the document
    await member.ok('doc.push', { projectId: pid, docId: doc.docId, editorId: page.o.editorId, awareness: toB64url(new TextEncoder().encode('{"cursor":3}')) });
    const hostPage = await host.ok('doc.open', { projectId: pid, docId: doc.docId });
    await waitFor(() => true, 10, '');
    const seen = Date.now() + 5_000;
    for (;;) {
      const r = await host.ok('doc.pull', { projectId: pid, docId: doc.docId, editorId: hostPage.editorId, stateVector: toB64url(new Uint8Array([0])) });
      if (r.awareness.some((a) => a.deviceId === guestDev.device.deviceId && new TextDecoder().decode(fromB64url(a.data)!) === '{"cursor":3}')) break;
      if (Date.now() > seen) throw new Error('the cursor never reached the host');
      await new Promise((r2) => setTimeout(r2, 50));
    }
    expect(await host.text(projectId, doc.docId)).not.toContain('cursor');

    // a comment anchored on text, read back resolved on the other replica; a suggestion accepted as the host's own change
    const c = await member.ok('doc.comment', { projectId: pid, docId: doc.docId, from: 0, to: 'FROM-HOST'.length, body: 'Why from the host?' });
    expect(['local', 'sent', 'accepted']).toContain(c.durability);
    let threads: Awaited<ReturnType<typeof host.ok<'doc.comments'>>>['threads'] = [];
    const until = Date.now() + 10_000;
    while (!threads.length) { threads = (await host.ok('doc.comments', { projectId: pid, docId: doc.docId })).threads; if (Date.now() > until) throw new Error('no comment'); await new Promise((r) => setTimeout(r, 100)); }
    expect(threads[0]).toMatchObject({ body: 'Why from the host?', anchor: { status: 'anchored', from: 0, to: 'FROM-HOST'.length, quote: 'FROM-HOST' } });
    await member.ok('doc.suggest', { projectId: pid, docId: doc.docId, from: 0, to: 'FROM-HOST'.length, replacement: 'SUGGESTED', note: 'better' });
    let suggestionId = '';
    const until2 = Date.now() + 10_000;
    while (!suggestionId) { suggestionId = (await host.ok('doc.comments', { projectId: pid, docId: doc.docId })).suggestions[0]?.id ?? ''; if (Date.now() > until2) throw new Error('no suggestion'); await new Promise((r) => setTimeout(r, 100)); }
    const decided = await host.ok('doc.suggestion.decide', { projectId: pid, docId: doc.docId, suggestionId, decision: 'accepted' });
    expect(decided).toMatchObject({ applied: true, durability: 'accepted' });
    await converge(host, member, projectId, doc.docId, (t) => t.startsWith('SUGGESTED FROM-PAGE '));
    await member.ok('doc.close', { projectId: pid, docId: doc.docId, editorId: page.o.editorId });
    await host.ok('doc.close', { projectId: pid, docId: doc.docId, editorId: hostPage.editorId });
  });
});

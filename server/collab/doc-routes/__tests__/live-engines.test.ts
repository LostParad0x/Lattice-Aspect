import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { LiveDoc, type SocketLike } from '../../../../client/src/collab/documents/live.js';
import { Caps, memberSees, shared, stopAll, waitFor, type DocEngine } from '../../documents/__tests__/harness.js';
import { docSockets, type DocLiveEngine } from '../socket.js';
import type { DocHint } from '../hub.js';

/**
 * Package 4E at system level: two real engines on loopback (package 4C's harness: the real engine host, binding and
 * documents service over an in-memory IPC channel), each with the service's document socket (docSockets) on its own
 * loopback HTTP server, and two pages' worth of editing driven through those sockets by the page's own live document
 * (client/src/collab/documents/live.ts) over Node's WebSocket client: no browser. Both pages type into the same text at
 * once; every change reaches both engines and both pages exactly once and they converge; a comment anchored on a word
 * before the typing is still anchored on that word after it, on both engines; one page's cursor reaches the other with
 * the device it came from.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2); every engine stopped in afterEach even on failure; the
 * HTTP servers listen on 127.0.0.1 only and are closed in afterEach with every socket ended; each wait is bounded; the
 * test is limited by its timeout.
 */

const caps = new Caps(6);
const TOKEN = 'a'.repeat(48);
const servers: http.Server[] = [];
const pages: LiveDoc[] = [];
const pollers: Array<ReturnType<typeof setInterval>> = [];

afterEach(async () => {
  for (const p of pages.splice(0)) p.destroy();
  for (const t of pollers.splice(0)) clearInterval(t);
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
  await stopAll();
}, 30_000);

/** The service's side for one engine: its document socket on a loopback port, hints read from the engine's events. */
async function serve(engine: DocEngine): Promise<{ port: number; sockets: ReturnType<typeof docSockets> }> {
  const listeners = new Map<string, Set<(why: DocHint) => void>>();
  let seen = 0;
  pollers.push(setInterval(() => {
    for (; seen < engine.events.length; seen++) {
      const e = engine.events[seen]!;
      if (e.event === 'doc-changed') for (const fn of listeners.get(`${e.projectId}:${e.docId}`) ?? []) fn(e.why);
    }
  }, 15));
  const live: DocLiveEngine = {
    request: (op, body) => engine.request(op, body),
    listen: (projectId, docId, fn) => {
      const key = `${projectId}:${docId}`;
      const set = listeners.get(key) ?? new Set();
      set.add(fn);
      listeners.set(key, set);
      return () => { set.delete(fn); };
    },
  };
  const sockets = docSockets({ engine: () => live, approvalToken: () => TOKEN, stopping: () => false });
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on('upgrade', (req, socket, head) => {
    const target = sockets.targetOf(req.url);
    const refuse = (code: number) => { socket.write(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    if (!target) return refuse(404);
    sockets.upgrade(req, socket, head, target, {}, refuse);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { port: (server.address() as AddressInfo).port, sockets };
}

function page(port: number, projectId: string, docId: string): LiveDoc {
  const p = new LiveDoc({
    projectId, docId, base: `ws://127.0.0.1:${port}`, token: async () => TOKEN, pullEveryMs: 250, backoffMs: [100, 200],
    open: (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike,
  });
  pages.push(p);
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('two pages edit one shared document through the live socket, on two engines', () => {
  it('converges with every change once, keeps a comment anchored through concurrent edits, and passes cursors with their device', { timeout: 120_000 }, async () => {
    const { host, member, projectId, guestDev, ownerDev } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const start = 'Notes: the tide is shared here.\n';
    const { docId } = await host.ok('doc.create', { projectId: pid, path: 'notes.md', text: start });
    await waitFor(() => host.hostDocs(projectId).session(docId as never)?.text() === start, 10_000, 'the host holds the starting text');
    await memberSees(member, projectId, docId);

    // a comment on the word "tide", made before anyone types
    const from = start.indexOf('tide');
    await host.ok('doc.comment', { projectId: pid, docId, from, to: from + 4, body: 'Check the tide tables.' });

    const a = await serve(host), b = await serve(member);
    const pa = page(a.port, projectId, docId), pb = page(b.port, projectId, docId);
    await waitFor(() => pa.state.status === 'live' && pb.state.status === 'live', 20_000, 'both pages live');
    await waitFor(() => pa.state.writable && pb.state.writable, 20_000, 'both pages given a writer');
    expect(pa.text.toString()).toBe(start);
    await waitFor(() => pb.text.toString() === start, 10_000, 'the member page holds the text');

    // both type at once: A at the start of the text, B at its end, and each also just before the comment's word
    const marks: string[] = [];
    for (let i = 0; i < 12; i++) {
      const ma = `[a${i}]`, mb = `[b${i}]`;
      marks.push(ma, mb);
      pa.doc.transact(() => pa.text.insert(i % 3 === 0 ? pa.text.toString().indexOf('tide') : 0, ma), 'page');
      pb.doc.transact(() => pb.text.insert(pb.text.length, mb), 'page');
      await sleep(i % 4 === 0 ? 40 : 5);
    }
    pa.setCursor({ anchor: 2, head: 6 });

    const done = (t: string) => marks.every((m) => t.split(m).length === 2) && t.includes('tide');
    await waitFor(() => done(pa.text.toString()) && pa.text.toString() === pb.text.toString(), 30_000, 'the two pages converged');
    const text = pa.text.toString();
    await waitFor(() => host.hostDocs(projectId).session(docId as never)?.text() === text, 20_000, 'the host engine holds the pages\' text');
    expect(await member.text(projectId, docId)).toBe(text);
    // nothing doubled, nothing lost, the starting words kept
    for (const m of marks) expect(text.split(m).length - 1).toBe(1);
    expect(text).toContain('Notes: the ');
    expect(text).toContain('tide is shared here.\n');
    await waitFor(() => pa.state.unsent === 0 && pb.state.unsent === 0, 10_000, 'nothing unsent');

    // the comment is still anchored on "tide", on both engines
    for (const e of [host, member]) {
      const c =await e.ok('doc.comments', { projectId: pid, docId });
      expect(c.threads).toHaveLength(1);
      const t = c.threads[0]!;
      expect([e.name, t.anchor.status, t.anchor.quoteChanged]).toEqual([e.name, 'anchored', false]);
      const now = await e.text(projectId, docId);
      expect(now.slice(t.anchor.from!, t.anchor.to!)).toBe('tide');
    }

    // A's cursor reaches B's page, said to come from the host's device; B's own device is never listed to itself
    await waitFor(() => pb.state.peers.some((p) => p.anchor !== null), 10_000, 'the cursor reached the member page');
    expect(pb.state.peers.map((p) => p.deviceId)).toContain(ownerDev.provide.deviceId);
    expect(pb.state.peers.map((p) => p.deviceId)).not.toContain(guestDev.provide.deviceId);

    // closing the pages closes the engines' editors
    pa.destroy(); pb.destroy();
    await waitFor(() => host.docsEngine.editors.size === 0 && member.docsEngine.editors.size === 0, 10_000, 'the editors closed');
    expect(a.sockets.open + b.sockets.open).toBe(0);
  });
});

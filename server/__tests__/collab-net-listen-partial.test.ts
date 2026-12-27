import net from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { NodePool } from './collab-net-fixture.js';

/**
 * A listen address that cannot be opened (2026-11-23, the owner's PC after a restart): libp2p failed the whole listen when
 * any one address failed, so a host whose automatic list held one address another program had taken listened on nothing
 * at all. The node now listens on every address that opens and reports the ones that did not; the mode is refused only
 * when no address opens.
 *
 * Hard limits: at most 2 libp2p nodes (this file makes 2), one blocking socket per test, everything on 127.0.0.1, every
 * test 30 seconds, every node and socket closed in afterEach whatever happened.
 */

const pool = new NodePool();
const blockers: net.Server[] = [];
afterEach(async () => {
  await pool.stopAll();
  await Promise.all(blockers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

/** A port on 127.0.0.1 held by another socket for the length of the test, as another program would hold it. */
function heldPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => { blockers.push(server); resolve((server.address() as net.AddressInfo).port); });
  });
}

describe('a listen address that cannot be opened', () => {
  it('listens on the addresses that open, reports the one that did not, and does not end up listening on nothing', async () => {
    const node = await pool.peer();
    const held = await heldPort();
    const blocked = `/ip4/127.0.0.1/tcp/${held}`;
    await node.setMode({ mode: 'lan', listen: [blocked, '/ip4/127.0.0.1/tcp/0'] });
    expect(node.mode).toBe('lan');
    const listening = node.listenAddresses();
    expect(listening.length).toBeGreaterThan(0);
    expect(listening.some((a) => a.includes(`/tcp/${held}`))).toBe(false);
    expect(node.listenFailures?.()).toEqual([{ address: blocked, error: 'EADDRINUSE' }]);
    expect(node.diagnostics().listenFailures).toEqual([{ address: blocked, error: 'EADDRINUSE' }]);
    // the failed address's half-made listener did not stay: only the working one is held
    const manager = (node as unknown as { hooks(): { transportManager: { getListeners(): { getAddrs(): unknown[] }[] } } }).hooks().transportManager;
    expect(manager.getListeners().every((l) => l.getAddrs().length > 0)).toBe(true);
    // a later mode with nothing failing clears the report
    await node.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    expect(node.listenFailures?.()).toEqual([]);
  }, 30_000);

  it('refuses the mode, naming each address and why, only when no address opens', async () => {
    const node = await pool.peer();
    const held = await heldPort();
    const blocked = `/ip4/127.0.0.1/tcp/${held}`;
    await expect(node.setMode({ mode: 'lan', listen: [blocked] })).rejects.toMatchObject({ code: 'listen-failed', message: expect.stringContaining(`${blocked} (EADDRINUSE)`) });
    expect(node.mode).toBe('off');
    expect(node.listenAddresses()).toEqual([]);
    expect(node.listenFailures?.()).toEqual([]);
  }, 30_000);
});

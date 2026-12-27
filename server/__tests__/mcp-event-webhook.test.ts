import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { isPublicAddress, postCallback, signingSecret, verifyCallback, type CallbackDependencies } from '../mcp-gateway/event-webhook.js';

// All keys and callbacks are synthetic. The sender stays in-process and makes no network connections.
const key = Buffer.alloc(32, 7), secret = `whsec_${key.toString('base64')}`;
const oldKey = Buffer.alloc(32, 9), oldSecret = `whsec_${oldKey.toString('base64')}`;
const subscription = { id: 'sub_example', url: 'https://callback.example/events', secret };
const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];
const sign = (keyBytes: Buffer, id: string, timestamp: string, body: Buffer) => `v1,${createHmac('sha256', keyBytes).update(`${id}.${timestamp}.`).update(body).digest('base64')}`;

describe('MCP callback security', () => {
  it.each(['127.0.0.1', '0.0.0.0', '10.1.2.3', '100.64.1.1', '169.254.169.254', '172.16.0.1', '192.168.0.1', '192.0.2.5', '198.18.1.1', '203.0.113.9', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '2001:db8::1', '2002::1', '3fff::1'])('refuses non-public address %s', address => {
    expect(isPublicAddress(address)).toBe(false);
  });
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('accepts public unicast address %s', address => {
    expect(isPublicAddress(address)).toBe(true);
  });
  it('accepts padded or unpadded whsec secrets of 24–64 bytes only', () => {
    for (const n of [24, 32, 64]) expect(signingSecret(`whsec_${Buffer.alloc(n).toString('base64')}`)).toBe(true);
    expect(signingSecret(secret.replace(/=+$/, ''))).toBe(true);
    for (const s of ['', 'secret', 'whsec_A', `whsec_${Buffer.alloc(23).toString('base64')}`, `whsec_${Buffer.alloc(65).toString('base64')}`, `${secret}=`]) expect(signingSecret(s)).toBe(false);
  });
  it.each(['http://callback.example/a', 'https://user:password@callback.example/a', 'https://callback.example/a#fragment', 'https://127.0.0.1/a'])('refuses unsafe destination %s', async url => {
    const send = vi.fn();
    await expect(postCallback({ ...subscription, url }, 'evt_1', Buffer.from('{}'), { resolve: publicDns, send })).rejects.toMatchObject({ reason: 'invalid_destination' });
    expect(send).not.toHaveBeenCalled();
  });
  it('refuses a mixed DNS answer and re-resolves on every request', async () => {
    const resolve = vi.fn().mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]).mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    const send = vi.fn().mockResolvedValue({ status: 204, body: Buffer.alloc(0) });
    await postCallback(subscription, 'evt_1', Buffer.from('{}'), { resolve, send });
    await expect(postCallback(subscription, 'evt_2', Buffer.from('{}'), { resolve, send })).rejects.toMatchObject({ reason: 'invalid_destination' });
    expect(resolve).toHaveBeenCalledTimes(2); expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toEqual({ address: '8.8.8.8', family: 4 });
  });
  it('signs the exact bytes, ID and fresh timestamp with both rotation keys', async () => {
    const body = Buffer.from('{"eventId":"evt_1","data":{"seq":2}}');
    const send: NonNullable<CallbackDependencies['send']> = async (_url, _address, headers, actual) => {
      expect(actual.equals(body)).toBe(true);
      expect(headers['webhook-id']).toBe('evt_1');
      expect(headers['X-MCP-Subscription-Id']).toBe(subscription.id);
      expect(headers['webhook-signature']).toBe([sign(key, 'evt_1', headers['webhook-timestamp']!, body), sign(oldKey, 'evt_1', headers['webhook-timestamp']!, body)].join(' '));
      return { status: 202, body: Buffer.alloc(0) };
    };
    await expect(postCallback({ ...subscription, previousSecret: oldSecret }, 'evt_1', body, { resolve: publicDns, send })).resolves.toMatchObject({ status: 202 });
    await expect(postCallback({ ...subscription, secret: secret.replace(/=+$/, ''), previousSecret: oldSecret }, 'evt_1', body, { resolve: publicDns, send })).resolves.toMatchObject({ status: 202 });
  });
  it('verifies a fresh signed challenge and refuses a mismatched or redirected response', async () => {
    const seen: string[] = [];
    const send: NonNullable<CallbackDependencies['send']> = async (_url, _address, headers, body) => {
      const payload = JSON.parse(body.toString()) as { type: string; challenge: string };
      expect(payload.type).toBe('verification');
      expect(headers['webhook-signature']).toBe(sign(key, headers['webhook-id']!, headers['webhook-timestamp']!, body));
      seen.push(payload.challenge);
      return { status: 200, body: Buffer.from(JSON.stringify({ challenge: payload.challenge })) };
    };
    await verifyCallback(subscription, { resolve: publicDns, send });
    await verifyCallback(subscription, { resolve: publicDns, send });
    expect(seen[0]).not.toEqual(seen[1]);
    for (const response of [{ status: 200, body: Buffer.from('{"challenge":"wrong"}') }, { status: 302, body: Buffer.from('{}') }]) {
      await expect(verifyCallback(subscription, { resolve: publicDns, send: async () => response })).rejects.toMatchObject({ reason: 'challenge_failed' });
    }
  });
  it('rejects invalid secrets and oversized bodies before contacting a callback', async () => {
    const send = vi.fn();
    await expect(postCallback({ ...subscription, secret: 'bad' }, 'evt_1', Buffer.from('{}'), { resolve: publicDns, send })).rejects.toMatchObject({ reason: 'invalid_secret' });
    await expect(postCallback(subscription, 'evt_1', Buffer.alloc(256 * 1024 + 1), { resolve: publicDns, send })).rejects.toMatchObject({ reason: 'unreachable' });
    await expect(postCallback(subscription, 'evt_1', Buffer.from([0xff]), { resolve: publicDns, send })).rejects.toMatchObject({ reason: 'unreachable' });
    await expect(postCallback(subscription, 'evt_1', Buffer.from('not json'), { resolve: publicDns, send })).rejects.toMatchObject({ reason: 'unreachable' });
    expect(send).not.toHaveBeenCalled();
  });
});

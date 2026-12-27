import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', async original => ({ ...await original<object>(), request: fixture.request }));
import { postCallback } from '../mcp-gateway/event-webhook.js';

describe('MCP callback HTTPS transport', () => {
  it('pins the validated address while retaining the callback hostname and does not follow redirects', async () => {
    fixture.request.mockReset();
    fixture.request.mockImplementation((url: URL, options: any, onResponse: (response: EventEmitter) => void) => {
      expect(url.hostname).toBe('callback.example');
      expect(options.agent).toBe(false);
      expect(options.family).toBe(4);
      expect(options.autoSelectFamily).toBe(false);
      options.lookup('callback.example', { family: 4 }, (error: unknown, address: string, family: number) => {
        expect(error).toBeNull(); expect(address).toBe('8.8.8.8'); expect(family).toBe(4);
      });
      const req = new EventEmitter() as EventEmitter & { end: (body: Buffer) => void };
      req.end = (body) => {
        expect(body.toString()).toBe('{"eventId":"evt_1"}');
        const response = Object.assign(new EventEmitter(), { statusCode: 302, destroy: () => undefined });
        queueMicrotask(() => { onResponse(response); response.emit('end'); });
      };
      return req;
    });
    const secret = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
    const result = await postCallback({ id: 'sub_1', url: 'https://callback.example/events', secret }, 'evt_1', Buffer.from('{"eventId":"evt_1"}'), { resolve: async () => [{ address: '8.8.8.8', family: 4 }] });
    expect(result.status).toBe(302);
    expect(fixture.request).toHaveBeenCalledTimes(1);
  });
});

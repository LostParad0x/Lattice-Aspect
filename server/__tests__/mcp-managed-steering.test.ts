import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { invoke } from '../mcp-gateway/tools.js';
import { tmpDir } from './helpers.js';

describe('individual managed steering boundary', () => {
  it('requires an explicit write scope and only permits the authenticated Aura principal', async () => {
    const root = tmpDir('aos-steering-'), file = path.join(root, 'clients.json'), token = `aos_mcp_${randomBytes(32).toString('base64url')}`;
    const registry: Registry = { version: 1, clients: [{ id: 'aura', scopes: ['read_managed_messages'], tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60_000).toISOString() }] };
    fs.writeFileSync(file, JSON.stringify(registry));
    const auth = new Credentials(file), header = `Bearer ${token}`;
    expect(() => auth.authenticate(header, 'send_managed_message')).toThrow('FORBIDDEN');
    registry.clients[0]!.scopes.push('send_managed_message'); fs.writeFileSync(file, JSON.stringify(registry));
    expect(auth.authenticate(header, 'send_managed_message').id).toBe('aura');
    const conversation = 'a'.repeat(32), actionId = randomUUID(), send = vi.fn(async (_endpoint: string, _payload: Record<string, unknown>) => ({ value: { conversationId: conversation, actionId, delivery: 'pending' }, fetchedAt: new Date().toISOString() }));
    const backend = { send } as unknown as Backend, args = { conversation_id: conversation, text: 'Return to the user\'s stated task.', request_id: 'fixture-1234' };
    await expect(invoke(backend, 'send_managed_message', args, undefined, 'nova')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(send).not.toHaveBeenCalled();
    const result = await invoke(backend, 'send_managed_message', args, undefined, 'aura');
    expect(result.data).toMatchObject({ conversationId: conversation, actionId, delivery: 'pending' });
    expect(send.mock.calls[0]![1]).toMatchObject({ from: 'aura', requestId: 'fixture-1234' });
    registry.clients[0]!.scopes = ['read_managed_messages']; fs.writeFileSync(file, JSON.stringify(registry));
    expect(() => auth.authenticate(header, 'send_managed_message')).toThrow('FORBIDDEN');
  });
});

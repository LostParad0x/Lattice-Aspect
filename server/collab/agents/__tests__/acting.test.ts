import { describe, expect, it } from 'vitest';
import { actAs, takeActingAgent } from '../../session/acting.js';

/**
 * Package 5B: a project action names its agent for exactly one command (session/acting.ts). Pure: no process, network or
 * file. A command of another type, of another person or device, a second command, or one made after the action (a timer
 * the op started) is the person's own.
 */
const agent = { personId: 'person-a', deviceId: 'device-a', localAgentId: 'scout' } as never;

describe('the acting agent of a project action', () => {
  it('is taken once, for its one command type, by its own person and device, and never outside the action', async () => {
    let timer: Promise<unknown> | null = null;
    const seen = await actAs({ agent, type: 'room.message.post', onBehalfOf: 'person-b' as never, grantId: 'grant_x' }, async () => {
      // a timer the op starts on its way inherits the action's context: it must not make a command in the agent's name
      timer = new Promise((resolve) => { setTimeout(() => resolve(takeActingAgent('room.message.post', 'person-a', 'device-a')), 20); });
      const other = takeActingAgent('room.task.create', 'person-a', 'device-a');
      const stranger = takeActingAgent('room.message.post', 'person-z', 'device-a');
      await Promise.resolve();
      const first = takeActingAgent('room.message.post', 'person-a', 'device-a');
      const second = takeActingAgent('room.message.post', 'person-a', 'device-a');
      return { other, stranger, first, second };
    });
    expect(seen.other).toBeNull();
    expect(seen.stranger).toBeNull();
    expect(seen.first).toMatchObject({ agent, onBehalfOf: 'person-b', grantId: 'grant_x' });
    expect(seen.second).toBeNull();
    expect(await timer).toBeNull();
    expect(takeActingAgent('room.message.post', 'person-a', 'device-a')).toBeNull();
  });
});

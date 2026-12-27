import { describe, expect, it, vi } from 'vitest';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { call } from '../../../__tests__/helpers.js';
import { fixture, rk, until } from './standin.js';

/**
 * The integration pass, item 3: `onFloor` notifies only when the identity service's `reportFloorTooLow` says a raise is
 * really needed (`notice`), and at most once per floor value per project. A verified floor needs a person-signed
 * statement this stand-in cannot make, so the identity service's answer is stood in here (the rest of the binding's
 * helpers are the real ones).
 */
const h = vi.hoisted(() => ({ answers: [] as Array<{ notice: boolean; satisfied: boolean }> }));
vi.mock('../../binding/service-side.js', async (actual) => {
  const real = await actual<Record<string, unknown>>();
  return {
    ...real,
    reportFloorTooLow: async (_identity: unknown, e: { projectId: string; floor: number }) => {
      const a = h.answers.shift() ?? { notice: false, satisfied: true };
      return { projectId: e.projectId, floor: e.floor, devicesVoided: [], confirm: null, ...a };
    },
  };
});

const T = 20_000;

describe('the floor notice', () => {
  it('says "needs you" only when a raise is needed, once per floor value per project', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local('Archive');
    const { projectId } = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json as { projectId: string };
    const statement = { body: 'AAAA', signature: 'A'.repeat(86) };
    const floor = async (n: number, answer: { notice: boolean; satisfied: boolean }) => {
      h.answers.push(answer);
      f.world.emit({ event: 'floor-too-low', projectId, personId: `pid1_${'A'.repeat(43)}`, deviceId: createDeviceKey(cryptoRandom).deviceId, floor: n, statement } as never);
      await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json.floor?.floor === n && h.answers.length === 0, 3000, `floor ${n} in the view`);
    };
    const said = () => f.ctx.notifications!.pending().items.filter((n) => n.title === '“Archive” needs you').length;
    await floor(41, { notice: false, satisfied: true });
    expect(said()).toBe(0);
    await floor(42, { notice: true, satisfied: false });
    await until(() => said() === 1, 2000, 'the first notice');
    // the host repeats the same floor on every reconnect: the identity service's own once-per-value may be lost with a
    // restart, so the service's own record holds it
    await floor(42, { notice: true, satisfied: false });
    expect(said()).toBe(1);
    await floor(43, { notice: true, satisfied: false });
    await until(() => said() === 2, 2000, 'a notice for a new floor');
  }, T);
});

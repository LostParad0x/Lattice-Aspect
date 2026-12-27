import { describe, expect, it, vi } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import { NotificationCenter, connectNotifications } from '../notifications/center.js';
import { LOOKING_MS, SeenMarks } from '../notifications/seen.js';

/**
 * Done until seen (2026-11-06, Herdr H4; pattern after herdr-app 207dbdc (Apache-2.0), model.rs and docs/labels.md): a
 * session's ended turn stays new until its conversation is drawn in a focused, visible window, and a "replied" notice is
 * left out while it is.
 */

const T0 = Date.parse('2026-11-06T12:00:00.000Z');
const KEY = 'codex:ms_builder1';

function rig(dir = tmpDir('aos-seen-')) {
  const clock = { t: T0 };
  const center = new NotificationCenter(dir, {}, { now: () => clock.t });
  const managed: { turnEnded?: (s: unknown, a: unknown, t: unknown) => void } = {};
  connectNotifications(center, managed as never, { deliveryOf: () => undefined, runHalted: undefined } as never);
  let n = 0;
  const end = (state = 'done') => managed.turnEnded!({ key: KEY, title: 'Builder' }, { id: `act_${++n}`, kind: 'send', key: `k${n}` }, { state, resultText: 'Done.' });
  const isNew = () => { const m = center.seen.all()[KEY.toLowerCase()]; return !!m && m.turn > m.seenTurn; };
  return { center, clock, end, isNew, dir };
}

describe('done until seen', () => {
  it('a turn that ends while its conversation is hidden stays new until it is shown in a focused window', () => {
    const { center, clock, end, isNew } = rig();
    end();
    expect(isNew()).toBe(true);
    expect(center.pending().items.map((n) => n.title)).toEqual(['Builder replied']);
    // a minute later, still not looked at (the page says nothing for a hidden tab, a minimized or unfocused window)
    clock.t += 60_000;
    expect(isNew()).toBe(true);
    // shown in a focused window: the page says so, and it is seen
    center.seen.look(KEY);
    expect(isNew()).toBe(false);
    expect(center.seen.all()[KEY.toLowerCase()]).toMatchObject({ turn: 1, seenTurn: 1, state: 'done' });
  });

  it('a turn that ends while its conversation is visible in a focused window is never new and raises no notice', () => {
    const { center, clock, end, isNew } = rig();
    center.seen.look(KEY);
    clock.t += 4000;
    center.seen.look(KEY);
    clock.t += 3000;
    end();
    expect(isNew()).toBe(false);
    expect(center.pending().items).toEqual([]);
    // the window was minimized (or lost the focus): the page stops saying so, and after about 10 s a turn is news again
    clock.t += LOOKING_MS + 1;
    end('failed');
    expect(isNew()).toBe(true);
    expect(center.pending().items.map((n) => n.title)).toEqual(['Builder: the reply failed']);
    expect(center.seen.all()[KEY.toLowerCase()]).toMatchObject({ turn: 2, seenTurn: 1, state: 'failed' });
  });

  it('never lowers what was seen, keeps the marks across a restart, and refuses what is not a session key', () => {
    const dir = tmpDir('aos-seen-');
    const clock = { t: T0 };
    const marks = new SeenMarks(dir, { now: () => clock.t });
    marks.turnEnded(KEY, 'done');
    marks.turnEnded(KEY, 'done');
    marks.look(KEY);
    marks.turnEnded(KEY, 'done');
    expect(marks.all()[KEY.toLowerCase()]).toMatchObject({ turn: 3, seenTurn: 3 });
    clock.t += LOOKING_MS + 1;
    marks.turnEnded(KEY, 'done');
    const again = new SeenMarks(dir, { now: () => clock.t });
    expect(again.all()[KEY.toLowerCase()]).toMatchObject({ turn: 4, seenTurn: 3 });
    // looking is not kept across a restart: only seen turns are
    expect(again.lookingAt(KEY)).toBe(false);
    expect(marks.turnEnded('not a key', 'done')).toBeUndefined();
    expect(marks.look('../../etc')).toBeUndefined();
  });

  it('the page reads the marks and says what it shows through the page key; nothing reaches a provider or a session', async () => {
    const { app, ctx } = testApp();
    const send = vi.spyOn(ctx.agents.managed!, 'send');
    // the marks are the core's since upgrade plan 5.2 (ctx.seen, shared with the notification center while it is on), so
    // this holds with the Notifications module off too
    const notify = ctx.notifications ? vi.spyOn(ctx.notifications, 'turnEnded') : undefined;
    expect(ctx.notifications?.seen ?? ctx.seen).toBe(ctx.seen);
    ctx.seen.turnEnded(KEY, 'done');
    expect((await call(app, 'GET', '/api/seen')).json.marks[KEY.toLowerCase()]).toMatchObject({ turn: 1, seenTurn: 0 });
    expect((await call(app, 'POST', '/api/seen', { key: KEY }, { cookie: '' })).status).toBe(403);
    expect((await call(app, 'POST', '/api/seen', { key: 'no key' })).status).toBe(400);
    expect((await call(app, 'POST', '/api/seen', { key: KEY, read: true })).status).toBe(400);
    const r = await call(app, 'POST', '/api/seen', { key: KEY });
    expect(r.status).toBe(200);
    expect(r.json.mark).toMatchObject({ turn: 1, seenTurn: 1 });
    expect(ctx.seen.lookingAt(KEY)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    if (notify) expect(notify).not.toHaveBeenCalled();
  });
});

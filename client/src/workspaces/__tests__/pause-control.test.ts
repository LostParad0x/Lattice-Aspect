import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyCounts, pauseSummary, type PauseLevel, type PauseStatus, type PauseWork, type PauseWorkState } from '@shared/pause';
import { PauseView } from '../PauseControl';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10): the control's panel as drawn from the service's one answer. It lists
 * what runs and what is held with who started it, shows sessions the app only observes as not ours to stop, and never
 * ends anything without a confirmation that names exactly what would end.
 */
const NOW = Date.parse('2026-11-10T12:00:00Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const ROBIN = 'Robin (in Lattice Aspect on this PC)';
const OWNED = 'its runtime (PID 700901 runtime.exe) and everything that runtime started, as one Windows job of its own';
const piece = (id: string, state: PauseWorkState, extra: Partial<PauseWork> = {}): PauseWork => ({ id: `managed:${id}`, kind: 'managed-turn', title: `Agent ${id.toUpperCase()}`, state, startedBy: 'You', since: at(5), ...extra });
function status(level: PauseLevel, items: PauseWork[], extra: Partial<PauseStatus> = {}): PauseStatus {
  const counts = emptyCounts();
  for (const w of items) counts[w.state]++;
  return { level, ...(level !== 'off' ? { since: at(3), by: ROBIN, holding: 'Lattice Aspect is paused.' } : {}), work: items, counts, observed: { sessions: [], more: 0 }, log: [], checkedAt: at(0), ...extra };
}
const render = (s?: PauseStatus, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(PauseView, { status: s, now: NOW, onLevel: () => undefined, onForce: () => undefined, ...props }));
/** The text of the page, without its markup. */
const words = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => words(m[1]!).trim());

describe('the pause control\'s panel', () => {
  it('while nothing is paused it offers the three levels, says what holding does, and has nothing to release', () => {
    const html = render(status('off', []));
    expect(words(html)).toContain('Pause everything Running');
    expect(words(html)).toContain('Work starts as usual. Conversations Lattice Aspect didn’t start are never paused or stopped from here.');
    expect(buttons(html)).toEqual(['Hold new work', 'Let work finish', 'Cancel work in flight']);
    expect(html).toMatch(/<button class="btn sm primary" aria-pressed="false"[^>]*>Hold new work<\/button>/);
    expect(words(html)).toContain('Lattice Aspect runs nothing now and holds nothing.');
    expect(html).not.toContain('Force');
  });

  it('holding: lists what is in flight and what is held, each with who started it and why it is in that state, and offers the release', () => {
    const html = render(status('hold', [
      piece('a', 'running', { startedBy: 'The Team Run of team "Builders", which you started' }),
      piece('b', 'held', { kind: 'queued-message', startedBy: 'Aura (ChatGPT), through the MCP gateway', detail: 'Held by the pause; it goes out when the pause is released.' }),
      piece('c', 'held', { kind: 'room-delivery', title: '@reviewer in Builders', startedBy: 'You (a message in team "Builders")', detail: 'Lattice Aspect is paused. This is delivered when the pause is released.' }),
    ]));
    const text = words(html);
    expect(text).toContain('Pause everything Holding new work');
    expect(text).toContain(`Nothing new starts. Work in flight carries on, and held work is kept until you release it. Set by ${ROBIN}, 3 min ago.`);
    expect(text).toContain('1 piece of work still in flight.');
    expect(text).toContain('In flight 1');
    expect(text).toContain('Agent A Running Agent reply · Started by: The Team Run of team "Builders", which you started · for 5 min');
    expect(text).toContain('Held 2 Each goes out when you release the pause.');
    expect(text).toContain('Agent B Held Queued message · Started by: Aura (ChatGPT), through the MCP gateway');
    expect(text).toContain('@reviewer in Builders Held Conversation delivery · Started by: You (a message in team "Builders")');
    expect(text).toContain('This is delivered when the pause is released.');
    expect(buttons(html)).toEqual(['Hold new work', 'Let work finish', 'Cancel work in flight', 'Release']);
    expect(html).toMatch(/<button class="btn sm" aria-pressed="true"[^>]*>Hold new work<\/button>/);
    expect(html).toMatch(/<button class="btn sm primary"[^>]*>Release<\/button>/);
    // a forced end is not on offer at this level
    expect(html).not.toContain('Force');
  });

  it('draining: says what is still in flight, then when the last piece ended', () => {
    const running = render(status('drain', [piece('a', 'draining'), piece('b', 'stopped', { endedAt: at(1), outcome: 'finished', detail: 'It finished.' })]));
    expect(words(running)).toContain('1 piece of work still in flight.');
    expect(words(running)).toContain('Agent A Running, awaited');
    expect(words(running)).toContain('Stopped during this pause 1 None of these starts again unless you start it. Agent B Stopped Agent reply · Started by: You · stopped 60 s ago It finished.');
    const done = words(render(status('drain', [piece('b', 'stopped', { endedAt: at(1), outcome: 'finished' })], { drained: { at: at(1), last: 'Agent B' } })));
    expect(done).toMatch(/Nothing is in flight\. The last piece ended at \S+( [AP]M)?: Agent B\./);
    expect(words(render(status('hold', [], { drained: { at: at(3) } })))).toContain('Nothing is in flight.');
  });

  it('cancel asks first, saying what it asks to stop and that nothing is ended by force', () => {
    const html = render(status('hold', [piece('a', 'running'), piece('b', 'running')]), { confirm: 'cancel' });
    const text = words(html);
    expect(text).toContain('Ask 2 pieces of work to stop? Each one is asked to stop in the way its AI tool allows. Nothing is ended by force.');
    expect(text).toContain('Nothing cancelled starts again unless you start it.');
    expect(html).toMatch(/<ul class="pz-names"><li>Agent A<\/li><li>Agent B<\/li><\/ul>/);
    expect(buttons(html)).toEqual(['Hold new work', 'Let work finish', 'Cancel work in flight', 'Release', 'Not now', 'Ask them to stop']);
    expect(words(render(status('hold', []), { confirm: 'cancel' }))).toContain('Nothing is in flight now.');
  });

  it('cancelling: shows what was asked and has not stopped, and offers Force only as a question', () => {
    const html = render(status('cancel', [piece('a', 'cancelling', { detail: 'Asked to stop at 11:59 (interrupt sent to its runtime); not stopped yet.', force: { ok: true, ends: OWNED } })]));
    expect(words(html)).toContain('Agent A Asked to stop');
    expect(words(html)).toContain('1 piece did not stop and can be ended by force.');
    expect(buttons(html)).toContain('Force…');
    // nothing about what would end is acted on until the question is open and answered
    expect(html).not.toContain('End 1 process by force');
    expect(words(render(status('cancel', [piece('a', 'cancelling', { force: { ok: false, why: 'it was asked to stop 2 s ago and is given 10 s to stop by itself' } })])))).toContain('Nothing in flight can be ended by force yet.');
    // with nothing in flight there is nothing to force
    expect(buttons(render(status('cancel', [])))).not.toContain('Force…');
  });

  it('Force names exactly what would end, with a tick each, and what would not end, with why', () => {
    const html = render(status('cancel', [
      piece('a', 'cancelling', { force: { ok: true, ends: OWNED } }),
      piece('b', 'cancelling', { force: { ok: false, why: 'its ownership cannot be verified (it does not run in a job of its own)' } }),
      piece('c', 'running', { kind: 'turn', title: 'Claude session aaaaaaaa: Fix the bug', force: { ok: true, ends: 'its CLI process (PID 4242), by the handle Lattice Aspect kept when it started it; what that process started is not ended' } }),
    ], { observed: { sessions: [{ key: 'claude:1', title: 'A session in a terminal', runtime: 'Claude', state: 'Working', where: 'a terminal' }], more: 0 } }), { confirm: 'force' });
    const text = words(html);
    expect(text).toContain('End by force what did not stop? The app stops only programs it started and can confirm, and checks each one again just before.');
    expect(text).toContain(`Agent A : ends ${OWNED}`);
    expect(text).toContain('Claude session aaaaaaaa: Fix the bug : ends its CLI process (PID 4242), by the handle Lattice Aspect kept when it started it');
    expect(text).toContain('Not ended, whatever you choose: Agent B : its ownership cannot be verified (it does not run in a job of its own)');
    expect(html.match(/<input type="checkbox" checked=""\/>/g)).toHaveLength(2);
    expect(buttons(html).slice(-2)).toEqual(['Not now', 'End 2 processes by force']);
    // the observed session is listed apart, and is not among what can be ticked
    expect(text).toContain('Not ours to stop 1 Lattice Aspect didn’t start these conversations. It shows them but never stops them, at any pause level. A session in a terminal Working Claude · in a terminal');
    expect(html.slice(html.indexOf('End by force what did not stop?'), html.indexOf('Not ours to stop'))).not.toContain('A session in a terminal');
    // nothing forceable: the confirmation can end nothing
    const none = render(status('cancel', [piece('b', 'cancelling', { force: { ok: false, why: 'its ownership cannot be verified (its exact identity was not recorded)' } })]), { confirm: 'force' });
    expect(words(none)).toContain('Nothing in flight can be ended by force now.');
    expect(none).toMatch(/<button class="btn sm danger" disabled="">Nothing to end<\/button>/);
  });

  it('says what a forced end did and what it refused', () => {
    const s = status('force', [piece('a', 'stopped', { endedAt: at(0), outcome: 'was interrupted' })]);
    const html = words(render(s, { forced: { ended: [{ id: 'managed:a', title: 'Agent A', ends: OWNED }], refused: [{ id: 'claude:1', title: 'A session in a terminal', why: 'Lattice Aspect did not start it, so it is not ours to stop' }], status: s } }));
    expect(html).toContain('Pause everything Forced');
    expect(html).toContain('Ended by force: Agent A. Refused: A session in a terminal (Lattice Aspect did not start it, so it is not ours to stop).');
  });

  it('says so when the pause was restored at start, could not be saved, could not read a service, or does not hold the PC\'s heavy jobs', () => {
    const html = words(render(status('hold', [], { restored: true, notSaved: 'The pause level could not be saved (EPERM). It applies now; a restart would not remember it.', unread: ['managed: its store is closed'], leases: { held: false, reason: 'This copy of Lattice Aspect has no scripts/job-lease.mjs, so heavy jobs on this PC are not held.' } })));
    expect(html).toContain('Lattice Aspect was paused when it last closed, so it opened paused.');
    expect(html).toContain('The pause level could not be saved (EPERM). It applies now; a restart would not remember it.');
    expect(html).toContain('Not read for this list, so it is not the whole of it: managed: its store is closed.');
    expect(html).toContain('Heavy jobs on this PC aren’t paused: This copy of Lattice Aspect has no scripts/job-lease.mjs');
    expect(words(render(status('hold', [], { leases: { held: true } })))).toContain('Heavy jobs on this PC wait too. None that is waiting starts until you release the pause. One already running carries on.');
    expect(words(render(status('hold', [], { leases: { held: true, running: 1, waiting: 2 } })))).toContain('One already running carries on. Now 1 running and 2 waiting. System › Heavy jobs lists them.');
  });

  it('shows the newest changes of level: from what to what, by whom, and what was in flight and held', () => {
    const counts = { ...emptyCounts(), running: 2, held: 1 };
    const html = words(render(status('hold', [], { log: [{ at: at(9), by: 'Robin (from the tray menu)', from: 'off', to: 'drain', counts, running: [] }, { at: at(3), by: ROBIN, from: 'drain', to: 'hold', counts: emptyCounts(), running: [] }] })));
    expect(html).toContain(`Letting work finish to Holding new work, by ${ROBIN} · 0 pieces in flight, 0 held`);
    expect(html).toContain('Running to Letting work finish, by Robin (from the tray menu) · 2 pieces in flight, 1 held');
    expect(html.indexOf('Letting work finish to Holding new work')).toBeLessThan(html.indexOf('Running to Letting work finish'));
  });

  it('says when it is still reading and when the state cannot be read', () => {
    expect(words(render())).toContain('Pause everything Reading…');
    expect(words(render(undefined, { error: 'Service not reachable' }))).toContain('Service not reachable');
    expect(render(status('hold', []), { error: 'This action requires the current Lattice Aspect page.' })).toContain('role="alert"');
  });

  it('the state in a few words, as the status bar and the tray say it', () => {
    expect(pauseSummary(status('off', []))).toBe('Not paused');
    expect(pauseSummary(status('drain', [piece('a', 'draining'), piece('b', 'draining'), piece('c', 'held')]))).toBe('Paused (letting work finish) · 2 in flight · 1 held');
    expect(pauseSummary(status('hold', []))).toBe('Paused (holding new work) · nothing in flight');
  });
});

describe('where the control is, and how it changes anything', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

  it('is in the top bar, with its state in the status bar, and both read the one answer', () => {
    expect(read('TopBar.tsx')).toContain('<PauseControl />');
    expect(read('StatusBar.tsx')).toContain('<PauseStatusItem />');
    const source = read('PauseControl.tsx');
    expect(source).toContain('sharedQuery<PauseStatus>(() => wsApi.pause()');
    // one reading of the state: nothing else in the control asks the service what runs
    expect(source.match(/wsApi\.\w+/g)).toEqual(['wsApi.pause', 'wsApi.setPause', 'wsApi.forcePause']);
  });

  it('a change of level is a real action: it goes out with this start\'s approval token, and the reading is a GET', () => {
    const api = read('api.ts');
    expect(api).toContain(`pause: () => request<PauseStatus>('GET', '/api/pause'),`);
    expect(api).toContain(`setPause: (level: PauseSetLevel) => approved<PauseStatus>('POST', '/api/pause/level', { level, via: 'window' }),`);
    expect(api).toContain(`forcePause: (confirm: string[]) => approved<PauseForceResult>('POST', '/api/pause/force', { confirm, via: 'window' }),`);
    expect(api.match(/\/api\/pause/g)).toHaveLength(3);
  });
});

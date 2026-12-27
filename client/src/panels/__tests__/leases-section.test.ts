import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LeaseReport } from '@shared/leases';
import { LeasesView } from '../SystemPanel';

/** System › Heavy jobs (upgrade plan 1.1, 2026-11-10): who holds this PC's heavy-job lease, for how long, and who waits. */
const NOW = Date.parse('2026-11-10T12:00:00Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const classes = (exclusive: number, light: number) => [
  { name: 'exclusive', limit: 1, alone: true, about: 'One at a time.', held: exclusive },
  { name: 'light', limit: 3, alone: false, about: 'Up to three.', held: light },
];
const base = { available: true as const, dir: 'C:\\Users\\t\\.agentic-os\\leases', at: at(0), heartbeatMs: 5000, staleAfterMs: 60000 };
const busy: LeaseReport = {
  ...base, classes: classes(1, 0),
  leases: [{ id: 'a'.repeat(36), class: 'exclusive', pid: 4242, label: 'Orion: the full check', command: 'node scripts/check-isolated.mjs', cwd: 'C:\\Dev\\Agentic-OS', began: at(12), heartbeatAt: at(0), state: 'held', limitMs: 115 * 60_000,
    tookOver: [{ id: 'b'.repeat(36), class: 'exclusive', pid: 99, label: 'a probe', command: 'node probe.mjs', cwd: 'C:\\Temp', began: at(90), reason: 'its process (PID 99) is gone', at: at(12) }] }],
  waiters: [
    { id: 'c'.repeat(36), class: 'light', pid: 5151, label: 'Codex: the fast check', command: 'node scripts/check-fast.mjs', cwd: 'C:\\Dev\\Other', since: at(3), position: 1 },
    { id: 'd'.repeat(36), class: 'exclusive', pid: 6161, label: '', command: 'npm test', cwd: 'C:\\Dev\\Third', since: at(1), position: 2 },
  ],
  recent: [{ at: at(12), event: 'recovered', id: 'b'.repeat(36), class: 'exclusive', pid: 99, label: 'a probe', reason: 'its process (PID 99) is gone' }, { at: at(12), event: 'granted', class: 'exclusive', pid: 4242, label: 'Orion: the full check' }],
};
const render = (report?: LeaseReport, error?: string) => renderToStaticMarkup(createElement(LeasesView, { report, error, now: NOW }));

describe('System › Heavy jobs', () => {
  it('shows who holds the lease, with what, where and for how long, and what it took over', () => {
    const html = render(busy);
    for (const text of ['Heavy jobs on this PC', 'Orion: the full check', 'exclusive, for 12 min', 'PID 4242', 'time limit 1.9 h', 'node scripts/check-isolated.mjs', 'C:\\Dev\\Agentic-OS', '12 min ago', 'PID 99 (exclusive, a probe): its process (PID 99) is gone', 'exclusive: 1 of 1 · light: 0 of 3']) expect(html).toContain(text);
  });

  it('lists the waiters, next first, each with how long it has waited', () => {
    const html = render(busy);
    expect(html).toContain('Waiting, next to run first');
    expect(html.indexOf('1. Codex: the fast check')).toBeGreaterThan(0);
    expect(html.indexOf('2. npm test')).toBeGreaterThan(html.indexOf('1. Codex: the fast check'));
    expect(html).toContain('light, waiting 3 min');
    expect(html).toContain('exclusive, waiting 60 s');
    expect(html).toContain('PID 5151 · node scripts/check-fast.mjs · C:\\Dev\\Other');
  });

  it('says a lease whose process ended, or went silent, is not really held, and that the next job clears it', () => {
    const gone = render({ ...base, classes: classes(0, 0), waiters: [], recent: [], leases: [{ ...busy.leases[0]!, state: 'gone', note: 'its process (PID 4242) is gone', tookOver: undefined }] });
    expect(gone).toContain('exclusive, its process has ended');
    expect(gone).toContain('its process (PID 4242) is gone. The next heavy job to start clears it.');
    const silent = render({ ...base, classes: classes(1, 0), waiters: [], recent: [], leases: [{ ...busy.leases[0]!, state: 'silent', note: 'no heartbeat for 80 s (its limit is 60 s)', tookOver: undefined }] });
    expect(silent).toContain('exclusive, not responding');
    expect(silent).toContain('no heartbeat for 80 s (its limit is 60 s). It is cleared if it stays quiet.');
  });

  it('says a recent takeover in words, and nothing of older ones', () => {
    expect(render(busy)).toContain('PID 99 (exclusive, a probe) held a place no running job was using (its process (PID 99) is gone).');
    const old = render({ ...busy, recent: [{ ...busy.recent[0]!, at: at(60 * 30) }] });
    expect(old).not.toContain('held a place no running job was using');
  });

  it('says when nothing heavy runs, when it is still reading, and when the leases cannot be read', () => {
    const idle = render({ ...base, classes: classes(0, 0), leases: [], waiters: [], recent: [] });
    expect(idle).toContain('No heavy job is running.');
    expect(idle).not.toContain('Waiting, next to run first');
    expect(render()).toContain('Reading…');
    expect(render(undefined, 'Service not reachable')).toContain('Service not reachable');
    expect(render({ available: false, at: at(0), reason: 'The heavy-job leases cannot be read: this copy of Lattice Aspect has no scripts/job-lease.mjs.' })).toContain('this copy of Lattice Aspect has no scripts/job-lease.mjs');
  });

  it('is shown only: no button, link or field anywhere in it, and the panel reads it with a GET', () => {
    for (const html of [render(busy), render({ ...base, classes: classes(0, 0), leases: [], waiters: [], recent: [] })]) expect(html).not.toMatch(/<(button|a|input|select|textarea|form)\b/);
    const panel = fs.readFileSync(path.resolve(__dirname, '../SystemPanel.tsx'), 'utf8'), api = fs.readFileSync(path.resolve(__dirname, '../../workspaces/api.ts'), 'utf8');
    expect(panel).toContain('{showDiagnostics && <LeasesSection visible={visible} />}');
    expect(api).toContain(`leases: () => request<LeaseReport>('GET', '/api/system/leases'),`);
    expect(api.match(/\/api\/system\/leases/g)).toHaveLength(1);
  });
});

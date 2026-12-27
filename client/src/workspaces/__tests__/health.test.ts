import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { emptyHealthCounts, worstHealth, type HealthReport, type HealthRow } from '@shared/health';
import { NOTICE_KINDS, parseTarget } from '@shared/notifications';
import { HealthDotView, HealthView, healthTitle } from '../Health';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): the status bar's dot and the Health list at the top of System, as
 * rendered markup. Neither has been seen in the app or a browser by this test.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => fs.readFileSync(path.resolve(here, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
const AT = '2026-11-10T12:00:00.000Z';
const row = (id: string, state: HealthRow['state'], sentence: string, fix?: string): HealthRow => ({ id, check: id.split(':')[0]!, title: `T ${id}`, state, sentence, ...(fix ? { fix } : {}), ranAt: AT });
function report(rows: HealthRow[]): HealthReport {
  const counts = emptyHealthCounts();
  for (const r of rows) counts[r.state]++;
  const order = ['failing', 'warning', 'unknown', 'ok'];
  return { checkedAt: AT, state: worstHealth(rows), counts, rows: [...rows].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)), checks: [], running: false };
}
const fine = [row('vault', 'ok', 'The vault can be reached.'), row('pause', 'ok', 'Lattice Aspect is not paused.'), row('news:openai', 'ok', 'OpenAI: 5 headlines.')];
const warned = report([...fine, row('gateway-keys:nova', 'warning', 'The key of “nova” lapses on 2026-11-26, in 6 days.', 'Run “node scripts/rotate-nova-key.mjs”.'), row('usage:claude', 'warning', 'Claude’s usage figure is from 9 h ago.', 'Paste the statusLine entry.')]);
const failed = report([...fine, row('gateway-keys:nova', 'warning', 'The key of “nova” lapses on 2026-11-26, in 6 days.', 'Run “node scripts/rotate-nova-key.mjs”.'), row('runtimes:codex', 'failing', 'Codex here reports “codex-cli 0.167.0”, and its adapter accepts 0.160.0.', 'Install that release.'), row('leases', 'unknown', 'The heavy-job leases cannot be read.')]);

const dot = (r?: HealthReport, error?: string, open = true) => renderToStaticMarkup(createElement(HealthDotView, { report: r, error, ...(open ? { onOpen: () => undefined } : {}) }));
const section = (r?: HealthReport, extra: { error?: string; busy?: string; run?: boolean } = {}) => renderToStaticMarkup(createElement(HealthView, { report: r, error: extra.error, busy: extra.busy, ...(extra.run === false ? {} : { onRun: () => undefined }) }));

describe('the status bar\'s health dot', () => {
  it('is quiet when all is well: a plain dot, no count, no signal colour', () => {
    const html = dot(report(fine));
    expect(html).toContain('class="ide-st-item hl-st quiet"');
    expect(html).toContain('class="hl-dot"');
    expect(html).not.toContain('hl-dot-n');
    expect(html).not.toMatch(/hl-st (warning|failing)/);
    expect(html).toContain('aria-label="Health: All clear. Opens the Health list in the System panel."');
    // what could not be checked does not light it either
    expect(dot(report([...fine, row('leases', 'unknown', 'Not readable.')]))).toContain('hl-st quiet');
  });

  it('is amber for a warning, with how many', () => {
    const html = dot(warned);
    expect(html).toContain('class="ide-st-item hl-st warning"');
    expect(html).toContain('<span class="hl-dot-n">2</span>');
    expect(html).toContain('aria-label="Health: 2 warnings. Opens the Health list in the System panel."');
    expect(html).not.toContain('hl-st failing');
  });

  it('is red for a failure, whatever else warns', () => {
    const html = dot(failed);
    expect(html).toContain('class="ide-st-item hl-st failing"');
    expect(html).toContain('<span class="hl-dot-n">2</span>');
    expect(html).toContain('aria-label="Health: 1 failing · 1 warning. Opens the Health list in the System panel."');
  });

  it('is a button that opens the list, and says on hover what is wrong, failing first', () => {
    expect(dot(failed)).toMatch(/^<button class="ide-st-item hl-st failing"/);
    expect(dot(failed, undefined, false)).toMatch(/^<span class="ide-st-item hl-st failing"/);
    expect(healthTitle(failed)).toBe(['Health: 1 failing · 1 warning', 'T runtimes:codex: Codex here reports “codex-cli 0.167.0”, and its adapter accepts 0.160.0.', 'T gateway-keys:nova: The key of “nova” lapses on 2026-11-26, in 6 days.'].join('\n'));
    expect(healthTitle(report(fine))).toBe('Health: All clear');
    expect(healthTitle(undefined, 'no answer')).toBe('The health list could not be read: no answer');
  });

  it('shows nothing before the first read, and stays quiet when a read fails with nothing known', () => {
    expect(dot(undefined)).toBe('');
    expect(dot(undefined, 'no answer')).toContain('hl-st quiet');
    expect(dot(report([]))).toContain('hl-st quiet');
  });

  it('sits in the status bar, and uses only the signal tokens the rest of the app uses', () => {
    const bar = source('workspaces/StatusBar.tsx');
    expect(bar).toContain("import { HealthDot } from './Health';");
    expect(bar).toContain('<HealthDot />');
    const frame = source('styles/ide-frame.css'), tools = source('styles/tools.css');
    const mine = (css: string) => css.split('\n').filter((l, i, all) => /\.hl-|\.hl\b/.test(all.slice(Math.max(0, i - 12), i + 1).join('\n'))).join('\n');
    // amber and red come from --warn and --danger (or the status bar's own red and the pause line's amber); no colour of its own
    const colours = new Set([...`${mine(frame)}\n${mine(tools)}`.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase()));
    for (const c of colours) expect(['#ffd08a', '#ffe0b0']).toContain(c);
    expect(frame).toContain('.hl-st.warning .hl-dot {\n  background: var(--warn);');
    expect(frame).toContain('.hl-st.failing .hl-dot {\n  background: var(--danger);');
  });
});

describe('System › Health', () => {
  it('keeps disabled services out of the successful count and the warning list', () => {
    const off = { ...row('usage:claude', 'ok', 'Reading is disabled.'), off: true as const };
    const html = section(report([...fine, off]));
    expect(html).toContain('All clear: 3 checks fine.');
    expect(html).toContain('<summary>Off (1)</summary>');
    expect(html).toContain('Reading is disabled.');
    expect(html).not.toContain('What needs a look');
    expect(section(report([off]))).not.toContain('All clear');
    expect(section(report([...warned.rows, off]))).toContain('What needs a look');
  });

  it('says "all clear" in one line when nothing is wrong, with what was checked folded away', () => {
    const html = section(report(fine));
    expect(html).toContain('All clear: 3 checks fine.');
    expect(html).not.toContain('hl-list');
    expect(html).not.toContain('hl-fix');
    expect(html).toContain('<summary>What was checked</summary>');
    expect(html).toContain('aria-label="Health"');
    expect(section(report([fine[0]!]))).toContain('All clear: 1 check fine.');
  });

  it('lists what is failing first, then the warnings, then what is not known, each with its sentence and fix line', () => {
    const html = section(failed);
    const at = (text: string) => { const i = html.indexOf(text); expect(i, text).toBeGreaterThan(0); return i; };
    expect(at('T runtimes:codex')).toBeLessThan(at('T gateway-keys:nova'));
    expect(at('T gateway-keys:nova')).toBeLessThan(at('T leases'));
    expect(at('T leases')).toBeLessThan(at('<summary>3 fine</summary>'));
    expect(html).toContain('<li class="hl-row s-failing">');
    expect(html).toContain('<li class="hl-row s-warning">');
    expect(html).toContain('<li class="hl-row s-unknown">');
    expect(html).toContain('Codex here reports “codex-cli 0.167.0”, and its adapter accepts 0.160.0.');
    expect(html).toContain('<span class="hl-fix-word">Fix</span> Install that release.');
    expect(html).toContain('<span class="hl-fix-word">Fix</span> Run “node scripts/rotate-nova-key.mjs”.');
    expect(html).toContain('<span class="hl-state">Failing</span>');
    expect(html).toContain('<span class="hl-state">Warning</span>');
    expect(html).toContain('<span class="hl-state">Not known</span>');
    expect(html).toContain('<p class="hl-sum failing" role="status">1 failing · 1 warning · 1 not known · 3 fine</p>');
    expect(html).not.toContain('All clear');
    // a row with no fix has no fix line
    expect(html.match(/hl-fix-word/g)).toHaveLength(2);
  });

  it('says so when nothing fails but something could not be checked', () => {
    const html = section(report([...fine, row('leases', 'unknown', 'The heavy-job leases cannot be read.')]));
    expect(html).toContain('Nothing is failing · 1 not known · 3 fine');
    expect(html).not.toContain('All clear');
    expect(html).toContain('The heavy-job leases cannot be read.');
  });

  it('offers "run again" for one check and for all, and says while one runs', () => {
    const html = section(warned);
    expect(html.match(/class="hl-again"/g)).toHaveLength(2);
    expect(html).toContain('Run all again');
    expect(section(warned, { busy: 'usage' })).toContain('Checking…');
    expect(section(warned, { busy: 'all' })).toMatch(/<button class="btn sm hl-all" disabled=""[^>]*>.*Checking…/);
    // without the action (a reader that cannot ask) there is no button
    const plain = section(warned, { run: false });
    expect(plain).not.toContain('hl-again');
    expect(plain).not.toContain('Run all again');
  });

  it('says when nothing has run yet, while it reads, and when the read failed', () => {
    expect(section(report([]))).toContain('No check has run yet.');
    expect(section(undefined)).toContain('Reading…');
    expect(section(undefined, { error: 'The service did not answer.' })).toContain('The service did not answer.');
    const stale = section(warned, { error: 'timed out' });
    expect(stale).toContain('The latest read failed: timed out');
    expect(stale).toContain('T usage:claude'); // the last list stays on screen
  });

  it('is the first section of the System panel', () => {
    const panel = source('panels/SystemPanel.tsx');
    expect(panel).toContain("import { HealthSection } from '../workspaces/Health';");
    expect(panel.indexOf('<HealthSection visible={visible} />')).toBeGreaterThan(0);
    expect(panel.indexOf('<HealthSection visible={visible} />')).toBeLessThan(panel.indexOf('<section className="sy-sec" aria-label="Service health">'));
  });
});

describe('a health notification', () => {
  it('is a kind the desktop app shows and the page opens at the Health list', () => {
    expect(NOTICE_KINDS).toContain('health');
    expect(parseTarget({ kind: 'health' })).toEqual({ kind: 'health' });
    expect(parseTarget({ kind: 'health', extra: 'x' })).toEqual({ kind: 'health' });
    const open = source('notifications/open.ts');
    expect(open).toMatch(/case 'health':[\s\S]{0,200}openHealth\(\)/);
    expect(source('notifications/NotificationSettings.tsx')).toContain("{ key: 'health', label: 'Health warnings'");
  });
});

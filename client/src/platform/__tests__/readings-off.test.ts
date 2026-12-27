import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageHistoryReport, UsageSwitchOn } from '@shared/usage-pace';
import { readingsOff, readingsOffLine } from '../ReadingsOff';
import { SwitchOn } from '../SwitchOn';

/**
 * The usage readings that are switched off (2026-11-10): the navigation says how many in one line; how to switch each on
 * is shown in System, Usage and limits. Fixture reports only.
 */
const AT = '2026-11-10T12:00:00.000Z';
const CLAUDE_ON: UsageSwitchOn = { source: 'Claude Code status line', text: 'Switch on Claude Code’s status-line reading: add this to your Claude Code settings.', paste: '{"statusLine":{"type":"command","command":"node x.mjs"}}' };
const CODEX_ON: UsageSwitchOn = { source: 'Codex account read', text: 'Switch on Codex’s account read in config.json and restart Lattice Aspect.', configKey: 'providers.codexAccountUsage' };
const agent = (id: string, name: string, more: object = {}) => ({ id, name, ...more });
const report = (...agents: object[]): ConnectedUsageReport => ({ checkedAt: AT, staleAfterMs: 3_600_000, agents } as unknown as ConnectedUsageReport);
const history = (providers: Array<{ provider: 'claude' | 'codex'; switchOn?: UsageSwitchOn }>): UsageHistoryReport => ({ schemaVersion: 1, checkedAt: AT, keepDays: 60, staleAfterMs: 3_600_000, providers: providers.map((p) => ({ provider: p.provider, name: p.provider, windows: [], ...(p.switchOn ? { switchOn: p.switchOn } : {}) })) } as unknown as UsageHistoryReport);

describe('which readings are off', () => {
  it('each provider whose reading is switched off, with how to switch it on; a local model never', () => {
    const h = history([{ provider: 'claude', switchOn: CLAUDE_ON }, { provider: 'codex', switchOn: CODEX_ON }]);
    const off = readingsOff(report(agent('claude', 'Claude'), agent('codex', 'Codex'), agent('local', 'Local', { local: { kind: 'server' } })), h);
    expect(off.map((r) => [r.id, r.s.source])).toEqual([['claude', 'Claude Code status line'], ['codex', 'Codex account read']]);
  });

  it('none when every reading is on, or before anything was read', () => {
    expect(readingsOff(report(agent('claude', 'Claude')), history([{ provider: 'claude' }]))).toEqual([]);
    expect(readingsOff(undefined, undefined)).toEqual([]);
    expect(readingsOff(report(agent('claude', 'Claude')), undefined)).toEqual([]);
  });
});

describe('what the navigation says', () => {
  it('one short line, and nothing when none is off', () => {
    expect(readingsOffLine(0)).toBeUndefined();
    expect(readingsOffLine(1)).toBe('1 reading is off · how to switch on');
    expect(readingsOffLine(4)).toBe('4 readings are off · how to switch on');
    // the line never carries the paste or a path
    expect(readingsOffLine(2)).not.toMatch(/statusLine|config\.json|\{/);
  });
});

describe('the instructions, where they are shown', () => {
  it('the sentence, the exact paste and a copy button', () => {
    const html = renderToStaticMarkup(createElement(SwitchOn, { name: 'Claude', s: CLAUDE_ON }));
    expect(html).toContain('Claude: Switch on Claude Code’s status-line reading');
    expect(html).toContain('<code>{&quot;statusLine&quot;');
    expect(html).toContain('>Copy</button>');
  });
});

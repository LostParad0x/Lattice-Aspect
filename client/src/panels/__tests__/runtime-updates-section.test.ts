import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RuntimesReport } from '@shared/runtimes';
import type { AgentUpdate } from '@shared/agent-updates';
import { RuntimesView } from '../SystemPanel';

/** AI tools says each program's newest version and offers its update (the owner, 2026-12-23). */
const report = { checkedAt: '2026-12-23T00:00:00.000Z', runtimes: [{ key: 'claude', provider: 'claude', found: true, version: '2.1.332 (Claude Code)' }] } as unknown as RuntimesReport;
const draw = (more: Partial<AgentUpdate>) => renderToStaticMarkup(createElement(RuntimesView, { report, reload: () => undefined, updates: { checkedAt: report.checkedAt, programs: [{ key: 'claude', program: 'Claude Code', command: 'claude update', installed: '2.1.332', latest: '2.1.357', available: true, ...more }] } }));

describe('AI tools: updates', () => {
  it('offers the newer version, and says up to date with the version it is on now', () => {
    expect(draw({})).toMatch(/2\.1\.332 \(Claude Code\)[\s\S]*2\.1\.357 is available[\s\S]*aria-label="Update Claude Code to 2\.1\.357"/);
    const after = draw({ installed: '2.1.357', available: false });
    expect(after).toContain('up to date'); expect(after).toContain('>2.1.357<'); expect(after).not.toContain('2.1.332');
  });
  it('one that is updated by hand shows its command instead of a button, and an unread version says so', () => {
    const hand = draw({ byHand: 'Run it yourself.' });
    expect(hand).toContain('<code title="Run it yourself.">claude update</code>'); expect(hand).not.toContain('>Update<');
    expect(draw({ available: false, latest: undefined, problem: 'The newest version of Claude Code could not be read.' })).toContain('could not be read');
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { warmable, WARM_DELAY_MS, WARM_KEEP_MS } from '../warm';
import { AgentAccessView } from '../../trust/AgentAccessSettings';

/**
 * Start agents before you send (package C, 2026-11-13), the page's part: it asks only on a keystroke in the composer, once
 * and then at most every minute while typing on, never on a focus, a panel opening or a move; and the setting's row says
 * what it does and what it costs. The service decides everything else (server/__tests__/send-warm.test.ts).
 */
const source = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const none = () => undefined;

describe('the composer asks, never anything else', () => {
  it('asks only for a conversation a runtime may be started ahead for, and only with the setting on', () => {
    const s = (over: object = {}) => ({ provider: 'claude' as const, binding: { writer: 'os' as const, nativeId: 'native-1' }, config: { model: 'm', policy: 'review' as const, trustRuntime: true as const }, ...over }) as never;
    expect(warmable(s(), true)).toBe(true);
    expect(warmable(s(), false)).toBe(false);
    expect(warmable(s({ binding: { writer: 'os' } }), true)).toBe(false);
    expect(warmable(s({ binding: { writer: 'os', nativeId: 'n', nativeIdentityReserved: true } }), true)).toBe(false);
    for (const provider of ['codex', 'antigravity', 'local'] as const) expect(warmable(s({ provider }), true)).toBe(true);
    for (const provider of ['grok', 'cursor'] as const) expect(warmable(s({ provider }), true)).toBe(false);
  });

  it('is asked from the keystroke alone, after a short delay and then at most once a minute; the warm request is made in one place', () => {
    expect(WARM_DELAY_MS).toBeLessThanOrEqual(1000);
    expect(WARM_KEEP_MS).toBeGreaterThanOrEqual(30_000);
    const conversation = source('ManagedConversation.tsx');
    // the time of the last keystroke is set in the composer's onChange and nowhere else; no focus handler asks
    expect(conversation.match(/typedAt\.current = Date\.now\(\)/g)).toHaveLength(1);
    expect(conversation).toMatch(/onChange=\{\(e\) => \{ typedAt\.current = Date\.now\(\); draft\.edit\(e\.target\.value\); \}\}/);
    expect(conversation).not.toMatch(/onFocus=\{[^}]*warm/i);
    // the request itself is only in warm.ts (the hook), never in a panel's or a layout's code
    for (const rel of ['ManagedConversation.tsx', '../panels/ManagedPanels.tsx', '../workspaces/dock.ts']) {
      const file = path.join(__dirname, '..', rel);
      if (fs.existsSync(file)) expect(fs.readFileSync(file, 'utf8')).not.toMatch(/managedApi\.warm\(/);
    }
    expect(source('warm.ts')).toMatch(/managedApi\.warm\(id\)/);
  });
});

describe('the setting, in Settings › Agents and access', () => {
  const draw = (warmStart?: boolean) => renderToStaticMarkup(createElement(AgentAccessView, { defaults: {}, onWhole: none, onDefault: none, onWithdraw: none, onStart: none, ...(warmStart === undefined ? {} : { warmStart }), onWarm: none }));
  it('is on unless turned off, and says what it does and what it costs in one line', () => {
    const on = draw();
    expect(on).toContain('data-setting="agent-warm"');
    expect(on).toMatch(/<button aria-pressed="true"[^>]*>\s*On\s*<\/button>/);
    expect(on).toContain('One program per conversation you’re typing in, two at most, each closed after three idle minutes. Starting one doesn’t use the model.');
    const off = draw(false);
    expect(off).toMatch(/<button aria-pressed="true"[^>]*>\s*Off\s*<\/button>/);
    expect(off).toContain('Each agent’s AI tool starts when you send.');
  });
});

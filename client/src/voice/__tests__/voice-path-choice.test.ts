import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PathChoiceBody } from '../VoicePathChoice';

/** GPT-Live or Voice talk, chosen in the Voice panel (2026-12-25). */
const draw = (path: 'live' | 'talk', busy = false) => renderToStaticMarkup(createElement(PathChoiceBody, { path, busy, onPick: () => undefined }));
const button = (html: string, name: string) => new RegExp(`<button[^>]*>${name}</button>`).exec(html)?.[0] ?? '';

describe('the Voice panel’s choice of what holds a call', () => {
  it('names both, and marks the one in use', () => {
    expect(button(draw('live'), 'GPT-Live')).toContain('aria-pressed="true"');
    expect(button(draw('live'), 'Voice talk')).toContain('aria-pressed="false"');
    expect(button(draw('talk'), 'GPT-Live')).toContain('aria-pressed="false"');
    expect(button(draw('talk'), 'Voice talk')).toContain('aria-pressed="true"');
  });
  it('says what GPT-Live needs, and holds both buttons while a choice is saved', () => {
    expect(draw('live')).toContain('Codex signed in with ChatGPT');
    expect(draw('talk', true).match(/disabled=""/g)).toHaveLength(2);
  });
  it('stands in the panel above Voice setup’s card, which moves calls to Voice talk', () => {
    const panel = readFileSync(new URL('../VoicePanel.tsx', import.meta.url), 'utf8');
    expect(panel.indexOf('<VoicePathChoice')).toBeGreaterThan(0);
    expect(panel.indexOf('<VoicePathChoice')).toBeLessThan(panel.indexOf('<VoiceSetupSection'));
  });
});

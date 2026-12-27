import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CATEGORIES, SETTINGS, searchSettings, type SettingsScope } from '../settings/catalog';
import { StarterSettingView } from '../settings/pages';

/**
 * Start agents in the background (spawn package follow-up, 2026-11-13): one row on Settings › Advanced, one plain line of
 * what it does and what turning it off means, saved as the workspace preference `spawnStarter`: the owner's choice as given,
 * on or off, and the one shared default (SPAWN_STARTER_DEFAULT) until he has chosen (second review, 2026-11-14). Turned off
 * on the PC by its environment value, the row says so. The service reads it at every agent's start (server tests).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const ALL_ON: SettingsScope = { moduleOn: () => true, desktop: false, setup: true };
const none = () => undefined;

describe('Start agents in the background (Settings › Advanced)', () => {
  it('is one row with a switch and one line that says what it does and what turning it off means', () => {
    const on = renderToStaticMarkup(createElement(StarterSettingView, { on: true, onChange: none }));
    expect([...on.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1])).toEqual(['agent-starter']);
    expect(on).toMatch(/<input type="checkbox" role="switch" class="set-switch" aria-label="Start agents in the background"[^>]* checked=""/);
    expect(text(on)).toContain('Each agent starts without pausing the app. When this is off, each start can pause the app for up to a second.');
    // one line: no "What this does" behind it
    expect(on).not.toContain('set-more');
    const off = renderToStaticMarkup(createElement(StarterSettingView, { on: false, onChange: none }));
    expect(off).not.toMatch(/checked=""/);
    expect(text(off)).toContain('each start can pause the app for up to a second.');
    // turned off on this PC by its environment value (second review, B12): said on the row, and the switch cannot change it
    const forced = renderToStaticMarkup(createElement(StarterSettingView, { on: true, forcedOff: true, onChange: none }));
    expect(forced).not.toMatch(/checked=""/);
    expect(forced).toMatch(/disabled=""/);
    expect(text(forced)).toContain('This is off on this PC, whatever the switch says, because AGENTIC_OS_SPAWN_STARTER=off is set.');
  });

  it('sits on Advanced, is found by the words an owner would use, and is saved as spawnStarter only from the page', () => {
    expect(SETTINGS.find((s) => s.id === 'agent-starter')).toMatchObject({ category: 'advanced', name: 'Start agents in the background' });
    expect(CATEGORIES.find((c) => c.id === 'advanced')!.lead).toContain('how agents start');
    for (const q of ['starter', 'freeze', 'start agents']) expect(searchSettings(q, ALL_ON).flatMap((g) => g.hits.map((h) => h.id)), q).toContain('agent-starter');
    const pages = source('workspaces/settings/pages.tsx');
    // the owner's choice, or the shared default until he has chosen, as the service reads it; the switch saves exactly that
    expect(pages).toMatch(/const chosen = useApp\(\(s\) => s\.ws\?\.preferences\.spawnStarter\);/);
    expect(pages).toMatch(/on=\{chosen \?\? SPAWN_STARTER_DEFAULT\}/);
    expect(pages).toMatch(/useApp\(\(s\) => s\.ws\?\.spawnStarterForcedOff\) === true/);
    expect(pages).toMatch(/savePrefs\(\{ spawnStarter: v \}\)/);
    expect(pages).toMatch(/<SetLabel>Agents<\/SetLabel>\s*<SetGroup>\s*<StarterSetting \/>/);
  });
});

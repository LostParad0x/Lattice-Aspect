import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cpu } from 'lucide-react';
import { moduleStates } from '@shared/modules';
import type { IssueChange } from '../../queries/live';

/**
 * Local models as a section of its own (2026-11-22; docs/LOCAL-MODELS.md §20). The owner, on seeing it at the foot of
 * System: "why is that in settings at all?!". It is a panel type of its own, belonging to the Local models module, with
 * the tab (or the walk) as its parameter; a place in the navigation after Voice; every way in opens it; and System holds
 * nothing of it. Drawn and run against stand-ins: every panel the navigation, the palette or the walk would open is
 * recorded, nothing is fetched and nothing starts.
 */

const h = vi.hoisted(() => ({ opened: [] as Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> }));
vi.mock('../../workspaces/dock', () => {
  const main = { ws: () => undefined, open: (type: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => { h.opened.push([type, params, opts]); return 'p_new'; }, setParams: () => undefined, focus: () => undefined };
  return { dock: { open: main.open, focus: main.focus, setContext: () => undefined, api: undefined }, docks: { main } };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, _fn: (c: IssueChange) => void) => () => undefined }));

import { setModules, whereModuleOn } from '../../modules';
import { offeredPanelTypes, panelModuleOff, panelType, PANEL_TYPES } from '../registry';
import { FRAME_PLACES, LOCAL_MODELS_PLACE } from '../../workspaces/NavRail';
import { COMMANDS_BY_ID, paletteEntries, type CommandContext } from '../../workspaces/commands';
import LocalModelsPanel from '../LocalModelsPanel';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');
const off = () => setModules(moduleStates({ 'local-models': false }));

beforeEach(() => { h.opened.length = 0; });
afterEach(() => setModules(undefined));

describe('the Local models panel type', () => {
  it('is registered under Work with a chip for its icon, one per workspace, pinned, and belongs to the Local models module', () => {
    const def = panelType('local-models')!;
    expect(def).toMatchObject({ type: 'local-models', title: 'Local models', category: 'Work', module: 'local-models', multiplicity: 'directory', contexts: ['pinned'], defaultContext: 'pinned' });
    expect(def.icon).toBe(Cpu);
    expect(def.description).toMatch(/installs, downloads and starts nothing/);
    expect(offeredPanelTypes().map((t) => t.type)).toContain('local-models');
    expect(panelModuleOff('local-models')).toBeUndefined();
  });

  it('with the module off: offered nowhere, still a known type whose saved panel says the module is off', () => {
    off();
    expect(offeredPanelTypes().map((t) => t.type)).not.toContain('local-models');
    expect(PANEL_TYPES.map((t) => t.type)).toContain('local-models');
    expect(panelModuleOff('local-models', { localTab: 'engines' })).toBe('local-models');
  });

  it('its parameter is the tab shown or the walk, the values System carried for it; anything else is dropped', () => {
    const parse = panelType('local-models')!.parse;
    for (const t of ['hardware', 'engines', 'models', 'servers', 'setup']) expect(parse({ localTab: t })).toEqual({ localTab: t });
    expect(parse({})).toEqual({});
    expect(parse({ localTab: 'catalog' })).toEqual({});
    expect(parse({ localTab: 'engines', other: 1 })).toEqual({ localTab: 'engines' });
    expect(parse(null)).toEqual({});
  });

  it('draws the four tabs (2026-11-24): before the reports are read, a quiet reading line and no tab chosen (L1), whatever inner tab the workspace kept; Advanced holds the strip and its own tabs', () => {
    const render = (params: Record<string, unknown>) => renderToStaticMarkup(createElement(LocalModelsPanel, { panelId: 'p1', params, setParams: () => undefined, context: { mode: 'pinned' } as never, visible: false, active: false, setTitle: () => undefined, popout: false }));
    const html = render({ localTab: 'models' });
    expect(html.startsWith('<div class="sw-fill lm-panel"><section class="lm lm-places" aria-label="Local models"><header class="lm-head lm-top">')).toBe(true);
    expect(html).toMatch(/role="tablist" aria-label="Local models">.*>Recommended<.*>Find a model<.*>On this PC<.*>Advanced</);
    // no top tab chosen yet (Advanced's own inner tabs, kept in place hidden, keep theirs)
    expect(html.slice(html.indexOf('lm-place-tabs'), html.indexOf('</header>'))).not.toContain('aria-selected="true"');
    expect(html).toContain('Reading what is on this PC…');
    // the card and Find a model are kept in place but hidden (they read nothing until shown); no strip, no inner tabs
    expect(html).toMatch(/<div class="lm-place lm-place-rec" hidden="">[^]*Set up a local model in one click/);
    expect(html).toMatch(/<div class="lm-adv" hidden="">[^]*Local models tabs/);
    expect(html).toMatch(/<div class="lm-place lm-place-find" hidden="">[^]*Find a model on Hugging Face/);
    // opened on Advanced, the inner tab the workspace kept is shown, with the strip
    const adv = render({ localTab: 'models', localPlace: 'advanced' });
    expect(adv).toMatch(/aria-selected="true" aria-pressed="true">Advanced</);
    expect(adv).toMatch(/aria-selected="true" aria-pressed="true">Models</);
    expect(adv).toContain('New here? Set up a local model step by step.');
    // opened on the walk (Start here, the palette): Recommended, the card, with the walk waiting under Advanced
    expect(render({ localTab: 'setup' })).toMatch(/aria-selected="true" aria-pressed="true">Recommended</);
    // Find a model at the full width, alone
    const find = render({ localPlace: 'find' });
    expect(find).toContain('<div class="lm-place lm-place-find"><div>');
    expect(find).toContain('<div class="lm-place lm-place-rec" hidden="">');
  });

  it('choosing a tab sets the panel\'s own parameter and nothing else', () => {
    expect(source('panels/LocalModelsPanel.tsx')).toContain('onTab={(t) => setParams({ localTab: t })}');
  });
});

describe('Local models in the main navigation', () => {
  it('after Voice and Swarm and before Image and video and Files; opens the panel as its neighbours open theirs; hidden with the module off', () => {
    const ids = FRAME_PLACES.map((p) => p.id);
    expect(ids.slice(ids.indexOf('voice'), ids.indexOf('files') + 1)).toEqual([
      'voice',
      'swarm',
      'local-models',
      'local-media',
      'files',
    ]);
    expect(LOCAL_MODELS_PLACE).toMatchObject({ label: 'Local models', module: 'local-models', icon: Cpu });
    expect([LOCAL_MODELS_PLACE.match('local-models'), LOCAL_MODELS_PLACE.match('system')]).toEqual([true, false]);
    expect(LOCAL_MODELS_PLACE.shows({ id: 'p', type: 'local-models', params: {}, context: { mode: 'pinned' } } as never)).toBe(true);
    LOCAL_MODELS_PLACE.open(undefined, false);
    LOCAL_MODELS_PLACE.open(undefined, true);
    expect(h.opened).toEqual([['local-models', {}, {}], ['local-models', {}, { another: true }]]);
    expect(whereModuleOn(FRAME_PLACES).some((p) => p.id === 'local-models')).toBe(true);
    off();
    expect(whereModuleOn(FRAME_PLACES).map((p) => p.id)).not.toContain('local-models');
  });
});

describe('every way in opens the Local models panel', () => {
  const input = { workspaces: [{ id: 'ws_a', name: 'Alpha', projectId: null }], activeId: 'ws_a', snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: [], isMain: true, arrangement: 'landscape' as const, hasActivePanel: false, windowOf: () => undefined };

  it('the palette\'s Set up a local model opens it on the walk and brings it forward; with the module off it opens nothing', async () => {
    expect(paletteEntries({ ...input, localModels: true }).find((e) => e.cmd === 'local.setup')).toMatchObject({ label: 'Set up a local model', icon: 'panel:local-models' });
    const calls: unknown[][] = [];
    const ctx = { target: { open: (...a: unknown[]) => { calls.push(['open', ...a]); return 'p_lm'; }, focus: (id: string) => calls.push(['focus', id]) } } as unknown as CommandContext;
    const cmd = COMMANDS_BY_ID.get('local.setup')!;
    expect(cmd.about).not.toMatch(/System/);
    await cmd.run({}, ctx);
    expect(calls).toEqual([['open', 'local-models', { localTab: 'setup' }], ['focus', 'p_lm']]);
    off();
    calls.length = 0;
    expect(await cmd.run({}, ctx)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('Start here\'s Run a model on this PC and the first-run setup\'s Open Local models open it, never System', () => {
    const start = source('workspaces/StartHere.tsx');
    expect(start).toContain("dock.open('local-models', { localTab: 'setup' })");
    expect(start).not.toContain("dock.open('system'");
    expect(start).toContain('title="Opens Set up a local model in Local models.');
    const first = source('setup/FirstRunSetup.tsx');
    expect(first).toContain("if (dock.open('local-models')) return;");
    expect(first).not.toContain("dock.open('system'");
    expect(first).toContain('In the navigation, under Local models.');
  });

  it('the walk\'s own links (a tab, Change more settings) change this panel\'s tab, so they stay in it (under Advanced)', () => {
    const section = source('panels/LocalModels.tsx');
    expect(section).toContain('onMoreSettings={(p) => (setPrefill(p), pick(\'servers\'))} onTab={pick}');
    expect(section).toContain('const pick = (t: LocalTab) => (onTab ? onTab(t) : setOwn(t));');
  });
});

describe('System holds nothing of it', () => {
  it('no section, no heading, no pointer line; an old saved System panel with a Local models tab opens as it was', () => {
    const system = source('panels/SystemPanel.tsx');
    for (const gone of ['LocalModelsSection', 'LocalModels', 'localTab', 'Local models']) expect(system).not.toContain(gone);
    expect(system).toContain('export default function SystemPanel({ visible }: PanelProps) {');
    // its own sections are all still there, usage last before the PC's readings
    for (const kept of ['<HealthSection visible={visible} />', '<LeasesSection visible={visible} />', '<CheckoutsSection visible={visible} showSnapshots={showDiagnostics} />', '<RuntimesSection visible={visible} />', '<CrewUsageSection visible={visible} />', '<ClaudeStatusLineSection visible={visible} />']) expect(system).toContain(kept);
    // a workspace saved before carries System's localTab: it is dropped like any unknown key (no migration)
    expect(panelType('system')!.parse({ localTab: 'setup' })).toEqual({});
    expect(panelType('system')!.parse({ localTab: 'engines', x: 1 })).toEqual({});
  });
});

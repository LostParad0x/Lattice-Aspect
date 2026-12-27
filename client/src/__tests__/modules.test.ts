import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MODULE_IDS, moduleStates, type ModuleId } from '@shared/modules';
import { moduleOffNote, moduleOn, setModules, whereModuleOn } from '../modules';
import { knownPanelType, offeredPanelTypes, panelModuleOff, panelType, PANEL_TYPES } from '../panels/registry';

/**
 * The page's side of the optional modules (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): what belongs to a module
 * that is off is not offered anywhere a tool is listed, a panel of it already in a workspace is still a known panel
 * that says the module is off, and a service too old to report modules has them all on.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', rel), 'utf8');
const states = (off: ModuleId[]) => moduleStates(Object.fromEntries(off.map((id) => [id, false])));

afterEach(() => setModules(undefined));

describe('which modules are on', () => {
  it('all of them until the service says otherwise, and for a service that reports none', () => {
    for (const id of MODULE_IDS) expect(moduleOn(id)).toBe(true);
    setModules([]);
    for (const id of MODULE_IDS) expect(moduleOn(id)).toBe(true);
    expect(moduleOn(undefined)).toBe(true);
  });

  it('follows what GET /api/health reports, and goes back when it changes', () => {
    setModules(states(['graph', 'news']));
    expect(MODULE_IDS.filter((id) => !moduleOn(id))).toEqual(['graph', 'news']);
    expect(moduleOn(undefined)).toBe(true);
    setModules(states(['news']));
    expect(MODULE_IDS.filter((id) => !moduleOn(id))).toEqual(['news']);
  });

  it('says what a switched-off module is and the line that turns it back on', () => {
    expect(moduleOffNote('graph')).toBe('Graph is off. Turn it on in Settings › Modules, then restart Lattice Aspect.');
  });
});

describe('the Panel Library with a module off', () => {
  it('offers every tool while every module is on', () => {
    expect(offeredPanelTypes().map((t) => t.type)).toEqual(PANEL_TYPES.map((t) => t.type));
  });

  it('does not offer the Graph while its module is off, and offers it again when it is back on', () => {
    setModules(states(['graph']));
    const offered = offeredPanelTypes().map((t) => t.type);
    expect(offered).not.toContain('graph');
    expect(offered).toHaveLength(PANEL_TYPES.length - 1);
    expect(offered).toEqual(PANEL_TYPES.filter((t) => t.type !== 'graph').map((t) => t.type));
    setModules(states([]));
    expect(offeredPanelTypes().map((t) => t.type)).toContain('graph');
  });

  it('a Graph panel already in a workspace is still a known panel: its record is kept and it says the module is off', () => {
    setModules(states(['graph']));
    expect(knownPanelType('graph')).toBe(true);
    expect(panelType('graph')?.title).toBe('Graph');
    expect(panelModuleOff('graph')).toBe('graph');
    expect(panelModuleOff('memory')).toBeUndefined();
    expect(panelModuleOff('no-such-panel')).toBeUndefined();
    setModules(undefined);
    expect(panelModuleOff('graph')).toBeUndefined();
  });

  it('a module with no panel of its own changes nothing in the library', () => {
    setModules(states(['news']));
    expect(offeredPanelTypes()).toHaveLength(PANEL_TYPES.length);
  });

  it('every panel that names a module names a real one', () => {
    const tagged = PANEL_TYPES.filter((t) => t.module).map((t) => [t.type, t.module]);
    // upgrade plan 5.2: the Canvas, Live Activity and its Change preview, and Voice too; Issues (2026-11-19, package B1) and Releases (B2)
    // Local models, its own panel since 2026-11-22, and Image and video (cockpit plan M1, the same day)
    // Shared projects (2026-11-22, package 3A): its panel is the collaboration module's
    expect(tagged).toEqual([['issues', 'issues'], ['releases', 'issues'], ['shared-projects', 'collaboration'], ['shared-call', 'collaboration'], ['local-models', 'local-models'], ['local-media', 'local-media'], ['canvas', 'canvas'], ['activity', 'activity'], ['changes', 'activity'], ['graph', 'graph'], ['voice', 'voice']]);
    for (const [, id] of tagged) expect(MODULE_IDS).toContain(id);
  });
});

describe('anything else that lists by module', () => {
  it('keeps what belongs to no module and drops what belongs to one that is off (the navigation\'s places)', () => {
    const places: Array<{ id: string; module?: ModuleId }> = [{ id: 'agents' }, { id: 'voice', module: 'voice' }, { id: 'knowledge' }, { id: 'news', module: 'news' }];
    expect(whereModuleOn(places).map((p) => p.id)).toEqual(['agents', 'voice', 'knowledge', 'news']);
    setModules(states(['news']));
    expect(whereModuleOn(places).map((p) => p.id)).toEqual(['agents', 'voice', 'knowledge']);
  });
});

describe('every place that lists tools asks the filter', () => {
  it('the library, the palette, the "+" menus, the dock, the navigation, Home and the page\'s start', () => {
    // the beginner's shorter list (upgrade plan 5.4) and a search both start from the filtered list (beginner.ts listedTools)
    expect(source('workspaces/LibraryRail.tsx')).toContain('listedTools(offeredPanelTypes(), shown, needle)');
    expect(source('workspaces/LibraryRail.tsx')).not.toMatch(/\bPANEL_TYPES\b/);
    expect(source('workspaces/Palette.tsx')).toContain('panelTypes: offeredPanelTypes(),');
    expect(source('workspaces/DockHost.tsx')).toContain('for (const d of offeredPanelTypes().filter((x) => x.category === cat))');
    // the panel frame shows the off note in place of the tool, and the dock opens no tool of a module that is off
    expect(source('workspaces/DockHost.tsx')).toContain('reason: off ? moduleOffNote(off)');
    expect(source('workspaces/dock.ts')).toMatch(/const off = panelModuleOff\(type, params\);\s+if \(off\) \{\s+useApp\.getState\(\)\.toast\(moduleOffNote\(off\), 'warn'\);\s+return undefined;/);
    expect(source('workspaces/NavRail.tsx')).toContain('whereChannelOn(whereModuleOn(FRAME_PLACES), installChannel)');
    expect(source('workspaces/NavRail.tsx')).toContain('whereModuleOn(PLACES)');
    expect(source('workspaces/NavRail.tsx')).toContain('!panelModuleOff(pref) ? pref : \'memory\'');
    // Home neither shows nor asks for the news while its module is off
    expect(source('workspaces/Home.tsx')).toContain('useShared(newsQuery, newsOn)');
    expect(source('workspaces/Home.tsx')).toContain('{newsOn ? <News data={news}');
    // set before anything renders, from the same health answer the page already reads
    expect(source('store.ts')).toMatch(/setCrewNames\(health\.remoteAgents === true\);[\s\S]{0,160}setModules\(health\.modules\);[\s\S]{0,400}set\(\{ ready: true/);
  });
});

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_IDS, moduleStates, type ModuleId } from '@shared/modules';
import { BEGINNER_TOOLS } from '@shared/beginner';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { TEAM_RUNTIMES, DELEGATE_RUNTIMES } from '@shared/teams';
import { RUNTIME_KEYS } from '@shared/runtimes';
import { moduleOn, offeredChoices, offeredRuntimes, setModules } from '../modules';
import { offeredPanelTypes, panelModuleOff, PANEL_TYPES, UNAVAILABLE } from '../panels/registry';
import { listedTools } from '../workspaces/beginner';
import { DOOR_CUT_OFF, ModuleRow, PC_ONLY_NOTE } from '../workspaces/ModuleSettings';
import { moduleOffNote } from '../modules';
import type { ModuleSetting } from '@shared/modules';

/**
 * Upgrade plan 5.2 on the page (docs/MODULES.md): with a module off, nothing of it is offered (tools, places, Settings
 * sections, runtimes in a form, a starter's roles), nothing of it is asked in the background, the code that is costly to
 * load is not loaded, and a panel of it already in a workspace says so with a way to turn it on.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', rel), 'utf8');
const states = (off: readonly ModuleId[]) => moduleStates(Object.fromEntries(off.map((id) => [id, false])));
const ALL = [...MODULE_IDS];

afterEach(() => setModules(undefined));

describe('before the service has said which modules are on', () => {
  it('useModuleOn says off, so the frame starts nothing of a module, and says the answer once it comes', async () => {
    // a fresh copy of the module list, as a page has before store.ts load: the stand-in run found the top bar asking the
    // voice's and the door's status in that first moment with both modules off (the frame renders before the answer)
    vi.resetModules();
    const fresh = await import('../modules');
    const Probe = () => createElement('i', null, String(fresh.useModuleOn('voice')));
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<i>false</i>');
    fresh.setModules(moduleStates({ voice: false }));
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<i>false</i>');
    fresh.setModules(moduleStates({}));
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<i>true</i>');
    // an older service that reports no modules: all on, once it has answered
    fresh.setModules(undefined);
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<i>true</i>');
  });
});

describe('what is offered with modules off', () => {
  it('no tool of an off module is in the library, the palette or the "+" menus; the core\'s tools all are', () => {
    setModules(states(ALL));
    const offered = offeredPanelTypes().map((t) => t.type);
    for (const t of ['canvas', 'activity', 'changes', 'graph', 'voice', 'local-models']) expect(offered).not.toContain(t);
    expect(offered).toEqual(PANEL_TYPES.filter((t) => !t.module).map((t) => t.type));
    // the beginner's shorter list is all core: every one of its tools is still offered
    expect(listedTools(offeredPanelTypes(), new Set(BEGINNER_TOOLS)).listed.map((t) => t.type).sort()).toEqual([...BEGINNER_TOOLS].sort());
  });

  it('a team\'s own map is the core\'s: a Canvas panel scoped to a team still shows while the Canvas module is off', () => {
    setModules(states(['canvas']));
    expect(panelModuleOff('canvas')).toBe('canvas');
    expect(panelModuleOff('canvas', { scope: 'all' })).toBe('canvas');
    expect(panelModuleOff('canvas', { scope: 'project:p1' })).toBe('canvas');
    expect(panelModuleOff('canvas', { scope: `team:${'a'.repeat(32)}` })).toBeUndefined();
    // the team map's "Agents canvas" button leads to the module's Canvas, so it is offered only while that is on
    expect(source('panels/CanvasPanel.tsx')).toContain("{...(moduleOn('canvas') ? { leave: () => setParams(");
    expect(source('canvas/TeamCanvas.tsx')).toContain('{leave ? <button className="btn ghost sm" title="Show every agent\'s card instead" onClick={leave}>Agents canvas</button> : null}');
    setModules(states(['activity', 'voice']));
    expect([panelModuleOff('activity'), panelModuleOff('changes'), panelModuleOff('voice'), panelModuleOff('managed-activity')]).toEqual(['activity', 'activity', 'voice', undefined]);
  });

  it('Local is offered in no form and no starting point while Local models is off; every other runtime still is', () => {
    expect(offeredRuntimes(MANAGED_RUNTIMES)).toEqual([...MANAGED_RUNTIMES]);
    expect(offeredRuntimes(MANAGED_RUNTIMES)).toContain('opencode');
    setModules(states(['local-models']));
    expect(moduleOn('local-models')).toBe(false);
    expect(offeredRuntimes(MANAGED_RUNTIMES)).toEqual(MANAGED_RUNTIMES.filter((r) => r !== 'local'));
    expect(offeredRuntimes(MANAGED_RUNTIMES)).toContain('opencode');
    expect(offeredRuntimes(TEAM_RUNTIMES)).not.toContain('local');
    expect(offeredRuntimes(DELEGATE_RUNTIMES)).not.toContain('local');
    expect(offeredRuntimes(RUNTIME_KEYS)).toEqual(RUNTIME_KEYS.filter((k) => !k.startsWith('local-')));
    const choices = RUNTIME_KEYS.map((key) => ({ key, label: key }));
    expect(offeredChoices(choices).map((c) => c.key)).toEqual(RUNTIME_KEYS.filter((k) => !k.startsWith('local-')));
  });

  it('a panel of an off module keeps its record and says so in one line, with the way to turn it on', () => {
    expect(UNAVAILABLE.parse({ originalType: 'graph', module: 'graph', reason: 'x' })).toEqual({ originalType: 'graph', module: 'graph', reason: 'x' });
    expect(source('workspaces/DockHost.tsx')).toContain('panelModuleOff(rec.type, rec.params)');
    expect(source('workspaces/DockHost.tsx')).toContain('...(off ? { module: off } : {})');
    expect(source('panels/UnavailablePanel.tsx')).toContain("shellNavigator()?.openSettings('modules')");
    expect(source('panels/UnavailablePanel.tsx')).toContain('Turn it on in Settings');
    // a built-in starting point leaves such a tool out without a word; a saved one keeps the record
    expect(source('workspaces/dock.ts')).toMatch(/if \(panelModuleOff\(tp\.type, params\)\) continue;/);
  });
});

describe('Settings › Modules says what is true of each module', () => {
  const setting = (over: Partial<ModuleSetting>): ModuleSetting => ({ id: 'news', label: 'AI news', wired: true, on: true, next: true, about: 'Headlines on Home.', offStops: 'No feed is read.', newInstall: true, needs: [], uses: [], ...over });
  const row = (m: ModuleSetting, viaDoor = false) => renderToStaticMarkup(createElement(ModuleRow, { m, viaDoor, busy: false, set: () => undefined }));

  it('a module that did not start says why, in amber, and asks for no restart: nothing was changed', () => {
    const html = row(setting({ on: false, next: true, note: 'It did not start: its cache folder cannot be read', failed: 'its cache folder cannot be read.' }));
    expect(html).toContain('<p class="small sw-module-restart">It did not start: its cache folder cannot be read. It stays off until you restart Lattice Aspect. Restart to try again.</p>');
    expect(html).not.toContain('Restart to apply');
    // a switch changed for the next start still says so
    expect(row(setting({ on: true, next: false, nextWhy: 'file' }))).toContain('Restart to apply');
  });

  it('through the door: the door and the gateway are not turned on from here, and say why; the door says turning it off cuts this device off', () => {
    for (const id of ['remote', 'mcp-gateway'] as const) {
      const html = row(setting({ id, label: id, on: false, next: false, nextWhy: 'file', newInstall: false }), true);
      // its switch (an On button until the two-pane Settings, 2026-11-12) cannot be turned on, and its title says why
      expect(html).toMatch(new RegExp(`<input type="checkbox" role="switch" class="set-switch" aria-label="${id}" disabled="" title="You can only turn this on at the PC[^"]*"/>`));
      expect(html).toContain(PC_ONLY_NOTE);
      // on the PC the same row offers On
      expect(row(setting({ id, label: id, on: false, next: false, nextWhy: 'file', newInstall: false }))).not.toContain(PC_ONLY_NOTE);
    }
    // another module is turned on from the door as from the PC
    expect(row(setting({ on: false, next: false, nextWhy: 'file' }), true)).not.toContain(PC_ONLY_NOTE);
    expect(row(setting({ id: 'remote', label: 'Remote door' }), true)).toContain('If you turn it off from here, this device is cut off at the next start');
    expect(source('workspaces/ModuleSettings.tsx')).toContain("const cut = m.id === 'remote' && (report as ModuleSettingsReport).viaDoor ? ` ${DOOR_CUT_OFF}` : '';");
    expect(DOOR_CUT_OFF).toMatch(/cut off at the next start/);
  });

  it('a module switched off by AGENTIC_OS_MODULES_OFF says that variable, not Settings, in its panels', () => {
    setModules(moduleStates({ graph: false, news: false }, {}, { graph: 'env', news: 'file' }));
    expect(moduleOffNote('graph')).toBe('Graph is off because AGENTIC_OS_MODULES_OFF names it. Remove it from that variable, then restart Lattice Aspect.');
    expect(moduleOffNote('news')).toMatch(/^AI news is off\. Turn it on in Settings › Modules/);
  });
});

describe('every surface of a module asks whether it is on', () => {
  it('Settings: the Modules section, and each module\'s own section only while it is on, loaded only then', () => {
    const settings = source('workspaces/ShellSettings.tsx');
    expect(settings).toContain('<ModuleSettings focus={focus === \'modules\'} />');
    for (const [id, name] of [['notifications', 'NotificationSettings'], ['remote', 'RemoteAccess'], ['voice', 'VoiceSettings']]) {
      expect(settings).toContain(`moduleOn('${id}') ? <Suspense fallback={null}><${name}`);
      expect(settings).toMatch(new RegExp(`const ${name} = lazy\\(`));
      expect(settings).not.toMatch(new RegExp(`^import \\{ ${name} \\}`, 'm'));
    }
    const section = source('workspaces/ModuleSettings.tsx');
    expect(section).toContain('Restart to apply');
    expect(section).toContain('wsApi.setModule(m.id, on)');
    expect(section).toContain('m.offStops');
  });

  it('the frame: no microphone, call dock or voice code while Voice is off; no door status asked while the door is off', () => {
    expect(source('workspaces/TopBar.tsx')).toContain("const VoiceTopControl = lazy(() => import('../voice/VoiceCall')");
    // the bar renders before the service's answer, so it asks useModuleOn, which is off until the answer has come
    expect(source('workspaces/TopBar.tsx')).toContain("const voiceOn = useModuleOn('voice');");
    expect(source('workspaces/TopBar.tsx')).toContain('{voiceOn ? <Suspense fallback={null}><VoiceTopControl');
    expect(source('workspaces/Shell.tsx')).toContain("frameOn() && moduleOn('voice') ? <Suspense fallback={null}><VoiceDock />");
    expect(source('workspaces/NavRail.tsx')).not.toContain("from '../voice/store'");
    expect(source('workspaces/NavRail.tsx')).toContain("useVoiceCalling((s) => s.calling)");
    expect(source('remote/remote-api.ts')).toContain("const on = useModuleOn('remote');");
    expect(source('remote/remote-api.ts')).toContain('useShared(remoteQuery, visible && on)');
    expect(source('workspaces/NavRail.tsx')).toMatch(/export function NavRail[^\n]*\n[^\n]*\n[^\n]*\n\s+useModules\(\);/);
    expect(source('../../desktop/main.ts')).toContain("if (modulesOff.has('remote')) return;");
    expect(source('../../desktop/main.ts')).toContain("modulesOff.has('notifications')) return;");
  });

  it('Live Activity: no feed is asked anywhere while it is off, and its marks and Sources tab are not offered', () => {
    expect(source('queries/shared.ts')).toContain("const key = q && moduleOn('activity') ?");
    expect(source('activity/ActivityTrail.tsx')).toContain("const on = moduleOn('activity');");
    expect(source('panels/ConversationTabs.tsx')).toContain("...(moduleOn('activity') ? [{ id: 'sources' as Tab");
    expect(source('panels/GraphPanel.tsx')).toContain("{moduleOn('activity') ? (");
    expect(source('panels/IntegrationsPanel.tsx')).toContain("...(moduleOn('activity') ? [api.activityFeed(");
    expect(source('workspaces/NavRail.tsx')).toContain("teamId || !moduleOn('activity') ? dock.open('managed-activity'");
  });

  it('Local models, the MCP gateway, Previews and Notifications step back where they live inside core screens', () => {
    expect(source('workspaces/Palette.tsx')).toContain("if (!open || !moduleOn('local-models')) return;");
    expect(source('agents/LocalServer.tsx')).toContain("if (!active || !moduleOn('local-models'))");
    expect(source('setup/FirstRunSetup.tsx')).toContain("if (home || !moduleOn('local-models')) return () => { live = false; };");
    // Local models is a panel of its own since 2026-11-22: System no longer mounts it, and the panel is the module's own
    // tool (registry.ts), so the library, the palette and the dock leave it out while the module is off
    expect(source('panels/SystemPanel.tsx')).not.toContain('LocalModelsSection');
    expect(source('panels/registry.ts')).toMatch(/type: 'local-models',[\s\S]{0,800}module: 'local-models',/);
    expect(source('workspaces/NavRail.tsx')).toMatch(/LOCAL_MODELS_PLACE: Place = \{ id: 'local-models', [^\n]*module: 'local-models'/);
    expect(source('workspaces/StartHere.tsx')).toContain('useNewcomerChoices(detection)');
    expect(source('setup/newcomer-choices.ts')).toContain('offeredChoices(runtimeChoices(detection))');
    for (const f of ['panels/ManagedPanels.tsx', 'panels/TeamPanel.tsx', 'panels/SharedConversationPanel.tsx', 'teams/OrchestratorCard.tsx', 'projects/ProjectsView.tsx']) expect(source(f)).toContain('offeredRuntimes(');
    expect(source('panels/AgentSetupPanel.tsx')).toContain("const gatewayOn = moduleOn('mcp-gateway');");
    expect(source('panels/IntegrationsPanel.tsx')).toContain("{moduleOn('mcp-gateway') ? <RemoteAgentsSection");
    expect(source('teams/OrchestratorCard.tsx')).toContain("(moduleOn('mcp-gateway') ? externalAgents() : [])");
    expect(source('panels/MediaPanel.tsx')).toContain("else if ((isModel || isPdf) && !moduleOn('previews'))");
    expect(source('panels/TasksPanel.tsx')).toContain("const reminders = moduleOn('notifications');");
    expect(source('projects/ProjectsView.tsx')).toContain("{moduleOn('canvas') ? (");
  });
});

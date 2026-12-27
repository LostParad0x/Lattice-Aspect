import { describe, expect, it } from 'vitest';
import { AgentNavigation } from './agent-navigation.js';
import { workspaceAgentTool } from './agent-tools.js';
import { hostTools } from '../agents/managed/host-tools.js';
import type { AppContext } from '../app.js';
import type { ManagedSession } from '../../shared/unified.js';
import { appToolsChannel } from '../../shared/runtime-contract.js';
import { ThemeStore } from '../themes/store.js';
import { allModulesOn } from '../../shared/modules.js';
import { writeConfigChange } from '../config/file.js';
import { testConfig } from '../__tests__/helpers.js';
import { DEFAULT_THEME_ID, builtinTheme } from '../../shared/themes.js';

const abort = () => new AbortController().signal;
const runtimes = [
  ['claude', undefined, 'native'], ['codex', undefined, 'native'], ['antigravity', undefined, 'bridge'], ['grok', undefined, 'bridge'],
  ['opencode', undefined, 'bridge'], ['local', 'hermes', 'bridge'], ['local', 'strata', 'native'],
] as const;
describe('workspace window shutdown', () => {
  it('releases an idle page and refuses a late listener without waiting for the poll timeout', async () => {
    const nav = new AgentNavigation(), waiting = nav.listen('page', abort());
    nav.stop();
    nav.stop();
    expect(await waiting).toBeNull();
    expect(await nav.listen('late', abort())).toBeNull();
    await expect(nav.request({ type: 'open-panel', panel: 'issues' })).rejects.toThrow('Open the Lattice Aspect workspace');
  });

  it('reports an unconfirmed delivery honestly when quitting before acknowledgement', async () => {
    const nav = new AgentNavigation(), waiting = nav.listen('page', abort());
    const open = nav.request({ type: 'open-panel', panel: 'issues' });
    const command = await waiting;
    nav.stop();
    await expect(open).rejects.toThrow('did not confirm');
    expect(nav.acknowledge('page', command!.id, true)).toBe(false);
  });
});

describe('ordinary managed workspace actions', () => {
  it('previews the saved appearance and shows a pending module setting without applying either', async () => {
    const { config } = testConfig();
    const themes = new ThemeStore(config.dataDir);
    const initial = themes.payload('desktop');
    writeConfigChange(config.dataDir, 'modules', raw => { raw.modules = { ...allModulesOn(), graph: false }; });
    const session = { id: 'one' } as ManagedSession;
    const ctx = {
      config, themes, agents: { managed: { get: () => session } },
      modules: { states: () => Object.keys(allModulesOn()).map(id => ({ id, label: id, on: true })), failure: () => undefined },
    } as unknown as AppContext;
    const tools = hostTools([workspaceAgentTool(ctx, session, 'turn')]);
    const preview = await tools.call('lattice_app', { action: 'preview_theme', target: DEFAULT_THEME_ID }, { callId: 'preview' });
    expect(JSON.parse(preview.text)).toMatchObject({ id: DEFAULT_THEME_ID, appearance: builtinTheme(DEFAULT_THEME_ID)!.appearance });
    expect((await tools.call('lattice_app', { action: 'preview_theme', target: 'unknown' }, { callId: 'invalid' })).success).toBe(false);
    expect(themes.payload('desktop')).toEqual(initial);
    const modules = await tools.call('lattice_app', { action: 'list_modules' }, { callId: 'modules' });
    expect(JSON.parse(modules.text)).toContainEqual(expect.objectContaining({ id: 'graph', on: true, next: false }));
  });

  it.each(runtimes)('%s %s selects only the active shared project linked to the calling conversation', async (provider, localRuntime, channel) => {
    const nav = new AgentNavigation();
    const session = { id: 'one', projectId: 'own', provider, config: { localRuntime } } as ManagedSession;
    const own = { id: 'own', archived: false };
    const linked = { projectId: 'sp-linked', localProjectId: own.id, joined: true, ended: false };
    const other = { projectId: 'sp-other', localProjectId: 'other', joined: true, ended: false };
    const ctx = {
      agents: { managed: { get: () => session } }, agentNavigation: nav, store: { state: { projects: [own] } },
      collab: { table: { byLocal: (id: string) => id === own.id ? { sharedProjectId: linked.projectId } : undefined }, projects: () => ({ projects: [other, linked] }) },
    } as unknown as AppContext;
    expect(appToolsChannel(provider, session.config)).toBe(channel);
    const tools = hostTools([workspaceAgentTool(ctx, session, 'turn')]);
    const call = (callId: string, target?: string) => tools.call('lattice_app', { action: 'open_shared_project', target }, { callId });
    expect((await call('foreign', other.projectId)).success).toBe(false);
    const page = nav.listen('foreground', abort());
    const result = call('linked');
    const command = await page;
    expect(command).toMatchObject({ type: 'open-shared-project', projectId: linked.projectId });
    expect(nav.acknowledge('foreground', command!.id, true)).toBe(true);
    expect((await result).success).toBe(true);
    linked.ended = true;
    expect(await call('ended')).toMatchObject({ success: false, text: expect.stringContaining('no active linked shared project') });
    ctx.collab = undefined;
    expect(await call('off')).toMatchObject({ success: false, text: expect.stringContaining('no active linked shared project') });
  });
  it('reads only the current project’s app notes, redacts sensitive fields and pages long notes', async () => {
    const notes = [{ id: 'mine', projectId: 'own', title: 'Trial note', body: 'a'.repeat(8050) }, { id: 'other', projectId: 'different', title: 'Private', body: 'Private' }];
    const ctx = { agents: { managed: { get: () => session } }, store: { state: { projects: [{ id: 'own' }] } }, notes: {
      listNotes: ({ projectId }: { projectId: string }) => notes.filter(n => n.projectId === projectId),
      getNote: (id: string) => notes.find(n => n.id === id),
    } } as unknown as AppContext;
    const session = { id: 'one', projectId: 'own' } as ManagedSession;
    const tools = hostTools([workspaceAgentTool(ctx, session, 'turn')]);
    const read = (action: string, callId: string, target?: string, value?: string) => tools.call('lattice_app', { action, target, value }, { callId });
    expect(JSON.parse((await read('list_notes', 'list')).text).notes).toEqual([{ id: 'mine', title: 'Trial note' }]);
    expect((await read('read_note', 'foreign', 'other')).success).toBe(false);
    expect(JSON.parse((await read('read_note', 'first', 'mine')).text).next).toBe(8000);
    expect(JSON.parse((await read('read_note', 'next', 'mine', '8000')).text)).toMatchObject({ body: 'a'.repeat(50), next: null });
    notes[0]!.body = 'token=secret-fixture-value';
    expect((await read('read_note', 'secret', 'mine')).text).not.toContain('secret-fixture-value');
    session.projectId = 'different';
    expect((await read('read_note', 'moved', 'other')).success).toBe(false);
  });
  for (const [provider, localRuntime, channel] of runtimes) it(`${provider}/${localRuntime ?? 'cli'} creates an empty layout and opens it only after the local page acknowledges`, async () => {
    const nav = new AgentNavigation();
    const ctx = { agents: { managed: { get: () => session } }, agentNavigation: nav, store: { state: { projects: [{ id: 'own', name: 'Local project' }, { id: 'other', name: 'Hidden project' }] } }, workspaces: { payload: () => ({ state: { workspaces: [{ id: 'ws_one', name: 'Review', projectId: null }, { id: 'ws_other', name: 'Private', projectId: 'other' }] } }) } } as unknown as AppContext;
    const session = { provider, config: { localRuntime }, projectId: 'own' } as ManagedSession;
    expect(appToolsChannel(provider, session.config)).toBe(channel);
    const tools = hostTools([workspaceAgentTool(ctx, session, 'fixture-action')]);
    let serial = 0;
    const call = (action: string, target?: string, callId = String(++serial)) => tools.call('lattice_app', { action, target }, { callId });
    expect((await call('list_workspaces')).text).toBe('[{"id":"ws_one","name":"Review"}]');
    expect((await call('open_workspace', 'ws_other')).success).toBe(false);
    expect((await call('open_project', 'other')).success).toBe(false);
    expect((await call('list_projects')).text).toBe('[{"id":"own","name":"Local project"}]');
    expect((await call('open_panel', 'terminal')).success).toBe(false);
    expect((await call('create_workspace', 'Review')).success).toBe(false);
    const arrange = (target: string, value: string) => tools.call('lattice_app', { action: 'arrange_workspace', target, value }, { callId: String(++serial) });
    expect((await arrange('ws_other', 'tabs')).success).toBe(false);
    expect((await arrange('ws_one', 'unknown')).success).toBe(false);
    const foreground = nav.listen('page-a', abort());
    const arranging = arrange('ws_one', 'tabs');
    const command = await foreground;
    expect(command).toMatchObject({ type: 'arrange-workspace', workspaceId: 'ws_one', mode: 'tabs' });
    nav.acknowledge('page-a', command!.id, true);
    expect((await arranging).success).toBe(true);
    for (const [action, target, command] of [['create_workspace','Review','new-workspace'], ['open_workspace','ws_one','switch-workspace'], ['open_project','own','open-project'], ['open_settings','modules','open-settings']] as const) {
      const page = nav.listen('page-a', abort());
      const result = call(action, target, action);
      const retry = call(action, target, action);
      const item = await page;
      expect(item?.type).toBe(command);
      if (item?.type === 'new-workspace') expect(item).toMatchObject({ template: 'empty', name: 'Review' });
      expect(nav.acknowledge('page-b', item!.id, true)).toBe(false);
      expect(nav.acknowledge('page-a', item!.id, true)).toBe(true);
      expect((await result).success).toBe(true);
      expect(await retry).toEqual(await result);
      expect((await call('help', undefined, action)).success).toBe(false);
      expect(nav.acknowledge('page-a', item!.id, true)).toBe(false);
    }
  });
});

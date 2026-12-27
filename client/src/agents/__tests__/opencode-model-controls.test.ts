import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { availableCockpitModels, clearNativeOnOpenCodeApprovalDowngrade, cockpitModelOptions, cockpitModelSelection, hasOpenCodeHistory, OpenCodeModelNotice } from '../ModelControls';
import { describeAccess, effectiveApprovals } from '@shared/access';
import { configFrom, newDraft, PermissionsEditor } from '../../teams/permissions';

describe('OpenCode model controls', () => {
  const options = cockpitModelOptions([
    { id: 'desktop-ollama', label: 'Desktop Ollama', models: [{ id: 'qwen3.5-9b', loaded: true }, { id: 'qwen3.5-4b', loaded: false }] },
    { id: 'profile-aurora', label: 'Aurora profile', models: [{ id: 'gpt-oss-20b', loaded: true }] },
  ]);

  it('keeps a submitted or uncertain OpenCode history on its original profile', () => {
    const s = { id: 'mine', provider: 'opencode' as const, binding: {} };
    expect(hasOpenCodeHistory(s, [])).toBe(false);
    expect(hasOpenCodeHistory({ ...s, binding: { nativeId: 'ses_original' } }, [])).toBe(true);
    expect(hasOpenCodeHistory({ ...s, binding: { nativeIdentityRequired: true } }, [])).toBe(true);
    expect(hasOpenCodeHistory({ ...s, nativeTurnId: 'turn' }, [])).toBe(true);
    for (const delivery of ['acknowledged', 'unknown'] as const) {
      expect(hasOpenCodeHistory(s, [{ sessionId: s.id, kind: 'send', delivery }])).toBe(true);
      expect(hasOpenCodeHistory(s, [{ sessionId: 'other', kind: 'send', delivery }])).toBe(false);
    }
    expect(hasOpenCodeHistory(s, [{ sessionId: s.id, kind: 'send', delivery: 'failed' }])).toBe(false);
    expect(hasOpenCodeHistory({ ...s, provider: 'codex', nativeTurnId: 'turn' }, [])).toBe(false);
  });

  it('explains the saved local choice and offers a fresh draft without submitting anything', () => {
    const html = renderToStaticMarkup(createElement(OpenCodeModelNotice, { current: options[0]!, onNew: () => { throw new Error('unexpected action'); } }));
    expect(html).toContain('lattice-local-desktop-ollama/qwen3.5-9b');
    expect(html).toContain('original local model');
    expect(html).toContain('Your history stays here.');
    expect(html).toContain('New OpenCode agent');
    expect(html).toContain('type="button"');
    expect(html).not.toContain('<select');
  });

  it('makes each configured local model an explicit Cockpit route', () => {
    expect(options).toEqual([
      { id: 'lattice-local-desktop-ollama/qwen3.5-9b', label: 'Desktop Ollama · qwen3.5-9b · loaded' },
      { id: 'lattice-local-desktop-ollama/qwen3.5-4b', label: 'Desktop Ollama · qwen3.5-4b' },
      { id: 'lattice-local-profile-aurora/gpt-oss-20b', label: 'Aurora profile · gpt-oss-20b · loaded' },
    ]);
  });

  it('requires a selected local route to appear in both current lists, including after an empty refresh', () => {
    const servers = [{ id: 'standin', label: 'Stand-in', models: [{ id: 'blue', loaded: true }, { id: 'gold', loaded: true }] }];
    const gold = 'lattice-local-standin/gold', blue = { id: 'lattice-local-standin/blue' };
    expect(cockpitModelSelection(gold, availableCockpitModels(servers, [blue, { id: gold }]))).toBe(gold);
    expect(cockpitModelSelection(gold, availableCockpitModels(servers, [blue]))).toBe('');
    expect(availableCockpitModels([], [{ id: gold }])).toEqual([]);
    expect(availableCockpitModels(servers, undefined)).toEqual([]);
    expect(availableCockpitModels(servers, [])).toEqual([]);
  });

  it('keeps a custom native identifier when a server refresh changes the picker', () => {
    expect(cockpitModelSelection('lattice-local-desktop-ollama/qwen3.5-9b', options)).toBe('lattice-local-desktop-ollama/qwen3.5-9b');
    expect(cockpitModelSelection('private-provider/custom-model', options)).toBe('');
    expect(cockpitModelSelection('lattice-local-desktop-ollama/qwen3.5-9b', [])).toBe('');
    expect(clearNativeOnOpenCodeApprovalDowngrade('ask', 'ask', 'private-provider/custom-model')).toBe(false);
    expect(clearNativeOnOpenCodeApprovalDowngrade('trusted', 'ask', 'private-provider/custom-model')).toBe(true);
    expect(clearNativeOnOpenCodeApprovalDowngrade('trusted', 'ask', 'lattice-local-desktop-ollama/qwen3.5-9b')).toBe(false);
  });

  it('starts OpenCode in its required Standard Local, Network On, Ask configuration and leaves endpoint inference to the route', () => {
    const draft = newDraft('opencode');
    expect(draft).toMatchObject({ access: 'standard', network: 'on', approvals: 'ask' });
    const config = configFrom('opencode', { model: 'lattice-local-desktop-ollama/qwen3.5-9b' }, draft);
    expect(config).toMatchObject({ model: 'lattice-local-desktop-ollama/qwen3.5-9b', access: 'standard', network: 'on' });
    expect(effectiveApprovals('opencode', config)).toBe('ask');
    expect(config).not.toHaveProperty('localEndpoint');
  });

  it('preserves an existing current local endpoint through every permission form but drops it when a Trusted native model is downgraded', () => {
    const local = configFrom('opencode', { model: 'lattice-local-desktop-ollama/qwen3.5-9b', localEndpoint: 'desktop-ollama' }, newDraft('opencode'));
    expect(local).toMatchObject({ model: 'lattice-local-desktop-ollama/qwen3.5-9b', localEndpoint: 'desktop-ollama' });
    const native = configFrom('opencode', { model: 'native-provider/private-model', localEndpoint: 'desktop-ollama' }, { ...newDraft('opencode'), approvals: 'trusted' });
    expect(native).not.toHaveProperty('localEndpoint');
  });

  it('discloses controlled startup, permission limits, Code Mode approval scope, and Trusted native titles in the permissions card', () => {
    const card = (approvals: 'ask' | 'scoped' | 'trusted') => renderToStaticMarkup(createElement(PermissionsEditor, { provider: 'opencode', storageNotice: 'ProgramData belongs to another account. The check will use Local AppData.', value: { ...newDraft('opencode'), approvals }, onChange: () => undefined }));
    const discovery = 'OpenCode starts without the project’s AGENTS.md and OpenCode settings, including those in parent folders.';
    const privateCheck = 'The app checks every folder above its own private folder, up to the drive root, for OpenCode settings, plugins and skills. It won’t use ProgramData if another account owns its folder there, Windows can’t confirm who can open it, or OpenCode would load settings or skills from it. It then tries Local AppData, including your user folder. If neither works, sending tells you why for each.';
    const limit = 'If OpenCode doesn’t ask for permission, the app can’t step in.';
    for (const approvals of ['ask', 'scoped'] as const) {
      const rendered = card(approvals);
      expect(rendered).toContain('Last storage notice: ProgramData belongs to another account. The check will use Local AppData.');
      expect(rendered).toContain(discovery);
      expect(rendered).toContain(privateCheck);
      expect(rendered).toContain(limit);
      expect(rendered).toContain('Approving one Code Mode run can run several tools from your MCP servers.');
      expect(describeAccess({ provider: 'opencode', config: { access: 'standard', policy: 'workspace', approvals }, cwd: 'fixture' }).limits).toContainEqual(expect.stringContaining(`${discovery} ${privateCheck} Before opening your project, the app checks that this OpenCode skips project settings and plugins. ${limit}`));
    }
    const trusted = card('trusted');
    expect(trusted).toContain('Conversations get OpenCode’s default title, because the app turns off automatic titles.');
    expect(trusted).not.toContain('Last storage notice');
    expect(trusted).not.toContain(discovery);
    expect(trusted).not.toContain(privateCheck);
  });
});

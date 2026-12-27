import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROPOSABLE_PANEL_TYPES } from '@shared/workspace-proposals';
import { paletteEntries } from '../../workspaces/commands';
import { knownPanelType, offeredPanelTypes, panelModuleOff, panelType } from '../registry';

/**
 * The Usage panel in the Panel Library (2026-11-19): a tool of its own in System, offered in the library and the palette
 * whatever modules are on, opened by the navigation's Usage block, and holding no parameters (it shows every runtime).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');

describe('the Usage panel type', () => {
  it('is in the library, in System, one per workspace, with no parameters to carry', () => {
    const t = panelType('usage');
    expect(t).toBeDefined();
    expect(knownPanelType('usage')).toBe(true);
    expect(t).toMatchObject({ title: 'Usage', category: 'System', multiplicity: 'directory', contexts: ['pinned'], defaultContext: 'pinned' });
    expect(t!.module).toBeUndefined();
    expect(panelModuleOff('usage')).toBeUndefined();
    expect(t!.parse({ anything: 'x', sessionKey: 'claude:abc' })).toEqual({});
    expect(t!.description).toMatch(/starts nothing/);
  });

  it('is offered, and the palette lists "Open Usage"', () => {
    expect(offeredPanelTypes().map((x) => x.type)).toContain('usage');
    const rows = paletteEntries({ workspaces: [{ id: 'w1', name: 'One' }], activeId: 'w1', snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: offeredPanelTypes().map((x) => ({ type: x.type, title: x.title })), isMain: true, arrangement: 'landscape', hasActivePanel: false, windowOf: () => undefined } as unknown as Parameters<typeof paletteEntries>[0]);
    expect(rows.find((r) => r.id === 'open-usage')).toMatchObject({ cmd: 'tool.open', args: { type: 'usage' }, label: 'Open Usage', disabled: false });
  });

  it('can be named in a workspace an agent proposes', () => {
    expect(PROPOSABLE_PANEL_TYPES).toContain('usage');
  });

  it('is what a click on the navigation’s Usage block opens', () => {
    const rail = source('platform/RailUsage.tsx');
    expect(rail).toContain("dock.open('usage')");
    expect(rail).not.toContain("dock.open('system')");
  });
});

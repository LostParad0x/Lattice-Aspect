import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { moduleStates, type ModuleId } from '@shared/modules';
import { setModules } from '../modules';
import { panelModuleOff, panelType } from '../panels/registry';

/**
 * No way into a switched-off module (2026-11-20 cross-check, F7): five buttons and menu entries were still offered while
 * their module was off, and only answered that it was off. Each now asks first, as the rest of the page does (modules-off
 * test). Left as they are on purpose: the Browser quick entry (in no module), Memory's and Needs you's graph items (the
 * service sends no graphs while Graph is off) and the assistants settings entry (it lists grants an assistant still holds).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', rel), 'utf8');
const off = (ids: readonly ModuleId[]) => setModules(moduleStates(Object.fromEntries(ids.map((id) => [id, false]))));

afterEach(() => setModules(undefined));

describe('entry points of a switched-off module', () => {
  it('the empty workspace\'s quick tools leave out a tool whose module is off; the Browser, in no module, stays', () => {
    off(['canvas']);
    const quick = ['projects', 'agents', 'explorer', 'notes', 'browser', 'terminal', 'memory', 'canvas'];
    expect(quick.filter((t) => panelType(t) && !panelModuleOff(t))).toEqual(quick.filter((t) => t !== 'canvas'));
    expect(panelModuleOff('browser')).toBeUndefined();
    const dock = source('workspaces/DockHost.tsx');
    expect(dock).toContain('if (!def || panelModuleOff(t)) return null;');
    // "Open another <tool>" in a panel's menu: by the parameters it opens with (none), as the dock's open judges it
    expect(dock).toContain("...(def && def.multiplicity === 'directory' && !panelModuleOff(def.type, {}) ? [{ id: 'another',");
  });

  it('the Canvas buttons of a file preview and an observed conversation, and the Canvas\'s "Show its activity"', () => {
    expect(source('activity/FilePreview.tsx')).toMatch(/\{moduleOn\('canvas'\) \? \(\s*<button className="fp-tool" onClick=\{\(\) => openCanvas\(/);
    expect(source('agents/AgentsView.tsx')).toContain("{!docked && !pending && moduleOn('canvas') ? (");
    expect(source('canvas/CanvasView.tsx')).toMatch(/\.\.\.\(moduleOn\('activity'\)\s*\?\s*\[\s*\{\s*label: hosted \? 'Show its activity'/);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { outsideEntries } from '../openOutside';
import type { MenuItem } from '../Menu';

describe('opening outside Lattice Aspect in the menus (2026-10-22)', () => {
  const g = globalThis as unknown as { window?: { aosDesktop?: unknown } };
  afterEach(() => { delete g.window; });
  const toast = () => undefined;
  const app = { id: 'app_0123456789ab', name: 'Bambu Studio', exe: 'C:\\B\\bambu-studio.exe', confirmed: false };
  it('offers nothing without the desktop shell (a browser tab, the remote door, an older shell)', () => {
    expect(outsideEntries('project:p', 'a.stl', 'file', [app], toast)).toEqual([]);
    g.window = { aosDesktop: { version: 1 } }; // a shell from before 2026-10-22
    expect(outsideEntries('project:p', 'a.stl', 'file', [app], toast)).toEqual([]);
  });
  it('a file gets Show, its default app and the apps; a folder gets Show and the apps', () => {
    g.window = { aosDesktop: { version: 1, files: { reveal: async () => ({ ok: true }), open: async () => ({ ok: true }) }, apps: { launch: async () => ({ ok: true }) } } };
    const ids = (e: ReturnType<typeof outsideEntries>) => e.map((x) => (x as MenuItem).id);
    expect(ids(outsideEntries('project:p', 'a.stl', 'file', [app], toast))).toEqual(['os-reveal', 'os-open', `os-app-${app.id}`]);
    expect(ids(outsideEntries('project:p', '', 'dir', [app], toast))).toEqual(['os-reveal', `os-app-${app.id}`]);
    const two = outsideEntries('project:p', '', 'dir', [app, { ...app, id: 'app_ba9876543210', name: 'Fusion' }], toast);
    expect((two[1] as MenuItem).items?.map((x) => (x as MenuItem).label)).toEqual(['Bambu Studio', 'Fusion']);
    expect(outsideEntries(undefined, 'a.stl', 'file', [app], toast)).toEqual([]);
  });
});

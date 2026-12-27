import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createPickerFolder, pickerChild, pickerListing, pickedGit, resetPickerDrives } from './picker.js';
import { testConfig, tmpDir } from '../__tests__/helpers.js';

describe('PC and companion folder browser (all local drives, the owner 2026-11-28)', () => {
  it('lists folders across local drives including home, offers project/quick/drive places, hides private stores and junctions', async () => {
    resetPickerDrives();
    const { config } = testConfig();
    const root = tmpDir();
    const home = path.join(root, 'home');
    const docs = path.join(home, 'Documents');
    const downloads = path.join(home, 'Downloads');
    const desktop = path.join(home, 'Desktop');
    const projects = path.join(root, 'Projects');
    const outside = tmpDir();
    for (const dir of [docs, downloads, desktop, projects, path.join(projects, 'Notes'), path.join(projects, '.ssh'), path.join(projects, '.claude'), path.join(root, 'data'), path.join(home, 'AppData', 'Roaming', 'Claude'), path.join(home, 'AppData', 'Roaming', 'Cursor')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(outside, path.join(projects, 'elsewhere'), 'junction');
    fs.writeFileSync(path.join(projects, 'personal.txt'), 'stand-in');

    config.paths!.home = home;
    config.roots = [projects];
    config.dataDir = path.join(root, 'data');

    const drive = path.parse(path.resolve(root)).root;
    const opts = { drives: [drive] };

    // Top listing still returns entries + structured places (projects, Documents, Downloads, Desktop, drives)
    const top = await pickerListing(config, 'folder', undefined, opts);
    expect(top.entries.map(e => e.path)).toContain(projects);
    expect(top.places?.filter(p => p.group === 'project').map(p => p.path)).toContain(projects);
    expect(top.places?.filter(p => p.group === 'quick').map(p => p.label)).toEqual(['Documents', 'Downloads', 'Desktop']);
    expect(top.places?.filter(p => p.group === 'drive').map(p => p.path)).toContain(drive);

    // Home and its subfolders are browsable; AppData is hidden by default as a Windows system folder
    const homeList = await pickerListing(config, 'folder', home, opts);
    expect(homeList.current).toBe(home);
    expect(homeList.parent).toBe(root);
    expect(homeList.entries.map(e => e.name)).toEqual(['Desktop', 'Documents', 'Downloads']);
    expect(homeList.hiddenSystem).toBe(1);
    expect(homeList.breadcrumbs?.at(-1)).toEqual({ label: 'home', path: home });

    // Showing system folders reveals AppData, while tool session/credential stores inside it stay hidden and refused
    const homeWithSystem = await pickerListing(config, 'folder', home, { ...opts, showSystem: true });
    expect(homeWithSystem.entries.map(e => e.name)).toContain('AppData');
    const roaming = await pickerListing(config, 'folder', path.join(home, 'AppData', 'Roaming'), { ...opts, showSystem: true });
    expect(roaming.entries.map(e => e.name)).not.toContain('Claude');
    expect(roaming.entries.map(e => e.name)).not.toContain('Cursor');
    await expect(pickerListing(config, 'folder', path.join(home, 'AppData', 'Roaming', 'Claude'), { ...opts, showSystem: true })).rejects.toThrow();
    await expect(pickerListing(config, 'folder', path.join(home, 'AppData', 'Roaming', 'Cursor'), { ...opts, showSystem: true })).rejects.toThrow();

    // Private stores, dot-folders, files, raw ".." segments and junctions are hidden and refused
    const files = await pickerListing(config, 'folder', projects, opts);
    expect(files.entries.map(e => e.name)).toEqual(['Notes']);
    for (const candidate of ['.ssh', '.claude', 'elsewhere']) {
      await expect(pickerListing(config, 'folder', path.join(projects, candidate), opts)).rejects.toThrow();
    }
    await expect(pickerListing(config, 'folder', `${projects}${path.sep}..`, opts)).rejects.toThrow();
    await expect(pickerListing(config, 'folder', config.dataDir, opts)).rejects.toThrow();
    await expect(pickerListing(config, 'folder', '\\\\server\\share\\folder', opts)).rejects.toThrow();
    await expect(pickerListing(config, 'folder', '\\\\?\\C:\\', opts)).rejects.toThrow();
    await expect(pickerListing(config, 'folder', '\\\\.\\C:\\', opts)).rejects.toThrow();

    // Walking up above a project folder reaches its parent on the local drive (all local drives scope)
    expect(await pickerListing(config, 'folder', path.dirname(projects), opts)).toMatchObject({ current: root });
    expect((await pickerListing(config, 'folder', drive, opts)).parent).toBeUndefined();

    // Parent walks up cleanly; initial path resolves nearest existing parent
    expect(await pickerListing(config, 'folder', path.join(projects, 'Notes'), opts)).toMatchObject({ parent: projects });
    const startFromMissing = await pickerListing(config, 'folder', undefined, { ...opts, initial: path.join(projects, 'Notes', 'brand-new') });
    expect(startFromMissing.current).toBe(path.join(projects, 'Notes'));

    // git kind keeps its own narrow scope
    await expect(pickerListing(config, 'git', projects)).rejects.toThrow();
    expect(() => pickedGit(config, path.join(projects, 'git.exe'))).toThrow();
  });

  it('validates new folder names, creates where standing, and refuses private or link parents', async () => {
    const { config } = testConfig();
    const root = tmpDir(), home = path.join(root, 'home'), parent = path.join(home, 'Projects');
    const outside = tmpDir();
    fs.mkdirSync(parent, { recursive: true });
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.mkdirSync(path.join(home, 'AppData', 'Roaming', 'Claude'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    config.paths!.home = home;
    config.roots = [parent];
    config.dataDir = path.join(root, 'data');

    const drive = path.parse(path.resolve(root)).root;
    const opts = { drives: [drive] };

    for (const name of ['.', '..', '...', 'a/b', 'a\\b', 'CON', 'NUL.txt', 'CONOUT$', 'bad.', '.ssh', 'A:B', ' spaced ']) {
      expect(() => pickerChild(config, parent, name, opts)).toThrow();
    }
    expect(() => pickerChild(config, config.dataDir, 'New', opts)).toThrow();
    expect(() => pickerChild(config, path.join(root, 'link'), 'New', opts)).toThrow();
    expect(() => pickerChild(config, '\\\\host\\share', 'New', opts)).toThrow();
    expect(() => pickerChild(config, path.join(home, 'AppData', 'Roaming'), 'Claude', opts)).toThrow();

    const child = pickerChild(config, parent, 'New notes', opts);
    expect(fs.existsSync(child)).toBe(false);
    expect(createPickerFolder(config, parent, 'New notes', opts).path).toBe(child);
    expect(fs.existsSync(child)).toBe(true);
    expect(() => createPickerFolder(config, parent, 'New notes', opts)).toThrow('exists');
  });

  it('bounds listing output, handles denied reads and releases a delayed directory after timeout', async () => {
    const { config } = testConfig(), root = tmpDir();
    config.roots = [root];
    const drive = path.parse(path.resolve(root)).root;
    const opts = { drives: [drive] };
    for (let i = 0; i < 205; i++) fs.mkdirSync(path.join(root, 'notes-' + i));
    expect(await pickerListing(config, 'folder', root, opts)).toMatchObject({ limited: true, entries: expect.any(Array) });
    expect((await pickerListing(config, 'folder', root, opts)).entries).toHaveLength(200);
    const open = vi.spyOn(fs.promises, 'opendir');
    try {
      open.mockRejectedValueOnce(Object.assign(new Error('private fixture detail'), { code: 'EACCES' }));
      await expect(pickerListing(config, 'folder', root, opts)).rejects.toThrow('This folder could not be listed');
      vi.useFakeTimers();
      const dir = { read: vi.fn(), close: vi.fn(async () => {}) };
      let finish!: () => void;
      open.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(dir as unknown as fs.Dir); }));
      const slow = pickerListing(config, 'folder', root, opts);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await slow).toMatchObject({ limited: true, entries: [] });
      finish(); await vi.advanceTimersByTimeAsync(0);
      expect(dir.close).toHaveBeenCalledTimes(1);
    } finally { open.mockRestore(); vi.useRealTimers(); }
  });
});

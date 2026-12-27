import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { ThemeStore } from '../themes/store.js';
import { THEMES_STORE_VERSION, THEME_LIMITS, appearanceOf, builtinRevision, builtinTheme, exportThemeFile, type ThemeAppearance, type ThemeRef } from '../../shared/themes.js';

// Theme Studio's store (2026-11-20; server/themes/store.ts): concurrent editors, one-write save-and-apply, retries, frozen
// built-ins, pinned revisions, removal in use, per-profile scope, the old look carried over, and files it cannot use.

const look = (accent = '#3366ff', kind: 'dark' | 'light' = 'dark'): ThemeAppearance => ({ schema: 1, kind, motif: 'none', values: { 'accent.base': accent } });
const DOOR = 'door:rd0123456789abcdef' as const;
const signal = () => ({ themeId: 'signal', revision: builtinRevision(builtinTheme('signal')!) });
const bytes = (s: ThemeStore) => fs.readFileSync(s.file, 'utf8');
const fresh = () => {
  const dir = tmpDir('aos-themes-');
  return { dir, s: new ThemeStore(dir) };
};

describe('two editors', () => {
  it('refuses a save made on a stale revision, with the current record, and overwrites nothing', () => {
    const { s } = fresh();
    const t = s.create({ name: 'Mine', appearance: look() });
    const a = s.saveRevision(t.id, { baseRev: t.rev, appearance: look('#ff0000') });
    const before = bytes(s);
    let err: { code?: string; current?: { rev: number; current: string } } | undefined;
    try { s.saveRevision(t.id, { baseRev: t.rev, appearance: look('#00ff00') }); } catch (e) { err = e as typeof err; }
    expect(err?.code).toBe('CONFLICT');
    expect(err?.current).toMatchObject({ rev: a.rev, current: a.current });
    expect(bytes(s)).toBe(before);
    // save as a copy still works
    const copy = s.create({ name: 'Mine (copy)', appearance: look('#00ff00'), base: { themeId: t.id, revision: a.current } });
    expect(copy.id).not.toBe(t.id);
    expect(appearanceOf(s.payload('desktop').themes, { themeId: t.id, revision: a.current })!.values['accent.base']).toBe('#ff0000');
  });

  it('refuses to change a built-in', () => {
    const { s } = fresh();
    expect(() => s.saveRevision('signal', { baseRev: 0, appearance: look() })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(() => s.remove('signal', {})).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });
});

describe('save and apply', () => {
  it('is all or nothing: an invalid appearance, a stale assignments revision or a bad workspace leave the file as it was', () => {
    const { s, dir } = fresh();
    const t = s.create({ name: 'Base', appearance: look() });
    const before = bytes(s);
    const rev = s.payload('desktop').assignments.rev;
    expect(() => s.saveAndApply({ name: 'Bad', appearance: { schema: 1, kind: 'dark', motif: 'none', values: { 'accent.base': 'red' } }, scope: { scope: 'app' }, assignmentsRev: rev }, 'desktop')).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(() => s.saveAndApply({ themeId: t.id, baseRev: t.rev, appearance: look('#123456'), scope: { scope: 'app' }, assignmentsRev: rev + 5 }, 'desktop')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => s.saveAndApply({ name: 'New', appearance: look(), scope: { scope: 'workspace', workspaceId: 'bad id!' }, assignmentsRev: rev }, 'desktop')).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(bytes(s)).toBe(before);
    expect(s.payload('desktop').themes.filter((x) => x.origin === 'custom')).toHaveLength(1);

    const out = s.saveAndApply({ themeId: t.id, baseRev: t.rev, appearance: look('#123456'), scope: { scope: 'app' }, assignmentsRev: rev }, 'desktop');
    const app = out.assignments.app!;
    expect(app).toEqual({ mode: 'fixed', ref: { themeId: t.id, revision: out.theme.current } });
    expect(appearanceOf(s.payload('desktop').themes, (app as { ref: ThemeRef }).ref)!.values['accent.base']).toBe('#123456');
    // read back from disk: the same
    const again = new ThemeStore(dir).payload('desktop');
    expect(again.assignments.app).toEqual(app);
    expect(appearanceOf(again.themes, (app as { ref: ThemeRef }).ref)).toEqual(out.theme.revisions[out.theme.current]!.appearance);
  });

  it('replaces only one side of a scope that follows the system', () => {
    const { s } = fresh();
    const paper = { themeId: 'paper', revision: builtinRevision(builtinTheme('paper')!) };
    const assignments = s.assign({ scope: 'client' }, { mode: 'system', dark: signal(), light: paper }, { profile: 'desktop', baseRev: 0 });
    const out = s.saveAndApply({ name: 'Night', appearance: look(), scope: { scope: 'client' }, follow: { side: 'dark' }, assignmentsRev: assignments.rev }, 'desktop');
    expect(out.assignments.clients.desktop).toEqual({ mode: 'system', dark: { themeId: out.theme.id, revision: out.theme.current }, light: paper });
  });
});

describe('retries', () => {
  it('a repeated operation id makes no duplicate theme and no second revision', () => {
    const { s } = fresh();
    const a = s.create({ name: 'Once', appearance: look(), opId: 'create-op-0001' });
    const b = s.create({ name: 'Once', appearance: look(), opId: 'create-op-0001' });
    expect(b.id).toBe(a.id);
    expect(s.payload('desktop').themes.filter((x) => x.origin === 'custom')).toHaveLength(1);
    const before = bytes(s);
    const first = s.saveAndApply({ themeId: a.id, baseRev: a.rev, appearance: look('#abcdef'), scope: { scope: 'app' }, assignmentsRev: 0, opId: 'apply-op-0001' }, 'desktop');
    const second = s.saveAndApply({ themeId: a.id, baseRev: a.rev, appearance: look('#abcdef'), scope: { scope: 'app' }, assignmentsRev: 0, opId: 'apply-op-0001' }, 'desktop');
    expect(second.theme.current).toBe(first.theme.current);
    expect(Object.keys(second.theme.revisions)).toHaveLength(2);
    expect(second.assignments).toEqual(first.assignments);
    expect(bytes(s)).not.toBe(before);
    const after = bytes(s);
    s.saveAndApply({ themeId: a.id, baseRev: a.rev, appearance: look('#abcdef'), scope: { scope: 'app' }, assignmentsRev: 0, opId: 'apply-op-0001' }, 'desktop');
    expect(bytes(s)).toBe(after);
    // an id used for one kind of change is not taken for another
    expect(() => s.create({ name: 'Other', appearance: look(), opId: 'apply-op-0001' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  });
});

describe('built-ins frozen by snapshot', () => {
  it('assigning a built-in keeps its exact look through an upgrade that changes it', () => {
    const { s, dir } = fresh();
    s.assign({ scope: 'app' }, { mode: 'fixed', ref: signal() }, { profile: 'desktop', baseRev: 0 });
    const file = JSON.parse(bytes(s));
    expect(Object.keys(file.snapshots)).toEqual([`signal@${signal().revision}`]);
    // an "upgrade": the built-in Signal is now different, so the assignment names a revision that is no longer current
    const old: ThemeAppearance = { ...builtinTheme('signal')!.appearance, values: { ...builtinTheme('signal')!.appearance.values, 'accent.base': '#00ff88' } };
    const oldRef = { themeId: 'signal', revision: 'b-0000000000000old' };
    file.assignments.app = { mode: 'fixed', ref: oldRef };
    file.snapshots = { [`signal@${oldRef.revision}`]: { ...oldRef, name: 'Signal', appearance: old, at: '2026-11-01T00:00:00.000Z' } };
    fs.writeFileSync(path.join(dir, 'themes', 'state.json'), JSON.stringify(file));
    const p = new ThemeStore(dir).payload('desktop');
    const rec = p.themes.find((t) => t.id === 'signal')!;
    expect(rec.current).toBe(signal().revision);
    expect(Object.keys(rec.revisions).sort()).toEqual([oldRef.revision, signal().revision].sort());
    expect(appearanceOf(p.themes, oldRef)!.values['accent.base']).toBe('#00ff88');
  });
});

describe('pinned revisions', () => {
  it('a workspace keeps the revision it was given, through more saves than are kept', () => {
    const { s } = fresh();
    let t = s.create({ name: 'Pinned', appearance: look('#111111') });
    const a = { themeId: t.id, revision: t.current };
    s.assign({ scope: 'workspace', workspaceId: 'ws_x' }, { mode: 'fixed', ref: a }, { profile: 'desktop', baseRev: 0 });
    for (let i = 0; i < THEME_LIMITS.revisionsKept + 5; i++) t = s.saveRevision(t.id, { baseRev: t.rev, appearance: look(`#${(0x200000 + i).toString(16)}`) });
    const p = s.payload('desktop');
    expect(p.assignments.workspaces.ws_x).toEqual({ mode: 'fixed', ref: a });
    expect(appearanceOf(p.themes, a)!.values['accent.base']).toBe('#111111');
    const kept = p.themes.find((x) => x.id === t.id)!.revisions;
    // the pinned one, the current one and the newest revisionsKept others
    expect(Object.keys(kept)).toHaveLength(THEME_LIMITS.revisionsKept + 2);
  });
});

describe('removing a theme in use', () => {
  it('is refused with the uses; inherit or a replacement repairs every assignment in the same write', () => {
    const { s } = fresh();
    const t = s.create({ name: 'Used', appearance: look() });
    const ref = { themeId: t.id, revision: t.current };
    const rev = s.assign({ scope: 'app' }, { mode: 'fixed', ref }, { profile: 'desktop', baseRev: 0 }).rev;
    s.assign({ scope: 'client' }, { mode: 'system', dark: ref, light: signal() }, { profile: DOOR, baseRev: rev });
    const before = bytes(s);
    let err: { code?: string; uses?: unknown[] } | undefined;
    try { s.remove(t.id, {}); } catch (e) { err = e as typeof err; }
    expect(err?.code).toBe('IN_USE');
    expect(err?.uses).toEqual([{ scope: 'app' }, { scope: 'client', profile: DOOR }]);
    expect(bytes(s)).toBe(before);
    // inherit: both cleared, the system binding whole
    const out = s.remove(t.id, { replacement: 'inherit' });
    expect(out.assignments.app).toBeUndefined();
    expect(out.assignments.clients[DOOR]).toBeUndefined();
    expect(s.payload('desktop').themes.some((x) => x.id === t.id)).toBe(false);

    // a replacement: re-pointed, and the other side of the system binding kept
    const u = s.create({ name: 'Used 2', appearance: look() });
    const uref = { themeId: u.id, revision: u.current };
    const r2 = s.assign({ scope: 'client' }, { mode: 'system', dark: uref, light: signal() }, { profile: DOOR, baseRev: out.assignments.rev });
    const paper = { themeId: 'paper', revision: builtinRevision(builtinTheme('paper')!) };
    const repaired = s.remove(u.id, { replacement: paper });
    expect(repaired.assignments.clients[DOOR]).toEqual({ mode: 'system', dark: paper, light: signal() });
    expect(repaired.assignments.rev).toBe(r2.rev + 1);
    expect(JSON.parse(bytes(s)).snapshots).toHaveProperty(`paper@${paper.revision}`);
  });
});

describe('scope', () => {
  it('a door device’s client choice changes only its own profile', () => {
    const { s } = fresh();
    const t = s.create({ name: 'Mine', appearance: look() });
    const desk = s.assign({ scope: 'client' }, { mode: 'fixed', ref: signal() }, { profile: 'desktop', baseRev: 0 });
    const door = s.assign({ scope: 'client' }, { mode: 'fixed', ref: { themeId: t.id, revision: t.current } }, { profile: DOOR, baseRev: desk.rev });
    expect(door.clients.desktop).toEqual(desk.clients.desktop);
    expect(Object.keys(door.clients).sort()).toEqual(['desktop', DOOR].sort());
    expect(() => s.assign({ scope: 'client' }, null, { profile: 'not a profile' as never, baseRev: door.rev })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });
});

describe('the old look carried over', () => {
  it('applies once, never overwrites a choice, never touches the application default', () => {
    const { s } = fresh();
    const first = s.migrateLegacy('desktop', { identity: 'ember' });
    expect(first.outcome).toBe('applied');
    expect(first.assignments.clients.desktop).toEqual({ mode: 'fixed', ref: { themeId: 'ember', revision: builtinRevision(builtinTheme('ember')!) } });
    const before = bytes(s);
    const second = s.migrateLegacy('desktop', { identity: 'constellation' });
    expect(second.outcome).toBe('applied');
    expect(second.assignments.clients.desktop).toEqual(first.assignments.clients.desktop);
    expect(bytes(s)).toBe(before);
    // a profile that already has a choice: recorded, nothing overwritten
    const t = s.create({ name: 'Door look', appearance: look() });
    const set = s.assign({ scope: 'client' }, { mode: 'fixed', ref: { themeId: t.id, revision: t.current } }, { profile: DOOR, baseRev: second.assignments.rev });
    const kept = s.migrateLegacy(DOOR, { identity: 'constellation' });
    expect(kept.outcome).toBe('kept');
    expect(kept.assignments.clients[DOOR]).toEqual(set.clients[DOOR]);
    expect(JSON.parse(bytes(s)).legacy[DOOR]).toMatchObject({ identity: 'constellation', outcome: 'kept' });
    // the default look and anything unknown: nothing
    expect(s.migrateLegacy('tab', { identity: 'signal' }).outcome).toBe('none');
    expect(s.migrateLegacy('door:other', { identity: 'neon' }).outcome).toBe('none');
    expect(s.payload('desktop').assignments.app).toBeUndefined();
  });
});

describe('files it cannot use', () => {
  it('a newer schema makes every writer refuse and leaves the file byte-identical', () => {
    const dir = tmpDir('aos-themes-');
    const file = path.join(dir, 'themes', 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify({ schemaVersion: THEMES_STORE_VERSION + 1, futureField: true });
    fs.writeFileSync(file, text);
    const s = new ThemeStore(dir);
    expect(s.payload('desktop').readOnly).toBe(true);
    const refusals = [
      () => s.create({ name: 'X', appearance: look() }),
      () => s.assign({ scope: 'app' }, null, { profile: 'desktop', baseRev: 0 }),
      () => s.saveAndApply({ name: 'X', appearance: look(), scope: { scope: 'app' }, assignmentsRev: 0 }, 'desktop'),
      () => s.importTheme(exportThemeFile({ name: 'X' }, look())),
      () => s.migrateLegacy('desktop', { identity: 'ember' }),
      () => s.patch('signal', { baseRev: 0, favorite: true }),
    ];
    for (const fn of refusals) expect(fn).toThrow(expect.objectContaining({ code: 'READ_ONLY' }));
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('a corrupt file is kept aside; the built-ins load and the recovery is said once', () => {
    const dir = tmpDir('aos-themes-');
    const file = path.join(dir, 'themes', 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    const s = new ThemeStore(dir);
    const p = s.payload('desktop');
    expect(p.recovery).toMatch(/could not be read/);
    expect(p.themes.filter((t) => t.origin === 'builtin').length).toBeGreaterThanOrEqual(5);
    expect(s.payload('desktop').recovery).toBeUndefined();
    const aside = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('state.json.unreadable-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), aside[0]!), 'utf8')).toBe('{ not json');
  });

  it('one invalid custom theme is quarantined on disk; the rest load', () => {
    const { s, dir } = fresh();
    const good = s.create({ name: 'Good', appearance: look() });
    const bad = s.create({ name: 'Bad', appearance: look() });
    const file = JSON.parse(bytes(s));
    file.themes[bad.id].revisions[bad.current].appearance.values['accent.base'] = 'url(javascript:1)';
    fs.writeFileSync(s.file, JSON.stringify(file));
    const again = new ThemeStore(dir);
    const ids = again.payload('desktop').themes.map((t) => t.id);
    expect(ids).toContain(good.id);
    expect(ids).not.toContain(bad.id);
    const disk = JSON.parse(fs.readFileSync(again.file, 'utf8'));
    expect(disk.themes[bad.id]).toBeUndefined();
    expect(disk.quarantine).toHaveLength(1);
    expect(disk.quarantine[0].raw.id).toBe(bad.id);
    expect(disk.quarantine[0].reason).toMatch(/Bad|accent|colour/i);
  });
});

describe('import and export', () => {
  it('a name collision makes a new theme with a suffixed name; the appearance round-trips exactly', () => {
    const { s } = fresh();
    const a = s.create({ name: 'Harbor', appearance: { ...look('#2255aa'), gradient: { angle: 90, strength: 40, stops: [{ color: '#000000', at: 0 }, { color: '#2255aa', at: 100 }] } } });
    const out = s.exportTheme(a.id);
    expect(out.filename).toBe('harbor.agentic-theme.json');
    const b = s.importTheme(out.text);
    expect(b.id).not.toBe(a.id);
    expect(b.name).toBe('Harbor (imported)');
    expect(s.importTheme(out.text).name).toBe('Harbor (imported 2)');
    expect(b.revisions[b.current]!.appearance).toEqual(a.revisions[a.current]!.appearance);
    // a built-in's name collides too
    expect(s.importTheme(s.exportTheme('signal').text).name).toBe('Signal (imported)');
  });

  it('an import with replace saves a revision of that theme and applies nothing', () => {
    const { s } = fresh();
    const a = s.create({ name: 'Target', appearance: look() });
    const r = s.importTheme(exportThemeFile({ name: 'Anything' }, look('#445566')), { replace: { themeId: a.id, baseRev: a.rev } });
    expect(r.id).toBe(a.id);
    expect(r.name).toBe('Target');
    expect(r.revisions[r.current]!.appearance.values['accent.base']).toBe('#445566');
    expect(s.payload('desktop').assignments).toEqual({ rev: 0, workspaces: {}, clients: {} });
  });
});

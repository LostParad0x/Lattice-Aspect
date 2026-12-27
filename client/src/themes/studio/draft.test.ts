import { describe, expect, it } from 'vitest';
import { builtinRevision, builtinTheme, resolveTheme, themeFindings } from '@shared/themes';
import { DRAFT_KEY, clearValue, draftFromKept, edit, endGesture, isDirty, keepDraft, newDraft, readKeptDraft, redo, repairFor, resetGroup, resetValue, setKind, setValue, tokenStates, undo } from './draft';

const signal = builtinTheme('signal')!;
const start = () => newDraft({ ref: { themeId: 'signal', revision: builtinRevision(signal) }, name: signal.name, description: signal.description, builtin: true, appearance: signal.appearance });
const memory = () => {
  const m = new Map<string, string>();
  return { m, store: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } };
};

describe('editing a draft', () => {
  it('lets primary buttons follow Accent and respects an explicit fill through save and undo', () => {
    const blue = setValue(start(), 'accent.base', '#2080ff');
    const button = resolveTheme(blue.appearance).values;
    for (const key of ['accent.fill', 'accent.fillHi', 'accent.fillLo']) expect(button[key]).not.toBe(signal.appearance.values[key]);
    const saved = newDraft({ ...blue.base, builtin: false, appearance: blue.appearance });
    expect(resolveTheme(saved.appearance).values['accent.fill']).toBe(button['accent.fill']);
    expect(undo(blue).appearance).toEqual(signal.appearance);
    expect(resetValue(blue, 'accent.base').appearance).toEqual(signal.appearance);
    const custom = setValue(start(), 'accent.fill', '#66ffaa');
    expect(setValue(custom, 'accent.base', '#2080ff').appearance.values['accent.fill']).toBe('#66ffaa');
  });

  it('starts a built-in as a copy with nothing changed, and never changes the built-in', () => {
    const d = start();
    expect(d.name).toBe('Signal copy');
    expect(isDirty(d)).toBe(false);
    const edited = setValue(d, 'accent.base', '#22aa88');
    expect(isDirty(edited)).toBe(true);
    expect(signal.appearance.values['accent.base']).toBe('#a970ff');
    expect(d.appearance).toBe(signal.appearance);
  });

  it('makes a whole slider drag one undo step, and the next drag another', () => {
    let d = start();
    for (const px of [15, 16, 17, 18, 19, 20]) d = setValue(d, 'shape.panel', px, 'drag-1');
    d = endGesture(d);
    for (const px of [10, 8, 6]) d = setValue(d, 'shape.panel', px, 'drag-2');
    expect(d.undo).toHaveLength(2);
    d = undo(d);
    expect(d.appearance.values['shape.panel']).toBe(20);
    d = undo(d);
    expect(d.appearance.values['shape.panel']).toBeUndefined();
    expect(isDirty(d)).toBe(false);
    d = redo(redo(d));
    expect(d.appearance.values['shape.panel']).toBe(6);
    // a new edit after an undo drops what could have been redone
    d = setValue(undo(d), 'shape.card', 4);
    expect(d.redo).toEqual([]);
  });

  it('ignores a value the token cannot take, so the draft is always a valid theme', () => {
    const d = start();
    expect(setValue(d, 'accent.base', 'url(x)')).toBe(d);
    expect(setValue(d, 'shape.panel', 90)).toBe(d);
    expect(setValue(d, 'no.such.token', '#ffffff')).toBe(d);
    expect(setValue(d, 'accent.base', '#a970ff')).toBe(d);
  });

  it('resets a control or a section to the base, undoably, and leaves the rest of the draft', () => {
    let d = setValue(setValue(setValue(start(), 'accent.base', '#22aa88'), 'surface.panel', '#202830'), 'shape.panel', 3);
    d = resetValue(d, 'accent.base');
    expect(d.appearance.values['accent.base']).toBe('#a970ff');
    expect(d.appearance.values['surface.panel']).toBe('#202830');
    d = resetGroup(d, 'surfaces');
    expect(d.appearance.values['surface.panel']).toBe(signal.appearance.values['surface.panel']);
    expect(d.appearance.values['shape.panel']).toBe(3);
    expect(undo(d).appearance.values['surface.panel']).toBe('#202830');
    // resetting what was never changed is not a step
    expect(resetValue(d, 'accent.base')).toBe(d);
  });

  it('keeps an ink set by hand through an accent change, and follows the accent again once it is cleared', () => {
    const base = start();
    expect(tokenStates(base)['accent.ink']).toMatchObject({ set: true, changed: false });
    const moved = setValue(base, 'accent.base', '#ffd24a');
    expect(resolveTheme(moved.appearance).values['accent.ink']).toBe('#170b36');
    const cleared = clearValue(clearValue(moved, 'accent.ink'), 'accent.fill');
    const states = tokenStates(cleared);
    expect(states['accent.ink']).toMatchObject({ set: false, changed: true });
    expect(states['accent.fill']!.value).not.toBe('#c0a2ff');
    expect(themeFindings(cleared.appearance).find((f) => f.id === 'accent.ink on accent.fill')!.pass).toBe(true);
  });

  it('turns a dark theme light in one step that reads, keeping its accent, corners and faces', () => {
    const d = setValue(setValue(start(), 'shape.panel', 20), 'type.heading', 'inter');
    const light = setKind(d, 'light');
    expect(light.appearance.kind).toBe('light');
    expect(light.appearance.values).toEqual({ 'accent.base': '#a970ff', 'shape.panel': 20, 'type.heading': 'inter' });
    expect(themeFindings(light.appearance).filter((f) => !f.pass && f.token.startsWith('text.')).map((f) => f.label)).toEqual([]);
    expect(undo(light).appearance).toBe(d.appearance);
    expect(setKind(d, 'dark')).toBe(d);
  });
});

describe('keeping a draft for later', () => {
  it('keeps unsaved edits, offers them back checked, and never keeps an unchanged draft', () => {
    const { m, store } = memory();
    const d = setValue(start(), 'accent.base', '#22aa88');
    expect(keepDraft(store, d, { scope: 'workspace', workspaceId: 'ws-a' }, new Date('2026-11-20T10:00:00Z'))).toBe(true);
    const kept = readKeptDraft(store)!;
    expect(kept).toMatchObject({ at: '2026-11-20T10:00:00.000Z', name: 'Signal copy', target: { scope: 'workspace', workspaceId: 'ws-a' } });
    const back = draftFromKept(kept);
    expect(back.appearance).toEqual(d.appearance);
    expect(isDirty(back)).toBe(true);
    expect(back.undo).toEqual([]);
    // saved or discarded: nothing is left behind
    expect(keepDraft(store, start())).toBe(true);
    expect(m.has(DRAFT_KEY)).toBe(false);
    expect(keepDraft(store, null)).toBe(true);
  });

  it('says so when the browser will not keep it, and reads nothing from a damaged or tampered copy', () => {
    const d = setValue(start(), 'accent.base', '#22aa88');
    expect(keepDraft(null, d)).toBe(false);
    expect(keepDraft({ getItem: () => null, removeItem: () => undefined, setItem: () => { throw new Error('QuotaExceededError'); } }, d)).toBe(false);
    const { m, store } = memory();
    m.set(DRAFT_KEY, '{not json');
    expect(readKeptDraft(store)).toBeNull();
    keepDraft(store, d);
    const tampered = JSON.parse(m.get(DRAFT_KEY)!);
    tampered.appearance.values['accent.base'] = 'url(https://x.example/a.png)';
    m.set(DRAFT_KEY, JSON.stringify(tampered));
    expect(readKeptDraft(store)).toBeNull();
    expect(readKeptDraft({ getItem: () => { throw new Error('denied'); }, setItem: () => undefined, removeItem: () => undefined })).toBeNull();
  });

  it('edit() with the same appearance is no step', () => {
    const d = start();
    expect(edit(d, d.appearance)).toBe(d);
  });
});

describe('the readability repair', () => {
  it('offers one colour that reads on every surface the token is checked on, not only the one pressed (walkthrough 2026-11-21)', () => {
    // muted text nearly the panel colour: repaired for the panel alone it still failed on a raised card and in a menu
    const d = setValue(start(), 'text.muted', '#2a2534');
    const perFinding = themeFindings(d.appearance).find((f) => f.id === 'text.muted on surface.panel')!.repair!;
    const once = setValue(d, 'text.muted', perFinding);
    expect(themeFindings(once.appearance).some((f) => f.token === 'text.muted' && !f.pass)).toBe(true);
    const fix = repairFor(d.appearance, 'text.muted')!;
    expect(fix).toMatch(/^#[0-9a-f]{6}$/);
    const fixed = setValue(d, 'text.muted', fix);
    expect(themeFindings(fixed.appearance).filter((f) => f.token === 'text.muted' && !f.pass)).toEqual([]);
  });

  it('offers nothing for a token that already reads', () => {
    expect(repairFor(start().appearance, 'text.muted')).toBeNull();
  });
});

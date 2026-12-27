import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { isolateHistory, undo, undoDepth } from '@codemirror/commands';
import { builtinTheme, compileTheme } from '@shared/themes';
import { baseExtensions, editorTheme, themeCompartment } from './cm';

const signal = compileTheme(builtinTheme('signal')!.appearance).editor;
const paper = compileTheme(builtinTheme('paper')!.appearance).editor;

/** A change as typing makes one, kept as its own step of the undo history. */
const type = (state: EditorState, from: number, to: number, insert: string) =>
  state.update({ changes: { from, to, insert }, userEvent: 'input.type', annotations: isolateHistory.of('full') }).state;

describe('the editor takes a new theme in place (Theme Studio, 2026-11-20)', () => {
  it('keeps the text, the selection and the undo history when the theme compartment is reconfigured', () => {
    let state = EditorState.create({ doc: 'const a = 1;\n', extensions: baseExtensions({ path: 'notes.ts', readOnly: false, onSave: () => undefined, colors: signal }) });
    state = type(state, state.doc.length, state.doc.length, 'let b = 2;');
    state = type(state, 0, 5, 'let');
    state = state.update({ selection: EditorSelection.create([EditorSelection.range(2, 7), EditorSelection.cursor(12)], 1) }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(true);
    const before = { text: state.doc.toString(), selection: state.selection.toJSON(), depth: undoDepth(state) };
    expect(before.depth).toBe(2);

    const after = state.update({ effects: themeCompartment.reconfigure(editorTheme(paper)) }).state;

    // the colours changed: the compartment now holds a light theme
    expect(after.facet(EditorView.darkTheme)).toBe(false);
    expect(themeCompartment.get(after)).not.toBe(themeCompartment.get(state));
    // and nothing that is the user's did
    expect(after.doc.toString()).toBe(before.text);
    expect(after.selection.toJSON()).toEqual(before.selection);
    expect(undoDepth(after)).toBe(before.depth);

    // undo still undoes the change made before the theme changed, and then the one before it
    let undone: EditorState | undefined;
    expect(undo({ state: after, dispatch: (tr) => void (undone = tr.state) })).toBe(true);
    expect(undone!.doc.toString()).toBe('const a = 1;\nlet b = 2;');
    expect(undone!.facet(EditorView.darkTheme)).toBe(false);
    let first: EditorState | undefined;
    undo({ state: undone!, dispatch: (tr) => void (first = tr.state) });
    expect(first!.doc.toString()).toBe('const a = 1;\n');
  });

  it('starts in Signal when no colours are given, and a dark theme marks itself dark', () => {
    const state = EditorState.create({ doc: '', extensions: baseExtensions({ path: 'a.md', readOnly: true, onSave: () => undefined }) });
    expect(state.facet(EditorView.darkTheme)).toBe(true);
    const light = state.update({ effects: themeCompartment.reconfigure(editorTheme(paper)) }).state;
    expect(light.facet(EditorView.darkTheme)).toBe(false);
    expect(light.readOnly).toBe(true);
  });
});

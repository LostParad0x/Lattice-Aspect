import { Annotation, Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection, crosshairCursor, dropCursor } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { tags as t } from '@lezer/highlight';
import { DEFAULT_THEME_ID, builtinTheme, compileTheme, type EditorColors } from '@shared/themes';
import { editorAnnotationsExtension, type EditorAnnotationsOptions } from './annotations';

/** CodeMirror for the Editor panel: the language by extension, the theme's editor colours, explicit save on Ctrl+S. */

/** Marks a change that came from another view of the same document (it is not sent back). */
export const remote = Annotation.define<boolean>();

export function languageFor(path: string): Extension {
  const ext = path.toLowerCase().split('.').pop() ?? '';
  switch (ext) {
    case 'ts':
    case 'mts':
    case 'cts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'json':
    case 'jsonc':
      return json();
    case 'css':
      return css();
    case 'html':
    case 'htm':
      return html();
    case 'md':
    case 'markdown':
      return markdown();
    case 'py':
      return python();
    default:
      return [];
  }
}

export const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/**
 * The editor's colours from the theme (Theme Studio, 2026-11-20: shared/themes.ts `EditorColors`, compiled with the rest of
 * the theme): the theme itself and the syntax colours, as one extension. The editor holds it in `themeCompartment`, so a
 * theme change reconfigures that compartment in place: the text, the undo history, the selection and the scroll stay.
 * The roles are the Build reference's (2026-10-11): keywords, types, warm functions and strings, quiet comments.
 */
export function editorTheme(colors: EditorColors): Extension {
  const s = colors.syntax;
  const syntax = (key: string, fallback: string) => s[key] ?? fallback;
  const highlight = HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.self], color: syntax('keyword', colors.foreground) },
    { tag: [t.string, t.special(t.string), t.regexp], color: syntax('string', colors.foreground) },
    { tag: [t.number, t.bool, t.null, t.atom], color: syntax('number', colors.foreground) },
    { tag: [t.comment, t.lineComment, t.blockComment], color: syntax('comment', colors.faint), fontStyle: 'italic' },
    { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: syntax('type', colors.foreground) },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName))], color: syntax('function', colors.foreground) },
    { tag: [t.propertyName, t.attributeName], color: syntax('property', colors.foreground) },
    { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: syntax('definition', colors.foreground) },
    { tag: [t.tagName], color: syntax('keyword', colors.foreground) },
    { tag: [t.heading], color: syntax('heading', colors.foreground), fontWeight: '600' },
    { tag: [t.link, t.url], color: syntax('type', colors.foreground), textDecoration: 'underline' },
    { tag: [t.emphasis], fontStyle: 'italic' },
    { tag: [t.strong], fontWeight: '600' },
    { tag: [t.invalid], color: syntax('invalid', colors.foreground) },
  ]);
  const theme = EditorView.theme(
    {
      // the reading text size (workspaces/ScaleControls.tsx) grows the code without enlarging the panel around it
      '&': { height: '100%', backgroundColor: colors.background, color: colors.foreground, fontSize: 'calc(13.5px * var(--reading-scale, 1))' },
      '.cm-scroller': { fontFamily: "var(--font-mono, 'JetBrains Mono Variable', 'Cascadia Mono', Consolas, monospace)", lineHeight: '1.62' },
      '.cm-content': { caretColor: colors.caret, padding: '10px 0' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: colors.caret, borderLeftWidth: '2px' },
      '&.cm-focused': { outline: 'none' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: `${colors.selection} !important` },
      '.cm-gutters': { backgroundColor: colors.background, color: colors.gutter, border: 'none', paddingLeft: '6px' },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 12px 0 8px', minWidth: '34px' },
      '.cm-activeLine': { backgroundColor: colors.activeLine },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: colors.caret },
      '.cm-foldGutter .cm-gutterElement': { color: colors.gutter },
      '.cm-foldPlaceholder': { backgroundColor: colors.activeLine, border: 'none', color: colors.faint },
      '.cm-searchMatch': { backgroundColor: colors.match, outline: `1px solid ${colors.matchLine}` },
      '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: colors.matchLine },
      '.cm-selectionMatch': { backgroundColor: colors.activeLine },
      '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: colors.match, outline: `1px solid ${colors.matchLine}` },
      '.cm-panels': { backgroundColor: colors.panel, color: colors.foreground, borderTop: `1px solid ${colors.border}` },
      '.cm-panels input, .cm-panels button': { fontFamily: 'inherit' },
      '.cm-textfield': { backgroundColor: colors.field, border: `1px solid ${colors.border}`, color: colors.fieldText, borderRadius: '5px' },
      '.cm-button': { backgroundImage: 'none', backgroundColor: colors.activeLine, border: `1px solid ${colors.border}`, color: colors.fieldText, borderRadius: '5px' },
      '.cm-tooltip': { backgroundColor: colors.tooltip, border: `1px solid ${colors.border}` },
    },
    { dark: colors.dark },
  );
  return [theme, syntaxHighlighting(highlight)];
}

/** Where the editor's colours live in its state: reconfigured in place when its document's theme changes. */
export const themeCompartment = new Compartment();

/** Signal's editor colours, for an editor made before any theme is known (a test, a stray document). */
let signalColors: EditorColors | undefined;
export const defaultEditorColors = (): EditorColors => (signalColors ??= compileTheme(builtinTheme(DEFAULT_THEME_ID)!.appearance).editor);

export function baseExtensions(opts: { path: string; readOnly: boolean; onSave: () => void; colors?: EditorColors; annotations?: EditorAnnotationsOptions }): Extension[] {
  return [
    ...(opts.annotations ? [editorAnnotationsExtension(opts.annotations)] : []),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => (opts.onSave(), true) },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      // Tab indents; Escape then Tab moves focus on (CodeMirror's own accessible escape)
      indentWithTab,
    ]),
    languageFor(opts.path),
    themeCompartment.of(editorTheme(opts.colors ?? defaultEditorColors())),
    EditorState.readOnly.of(opts.readOnly),
    EditorView.editable.of(!opts.readOnly),
    EditorView.lineWrapping,
  ];
}

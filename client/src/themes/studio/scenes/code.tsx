import type { CSSProperties } from 'react';
import { FileText } from 'lucide-react';
import type { EditorColors, TerminalColors } from '@shared/themes';
import { LineDiff } from '../../../components/ui';
import { Part, SceneRoot } from './common';
import type { Scene, SceneProps } from './types';
import '../../../panels/diff-review.css';

/**
 * Code and terminal (Theme Studio scene). The editor and the terminal take their colours in script (CodeMirror's theme
 * and xterm's), so this scene paints plain elements from the compiled theme's `editor` and `terminal` colours, inline:
 * the background, text, gutter numbers, the active line, a selection, a search match and each syntax colour; and the
 * terminal's background, text, a prompt, its sixteen colours by name, the cursor and a selection. Neither CodeMirror nor
 * xterm is started. Between them, a diff in the app's own classes (panels/diff-review.css `.diff-file`, and
 * components/ui.tsx LineDiff, imported: it takes two strings and reads nothing).
 */

type Tok = [kind: string, text: string];
/** Sample TypeScript as tokens; the kind names the compiled `syntax` colour (plain text takes the editor's foreground). */
const CODE: Tok[][] = [
  [['comment', '// Sample code: a small list reader, for colour only']],
  [['keyword', 'import'], ['', ' { '], ['definition', 'readFile'], ['', ' } '], ['keyword', 'from'], ['', ' '], ['string', "'node:fs/promises'"], ['', ';']],
  [],
  [['keyword', 'export'], ['', ' '], ['keyword', 'interface'], ['', ' '], ['type', 'SampleItem'], ['', ' {']],
  [['', '  '], ['property', 'name'], ['', ': '], ['type', 'string'], ['', ';']],
  [['', '  '], ['property', 'count'], ['', ': '], ['type', 'number'], ['', ';']],
  [['', '}']],
  [],
  [['keyword', 'export'], ['', ' '], ['keyword', 'async'], ['', ' '], ['keyword', 'function'], ['', ' '], ['function', 'readItems'], ['', '('], ['definition', 'path'], ['', ': '], ['type', 'string'], ['', '): '], ['type', 'Promise'], ['', '<'], ['type', 'SampleItem'], ['', '[]> {']],
  [['', '  '], ['keyword', 'const'], ['', ' '], ['definition', 'text'], ['', ' = '], ['keyword', 'await'], ['', ' '], ['function', 'readFile'], ['', '(path, '], ['string', "'utf8'"], ['', ');']],
  [['', '  '], ['keyword', 'const'], ['', ' '], ['definition', 'limit'], ['', ' = '], ['number', '42'], ['', '; '], ['comment', '// at most 42 sample rows']],
  [['', '  '], ['keyword', 'return'], ['', ' '], ['function', 'JSON'], ['', '.'], ['function', 'parse'], ['', '(text).'], ['function', 'slice'], ['', '('], ['number', '0'], ['', ', limit);']],
  [['', '}']],
  [['invalid', 'readItems('], ['comment', ' // an unfinished call, drawn as invalid']],
];
const ACTIVE = 9; // the line the caret is on (0-based)
const SELECTED: [line: number, start: number] = [11, 2]; // a selection over "return" on line 12
const MATCH = 'SampleItem'; // the search term, marked where it appears

function tokenStyle(e: EditorColors, kind: string): CSSProperties | undefined {
  return kind ? { color: e.syntax[kind] ?? e.foreground } : undefined;
}

function Editor({ e }: { e: EditorColors }) {
  return (
    <div className="ths-editor" role="img" aria-label="A sample of code in the theme's editor colours" style={{ background: e.background, color: e.foreground, borderColor: e.border }}>
      {CODE.map((line, i) => (
        <div key={i} className="ths-line" style={i === ACTIVE ? { background: e.activeLine } : undefined}>
          <span className="ths-gutter" style={{ color: i === ACTIVE ? e.foreground : e.gutter }}>{i + 1}</span>
          <span className="ths-src">
            {line.length ? line.map(([kind, text], k) => {
              if (i === SELECTED[0] && k === SELECTED[1]) return <span key={k} style={{ ...tokenStyle(e, kind), background: e.selection }}>{text}</span>;
              if (text === MATCH) return <span key={k} style={{ ...tokenStyle(e, kind), background: e.match, outline: `1px solid ${e.matchLine}` }}>{text}</span>;
              return <span key={k} style={tokenStyle(e, kind)}>{text}</span>;
            }) : ' '}
            {i === ACTIVE ? <span className="ths-caret" aria-hidden style={{ borderLeftColor: e.caret }} /> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

function SyntaxKey({ e }: { e: EditorColors }) {
  return (
    <ul className="ths-swatches" aria-label="The editor's syntax colours">
      {Object.entries(e.syntax).map(([kind, color]) => (
        <li key={kind} className="ths-swatch-item" style={{ background: e.background, color }}>
          <i className="ths-swatch" style={{ background: color }} aria-hidden />{kind}
        </li>
      ))}
    </ul>
  );
}

const BEFORE = ['export function readItems(path: string) {', '  const text = readFileSync(path, "utf8");', '  return JSON.parse(text);', '}'].join('\n');
const AFTER = ['export async function readItems(path: string) {', '  const text = await readFile(path, "utf8");', '  return JSON.parse(text);', '}'].join('\n');

function Diff() {
  return (
    <>
      <article className="diff-file">
        <header><code>src/sample.ts</code><button type="button" className="btn ghost sm"><FileText size={12} /> Open</button></header>
        <pre>
          <span className="meta">{'diff --git a/src/sample.ts b/src/sample.ts\n'}</span>
          <span className="hunk">{'@@ -1,4 +1,4 @@ sample\n'}</span>
          <span className="del">{'-export function readItems(path: string) {\n'}</span>
          <span className="add">{'+export async function readItems(path: string) {\n'}</span>
          <span className="del">{'-  const text = readFileSync(path, "utf8");\n'}</span>
          <span className="add">{'+  const text = await readFile(path, "utf8");\n'}</span>
          <span>{'   return JSON.parse(text);\n'}</span>
          <span>{' }\n'}</span>
        </pre>
      </article>
      <LineDiff a={BEFORE} b={AFTER} />
    </>
  );
}

const ANSI = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];

function Terminal({ t }: { t: TerminalColors }) {
  const a = t.ansi;
  return (
    <div className="ths-term" role="img" aria-label="A sample terminal in the theme's terminal colours" style={{ background: t.background, color: t.foreground }}>
      <div><span style={{ color: a[2] }}>sample@pc</span> <span style={{ color: a[4] }}>~/sample-project</span> <span style={{ color: a[5] }}>(sample-branch)</span> $ npm test</div>
      <div><span style={{ color: a[10] }}>✓</span> sample reads its list <span style={{ color: a[8] }}>(12 ms)</span></div>
      <div><span style={{ color: a[1] }}>✗</span> sample keeps the limit <span style={{ color: a[3] }}>warning: 1 skipped</span></div>
      <div>Tests: <span style={{ color: a[9] }}>1 failed</span>, <span style={{ color: a[2] }}>1 passed</span>, <span style={{ color: a[6] }}>2 total</span> <span style={{ background: t.selectionBackground }}>a selected span</span></div>
      <div><span style={{ color: a[2] }}>sample@pc</span> <span style={{ color: a[4] }}>~/sample-project</span> $ <span className="ths-cursor" style={{ background: t.cursor, color: t.cursorAccent }}>&nbsp;</span></div>
      <ul className="ths-ansi" aria-label="The terminal's sixteen colours">
        {a.map((color, i) => (
          <li key={i} className="ths-ansi-item">
            <i className="ths-swatch" style={{ background: color }} aria-hidden />
            <span style={{ color: i === 0 || i === 8 ? t.foreground : color }}>{i >= 8 ? `Bright ${ANSI[i - 8]!.toLowerCase()}` : ANSI[i]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function render({ compiled, narrow }: SceneProps) {
  return (
    <SceneRoot id="code" label="Code and terminal" narrow={narrow}>
      <div className="ths-code-grid">
        <Part title="Editor · active line, a selection, a search match and each syntax colour">
          <Editor e={compiled.editor} />
          <SyntaxKey e={compiled.editor} />
        </Part>
        <Part title="Changes · removed, added and unchanged lines">
          <Diff />
        </Part>
      </div>
      <Part title="Terminal · a prompt, the sixteen colours, the cursor and a selection">
        <Terminal t={compiled.terminal} />
      </Part>
    </SceneRoot>
  );
}

export const codeScene: Scene = {
  id: 'code',
  label: 'Code and terminal',
  about: 'A code sample in the editor’s colours, a diff, and a terminal with its sixteen colours.',
  render,
};

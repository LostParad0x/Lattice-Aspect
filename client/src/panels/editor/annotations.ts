import { RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, gutter, type DecorationSet } from '@codemirror/view';
import type { DiffAnnotationRecord, LinkedFindingInfo, LinkedWaiverInfo } from '../annotations/types';
import {
  badgeToneForAnnotations,
  matchesLiveAnchorTarget,
  type LineBadgeTone,
  type LiveAnchorTarget,
} from '../annotations/diff-lines';

/**
 * CodeMirror 6 extension for Stage 5 Approved Layout C:
 * renders clickable annotation gutter badges and anchored line-highlight decorations
 * synced with the collapsible annotation rail / inline fallback.
 */

export interface EditorAnnotationState {
  annotations: readonly DiffAnnotationRecord[];
  selectedId: string | null;
  findingsById?: ReadonlyMap<string, LinkedFindingInfo>;
  waiversByFindingId?: ReadonlyMap<string, LinkedWaiverInfo>;
  /** Optional strict revision/snapshot identity filter; when set, non-matching notes are excluded from live markers. */
  anchorTarget?: LiveAnchorTarget;
}

export interface EditorAnnotationsOptions {
  onMarkerClick?: (annotationIds: readonly string[], lineNumber: number) => void;
}

const EMPTY_STATE: EditorAnnotationState = {
  annotations: [],
  selectedId: null,
};

export const setEditorAnnotations = StateEffect.define<EditorAnnotationState>();

export const editorAnnotationsField = StateField.define<EditorAnnotationState>({
  create: () => EMPTY_STATE,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorAnnotations)) return effect.value;
    }
    return value;
  },
});

class AnnotationGutterMarker extends GutterMarker {
  constructor(
    readonly annotationIds: readonly string[],
    readonly lineNumber: number,
    readonly tone: LineBadgeTone,
    readonly onClick?: (annotationIds: readonly string[], lineNumber: number) => void,
  ) {
    super();
  }

  override eq(other: GutterMarker): boolean {
    if (!(other instanceof AnnotationGutterMarker)) return false;
    return (
      other.lineNumber === this.lineNumber &&
      other.tone === this.tone &&
      other.annotationIds.length === this.annotationIds.length &&
      other.annotationIds.every((id, i) => id === this.annotationIds[i])
    );
  }

  override toDOM(): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cm-ann-marker t-${this.tone}`;
    btn.dataset.annotationId = this.annotationIds[0] ?? '';
    btn.dataset.line = String(this.lineNumber);
    const count = this.annotationIds.length;
    btn.textContent = this.tone === 'blocking' ? '!' : String(count);
    const statusWord =
      this.tone === 'blocking'
        ? 'blocking'
        : this.tone === 'outdated'
          ? 'outdated'
          : this.tone === 'resolved'
            ? 'resolved'
            : this.tone === 'routed'
              ? 'filed'
              : 'open';
    btn.setAttribute('aria-label', `${count} ${statusWord} annotation${count === 1 ? '' : 's'} on line ${this.lineNumber}`);
    btn.title = `${count} ${statusWord} annotation${count === 1 ? '' : 's'} (L${this.lineNumber}) — click to inspect`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick?.(this.annotationIds, this.lineNumber);
    });
    return btn;
  }
}

class SpacerGutterMarker extends GutterMarker {
  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-ann-marker';
    span.style.visibility = 'hidden';
    span.textContent = '1';
    return span;
  }
}

function isValidLiveLineRange(startLine: number, endLine: number, docLines: number): boolean {
  return (
    Number.isInteger(startLine)
    && Number.isInteger(endLine)
    && startLine >= 1
    && endLine >= startLine
    && endLine <= docLines
  );
}

function liveEditorAnnotations(data: EditorAnnotationState, docLines: number): DiffAnnotationRecord[] {
  if (docLines === 0) return [];
  return data.annotations.filter((ann) => {
    if (ann.side !== 'after') return false;
    // BB-7: NEVER clamp stale or out-of-bounds line numbers onto unrelated live document lines!
    if (!isValidLiveLineRange(ann.startLine, ann.endLine, docLines)) return false;
    if (data.anchorTarget && !matchesLiveAnchorTarget(ann, { ...data.anchorTarget, side: 'after' })) {
      return false;
    }
    return true;
  });
}

function buildLineDecorations(state: { doc: { lines: number; line: (n: number) => { from: number } }; field: <T>(f: StateField<T>) => T }): DecorationSet {
  const data = state.field(editorAnnotationsField);
  const afterAnns = liveEditorAnnotations(data, state.doc.lines);
  if (!afterAnns.length) return Decoration.none;

  const byLine = new Map<number, DiffAnnotationRecord[]>();
  for (const ann of afterAnns) {
    for (let ln = ann.startLine; ln <= ann.endLine; ln++) {
      let bucket = byLine.get(ln);
      if (!bucket) {
        bucket = [];
        byLine.set(ln, bucket);
      }
      bucket.push(ann);
    }
  }

  const builder = new RangeSetBuilder<Decoration>();
  const sortedLines = [...byLine.keys()].sort((a, b) => a - b);
  for (const ln of sortedLines) {
    const list = byLine.get(ln)!;
    const tone = badgeToneForAnnotations(list, data.findingsById, data.waiversByFindingId);
    const isSelected = Boolean(data.selectedId && list.some((a) => a.id === data.selectedId));
    const cls = [
      tone === 'blocking'
        ? 'cm-ann-line-blocker'
        : tone === 'outdated'
          ? 'cm-ann-line-outdated'
          : tone === 'resolved'
            ? 'cm-ann-line-resolved'
            : 'cm-ann-line',
      isSelected ? 'cm-ann-line-selected' : '',
    ]
      .filter(Boolean)
      .join(' ');
    builder.add(state.doc.line(ln).from, state.doc.line(ln).from, Decoration.line({ attributes: { class: cls } }));
  }

  return builder.finish();
}

export function editorAnnotationsExtension(opts: EditorAnnotationsOptions = {}): Extension {
  const decorations = EditorView.decorations.compute([editorAnnotationsField, 'doc'], (state) => buildLineDecorations(state));

  const annGutter = gutter({
    class: 'cm-ann-gutter',
    markers(view) {
      const data = view.state.field(editorAnnotationsField);
      const afterAnns = liveEditorAnnotations(data, view.state.doc.lines);
      const builder = new RangeSetBuilder<GutterMarker>();
      if (!afterAnns.length) return builder.finish();

      const byStart = new Map<number, DiffAnnotationRecord[]>();
      for (const ann of afterAnns) {
        const ln = ann.startLine;
        let bucket = byStart.get(ln);
        if (!bucket) {
          bucket = [];
          byStart.set(ln, bucket);
        }
        bucket.push(ann);
      }

      const sortedLines = [...byStart.keys()].sort((a, b) => a - b);
      for (const ln of sortedLines) {
        const list = byStart.get(ln)!;
        const tone = badgeToneForAnnotations(list, data.findingsById, data.waiversByFindingId);
        const line = view.state.doc.line(ln);
        builder.add(
          line.from,
          line.from,
          new AnnotationGutterMarker(
            list.map((a) => a.id),
            ln,
            tone,
            opts.onMarkerClick,
          ),
        );
      }
      return builder.finish();
    },
    initialSpacer: () => new SpacerGutterMarker(),
  });

  return [editorAnnotationsField, decorations, annGutter];
}

/** Smoothly scroll the CodeMirror view to an annotation's anchored line without editing or clamping out-of-bounds lines. */
export function scrollToAnnotationLine(view: EditorView | undefined, lineNumber: number): void {
  if (!view || view.state.doc.lines === 0) return;
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > view.state.doc.lines) return;
  const line = view.state.doc.line(lineNumber);
  view.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
  });
}

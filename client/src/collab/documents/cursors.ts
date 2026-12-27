import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';

/**
 * Other people's cursors and selections in a shared document's editor (package 4E), and the ranges comments are anchored
 * on. Each person's caret carries their name, always shown (colour is never the only signal); the colour is their
 * identity hue, set inline as --ident (the stylesheet only reads the variable). Positions are mapped through every edit
 * between updates, so a remote caret stays where it was while this person types.
 */

export interface PeerMark { key: string; name: string; color: string; from: number; to: number; head: number }
export interface AnchorMark { id: string; from: number; to: number; kind: 'comment' | 'suggestion'; focused: boolean }

export const setPeers = StateEffect.define<PeerMark[]>();
export const setAnchors = StateEffect.define<AnchorMark[]>();

class PeerCaret extends WidgetType {
  readonly name: string;
  readonly color: string;
  constructor(name: string, color: string) { super(); this.name = name; this.color = color; }
  override eq(other: PeerCaret): boolean { return other.name === this.name && other.color === this.color; }
  toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = 'cm-peer-caret';
    caret.style.setProperty('--ident', this.color);
    caret.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'cm-peer-name';
    label.textContent = this.name;
    caret.appendChild(label);
    return caret;
  }
  override ignoreEvent(): boolean { return true; }
}

const clamp = (n: number, len: number) => Math.max(0, Math.min(n, len));

function peerDecorations(peers: readonly PeerMark[], len: number): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const p of peers) {
    const from = clamp(Math.min(p.from, p.to), len), to = clamp(Math.max(p.from, p.to), len), head = clamp(p.head, len);
    if (to > from) out.push(Decoration.mark({ class: 'cm-peer-sel', attributes: { style: `--ident: ${p.color}`, title: `${p.name}’s selection` } }).range(from, to));
    out.push(Decoration.widget({ widget: new PeerCaret(p.name, p.color), side: 1 }).range(head));
  }
  return Decoration.set(out, true);
}

function anchorDecorations(anchors: readonly AnchorMark[], len: number): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const a of anchors) {
    const from = clamp(a.from, len), to = clamp(a.to, len);
    if (to <= from) continue;
    out.push(Decoration.mark({ class: `cm-doc-anchor ${a.kind}${a.focused ? ' focused' : ''}`, attributes: { title: a.kind === 'comment' ? 'Commented text' : 'Text with a suggestion' } }).range(from, to));
  }
  return Decoration.set(out, true);
}

const peerField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let v = value.map(tr.changes);
    for (const e of tr.effects) if (e.is(setPeers)) v = peerDecorations(e.value, tr.state.doc.length);
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const anchorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let v = value.map(tr.changes);
    for (const e of tr.effects) if (e.is(setAnchors)) v = anchorDecorations(e.value, tr.state.doc.length);
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function sharedMarks(): Extension { return [anchorField, peerField]; }

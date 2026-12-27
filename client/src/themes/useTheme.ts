import { useEffect, useState, type RefObject } from 'react';
import { themeHosts, type ThemeView } from './runtime';

/**
 * The theme of the document an element is drawn in (Theme Studio, 2026-11-20), for the renderers that take colours in
 * script: the terminal, the editor, Dockview and the canvases. A theme change never remounts them; each takes the new
 * view and re-colours in place.
 *
 * A panel can move to another window (a panel window, a workspace window) without React rendering it again, so the
 * document is never remembered: it is looked up from the element each time a host applies something. An element in a
 * document with no host of its own (a test, a stray portal) follows the main document, as `themeHosts.viewFor` does.
 */

const mainDocument = (): Document | undefined => (typeof document !== 'undefined' ? document : undefined);

/** Whether an apply on `doc` is the one the element's document shows. */
function shows(doc: Document, elDoc: Document): boolean {
  return doc === elDoc || (!themeHosts.of(elDoc) && doc === mainDocument());
}

/**
 * For class-based engines: calls `fn` now with the element's current view (when there is one), then after every apply
 * to the element's current document. When the element has moved to another document since the last call, the next apply
 * anywhere hands it its new document's view. Returns the unsubscribe; nothing is left listening after it.
 */
export function onThemeFor(getEl: () => Element | null | undefined, fn: (view: ThemeView) => void): () => void {
  let last: Document | undefined;
  const deliver = (view: ThemeView | undefined, doc: Document | undefined) => {
    if (!view) return;
    last = doc;
    fn(view);
  };
  const el = getEl();
  if (el) deliver(themeHosts.viewFor(el.ownerDocument), el.ownerDocument);
  let live = true;
  const off = themeHosts.onApply((doc, view) => {
    if (!live) return;
    const now = getEl()?.ownerDocument;
    if (!now) return;
    if (shows(doc, now)) deliver(view, now);
    // moved since the last delivery: its own document's view, whichever document this apply was for
    else if (now !== last) deliver(themeHosts.viewFor(now), now);
  });
  return () => {
    live = false;
    off();
  };
}

/**
 * The theme view of the document `ref`'s element is in, kept current. The first render (before the element exists) reads
 * the main document's; the effect reads the element's own on mount and after each apply.
 */
export function useThemeOf(ref: RefObject<Element | null>): ThemeView | undefined {
  const [view, setView] = useState<ThemeView | undefined>(() => themeHosts.viewFor(ref.current?.ownerDocument));
  useEffect(() => onThemeFor(() => ref.current, setView), [ref]);
  return view;
}

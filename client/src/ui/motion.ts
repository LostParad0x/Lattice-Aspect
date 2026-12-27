import { useCallback, useLayoutEffect, useState } from 'react';

/**
 * Motion helpers for the decision and question cards (2026-12-01, slice 2; docs/UI-STANDARD.md, "Decisions and
 * questions").
 *
 * reducedMotion: the app's convention, as turn.css and the canvas read it: Settings' Motion off always reduces, Settings'
 * Motion on never does, and otherwise the system's reduce setting decides. What a script does (an auto-advance, a measured
 * height) follows the same rule the stylesheets follow. With no document (a test, the server) it reports reduced, so
 * nothing is scheduled.
 */
export function reducedMotion(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (!doc) return true;
  const m = doc.documentElement.getAttribute('data-motion');
  if (m === 'off') return true;
  if (m === 'on') return false;
  return doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/**
 * The height of the element `ref` is given (the question shown in a stack), kept as it changes, so the stack around it
 * can ease between heights (Beautiful UI's ApprovalCard: the card's height follows the question). Undefined until the
 * element is measured, so the first draw is at its natural height and nothing eases in. The easing itself is the
 * stylesheet's, which drops it under reduced motion.
 */
export function useEasedHeight<T extends HTMLElement>(): { ref: (el: T | null) => void; el: T | null; height?: number } {
  const [el, setEl] = useState<T | null>(null), [height, setHeight] = useState<number>();
  const ref = useCallback((node: T | null) => setEl(node), []);
  useLayoutEffect(() => {
    if (!el) return undefined;
    setHeight(el.offsetHeight);
    const view = el.ownerDocument.defaultView;
    if (!view || typeof view.ResizeObserver === 'undefined') return undefined;
    const ro = new view.ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return { ref, el, height };
}

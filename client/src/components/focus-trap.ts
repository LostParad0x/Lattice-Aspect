import { useLayoutEffect, type RefObject } from 'react';

/**
 * Keyboard focus in a dialog (2026-11-20 cross-check, F9): Tab and Shift+Tab stay inside it, wrapping at either end, and
 * when it closes focus goes back to what had it before it opened. The dialog's own document is used, so a dialog in a
 * panel or workspace window traps and restores there. Shared by the dialogs (ModalBody in ui.tsx) and the palette.
 */

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Where Tab goes from `current` among `items`: undefined leaves it to the browser (a move between two inside). */
export function trapTarget<T>(items: readonly T[], current: unknown, back: boolean): T | undefined {
  if (!items.length) return undefined;
  const i = items.indexOf(current as T);
  // focus on the dialog itself, or somewhere it should not be: into the dialog, at the end Tab moves towards
  if (i === -1) return back ? items[items.length - 1] : items[0];
  if (back && i === 0) return items[items.length - 1];
  if (!back && i === items.length - 1) return items[0];
  return undefined;
}

/**
 * Whether focus goes back to the opener as the dialog closes: only when it is still in the dialog or was lost with it
 * (the page's body). A choice that moved focus somewhere on purpose (a palette command focusing the panel it opened)
 * keeps it there.
 */
export function restoreOnClose(root: { contains(node: Node | null): boolean }, now: Element | null, body: Element | null): boolean {
  return !now || now === body || root.contains(now);
}

export function useFocusTrap(ref: RefObject<HTMLElement | null>, active = true): void {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const doc = root.ownerDocument;
    // a layout effect, so this runs before the dialog moves focus into itself: what had focus is what opened it
    const opener = doc.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest('[hidden],[inert]'));
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const to = trapTarget(items, doc.activeElement, e.shiftKey);
      if (to) {
        e.preventDefault();
        to.focus();
      }
    };
    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
      if (opener && opener !== doc.body && opener.isConnected && restoreOnClose(root, doc.activeElement, doc.body)) opener.focus();
    };
  }, [ref, active]);
}

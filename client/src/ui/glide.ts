import { useCallback, useEffect, type RefObject } from 'react';

/**
 * One gliding highlight for a list (2026-11-30, UI package 2; adapted from Beautiful UI's GlideMenu, MIT, Shane Levine,
 * THIRD_PARTY_NOTICES.md): instead of each row switching its own hover fill, the list has one layer behind its rows that
 * glides to the row under the pointer or with keyboard focus, and rests on the list's "active" row (a menu's focused item,
 * the palette's selected result) when the caller names one. docs/UI-STANDARD.md, "The glide", says when to use it.
 *
 * The layer is a plain `span.ui-glide` the list gets as its first child (aria-hidden, no pointer events), placed by the
 * row's box relative to the list, so a list that scrolls carries it with its rows. The list is marked `data-glide`, which
 * is what ide-refine.css keys on: only there, and only while the app allows motion (`data-fx` on <html>, which the
 * response layer sets from Settings' Motion and the system's reduce), does a row's own hover fill give way to the layer.
 * With motion off, or before the script runs, the rows keep their own fill and the layer is not drawn.
 *
 * Cost: listeners on the list only (pointer over and leave, focus in and out); a row is measured when the pointer or focus
 * reaches it, never per frame. A mutation observer and a resize observer on the list re-place the layer, in one frame,
 * when rows are added, removed or change their active mark, so the highlight survives a list that changes under it.
 */
export interface GlideOptions {
  /** The rows the highlight moves between, as a selector matched inside the list. */
  rows: string;
  /** The row it rests on when the pointer is not over a row (a class or attribute selector, such as `.focus`); without it
   * the highlight fades out when the pointer leaves. A keyboard-focused row is rested on either way. */
  active?: string;
  /** A class for the layer, so each family gives it its own look (`g-menu`, `g-palette`). */
  className?: string;
  /** False: no layer, the rows keep their own hover. Tie it to whether the list is on screen. */
  enabled?: boolean;
}

export interface GlideBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

type RectLike = { top: number; left: number; width: number; height: number };

/**
 * Where the layer goes for a row: the row's box relative to the list's padding edge, in the list's scrolled content (an
 * absolutely placed child of a scrolling list is measured from there and scrolls with it).
 */
export function glideBox(row: RectLike, list: RectLike, scroll: { top: number; left: number }, border: { top: number; left: number }): GlideBox {
  return {
    top: Math.round(row.top - list.top - border.top + scroll.top),
    left: Math.round(row.left - list.left - border.left + scroll.left),
    width: Math.round(row.width),
    height: Math.round(row.height),
  };
}

/** Attaches the glide to a list; returns the clean-up, which removes the layer, the mark and every listener. */
export function attachGlide(list: HTMLElement, opts: Omit<GlideOptions, 'enabled'>): () => void {
  const doc = list.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || !win || typeof list.insertBefore !== 'function') return () => undefined;
  const layer = doc.createElement('span');
  layer.className = opts.className ? `ui-glide ${opts.className}` : 'ui-glide';
  layer.setAttribute('aria-hidden', 'true');
  list.insertBefore(layer, list.firstChild);
  list.setAttribute('data-glide', '');

  let hovered: HTMLElement | null = null;
  let at: HTMLElement | null = null;
  let corner = '';
  let frame = 0;
  const live = () => doc.documentElement.hasAttribute('data-fx');
  const inList = (el: Element | null): el is HTMLElement => !!el && el !== layer && list.contains(el);
  const rowOf = (t: EventTarget | null): HTMLElement | null => {
    const el = t && typeof (t as Element).closest === 'function' ? (t as Element).closest(opts.rows) : null;
    return inList(el) ? el : null;
  };
  const usable = (el: HTMLElement | null): el is HTMLElement => !!el && el.isConnected && !el.matches(':disabled, [aria-disabled="true"]') && !el.closest('[hidden]');
  const focusedRow = (): HTMLElement | null => {
    const f = doc.activeElement;
    if (!f || !inList(f)) return null;
    const row = rowOf(f);
    try {
      return row && f.matches(':focus-visible') ? row : null;
    } catch {
      return null;
    }
  };
  const activeRow = (): HTMLElement | null => {
    if (!opts.active) return null;
    for (const el of list.querySelectorAll<HTMLElement>(opts.rows)) if (el.matches(opts.active) && usable(el)) return el;
    return null;
  };
  /** Where the layer belongs now: the active row while there is one (keyboard choice wins), else the row under the
   * pointer, else a keyboard-focused row. */
  const target = (): HTMLElement | null => {
    const a = activeRow();
    if (a) return a;
    if (usable(hovered)) return hovered;
    return focusedRow();
  };

  const hide = () => {
    if (!at) return;
    layer.removeAttribute('data-on');
    at = null;
  };
  const place = (row: HTMLElement | null) => {
    if (!row || !live()) return hide();
    const box = glideBox(row.getBoundingClientRect(), list.getBoundingClientRect(), { top: list.scrollTop, left: list.scrollLeft }, { top: list.clientTop, left: list.clientLeft });
    const jump = !at;
    // a fresh highlight appears at its row and fades in; it does not fly in from where it was last
    if (jump) layer.setAttribute('data-jump', '');
    if (row !== at) {
      const r = win.getComputedStyle(row).borderRadius;
      if (r !== corner) layer.style.borderRadius = corner = r;
    }
    layer.style.top = `${box.top}px`;
    layer.style.left = `${box.left}px`;
    layer.style.width = `${box.width}px`;
    layer.style.height = `${box.height}px`;
    if (jump) {
      void layer.offsetHeight;
      layer.removeAttribute('data-jump');
    }
    layer.setAttribute('data-on', '');
    at = row;
  };
  const refresh = () => {
    frame = 0;
    if (hovered && !inList(hovered)) hovered = null;
    place(target());
  };
  const soon = () => {
    if (!frame) frame = win.requestAnimationFrame(refresh);
  };

  const over = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const row = rowOf(e.target);
    if (row === hovered) return;
    hovered = row;
    // the pointer leads; a list with an active row makes the hovered row active itself (its own onMouseEnter), and a row
    // that cannot be chosen (a heading, a separator, a disabled item) leaves the layer on the active row
    place(usable(row) ? row : target());
  };
  const leave = () => {
    hovered = null;
    place(target());
  };
  const focusIn = (e: FocusEvent) => {
    const row = rowOf(e.target);
    if (!row || !usable(row)) return;
    let visible = false;
    try {
      visible = (e.target as Element).matches(':focus-visible');
    } catch {
      visible = false;
    }
    if (visible || !hovered) place(opts.active ? target() ?? row : row);
  };
  const focusOut = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (next && list.contains(next)) return;
    if (!hovered) place(activeRow());
  };

  list.addEventListener('pointerover', over, { passive: true });
  list.addEventListener('pointerleave', leave, { passive: true });
  list.addEventListener('focusin', focusIn);
  list.addEventListener('focusout', focusOut);
  const W = win as Window & { MutationObserver?: typeof MutationObserver; ResizeObserver?: typeof ResizeObserver };
  const mutations = typeof W.MutationObserver === 'function' ? new W.MutationObserver(soon) : null;
  mutations?.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-selected', 'aria-current', 'aria-checked', 'aria-disabled', 'disabled', 'hidden'] });
  const sizes = typeof W.ResizeObserver === 'function' ? new W.ResizeObserver(() => at && soon()) : null;
  sizes?.observe(list);
  // a list that opens with a row already active (a menu's first item, the palette's first result) shows it at once
  if (opts.active) place(activeRow());

  return () => {
    list.removeEventListener('pointerover', over);
    list.removeEventListener('pointerleave', leave);
    list.removeEventListener('focusin', focusIn);
    list.removeEventListener('focusout', focusOut);
    mutations?.disconnect();
    sizes?.disconnect();
    if (frame) win.cancelAnimationFrame(frame);
    layer.remove();
    list.removeAttribute('data-glide');
  };
}

/**
 * The glide as a hook: `useGlide(listRef, { rows: '.sw-menu-item', active: '.focus', className: 'g-menu' })`. It attaches
 * once the list is on screen (`enabled`, true by default) and cleans up on unmount or when an option changes.
 */
export function useGlide(ref: RefObject<HTMLElement | null>, { rows, active, className, enabled = true }: GlideOptions): void {
  useEffect(() => {
    const list = ref.current;
    if (!list || !enabled) return;
    return attachGlide(list, { rows, active, className });
  }, [ref, rows, active, className, enabled]);
}

/**
 * The glide as a callback ref (UI package 3, rows and tables): `<ul ref={useGlideRef({ rows: '.fr-row', className: 'g-row' })}>`.
 * For a list that mounts and unmounts on its own (behind a tab, a toggle or a loaded page), where an effect keyed on a
 * ref object would never see it arrive. React 19 calls the clean-up the ref returns when the element goes.
 */
export function useGlideRef({ rows, active, className, enabled = true }: GlideOptions): (el: HTMLElement | null) => (() => void) | undefined {
  return useCallback(
    (el: HTMLElement | null) => {
      if (!el || !enabled) return undefined;
      return attachGlide(el, { rows, active, className });
    },
    [rows, active, className, enabled],
  );
}

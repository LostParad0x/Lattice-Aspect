/**
 * Styled tooltips in place of the browser's (2026-11-30, UI package 2; Beautiful UI's short pop-in and overlay surface,
 * MIT, Shane Levine, THIRD_PARTY_NOTICES.md). The app has no tooltip component: about a thousand controls carry a native
 * `title`. One delegated host per document turns every one of them into a styled tooltip without touching a call site:
 * when the pointer rests on an element with a title (the nearest ancestor that has one), or a keyboard-focused element has
 * one, the host shows the title's text in a `role="tooltip"` element drawn on the theme's overlay surface (ide-refine.css,
 * `.ui-tip`). docs/UI-STANDARD.md, "Tooltips", is the rule: a title is the tooltip; never build another.
 *
 * While a tooltip shows, its element's `title` moves to `data-ui-tip-title` so the browser's own tooltip does not appear
 * as well, and it is put back exactly when the tooltip hides, when the host goes and when the element leaves the page. If
 * the app changes the title meanwhile, the app's value wins and the stashed one is dropped. What assistive technology hears
 * stays the same: a title that was the element's only name becomes its `aria-label` while stashed (never over an existing
 * one), and a title that was its description is pointed at by `aria-describedby` (the tooltip holds the same words).
 *
 * Left alone: anything inside the terminal (`.xterm`), the code editor (`.cm-editor`), the Browser panel's view
 * (`.br-host`), an iframe or an embedded page, SVG `title`s, and any element with `data-ui-tip="off"` on it or an ancestor.
 * Touch pointers never get one. The touch page does not load the host.
 */

/** How long the pointer rests before the first tooltip shows, and how long after one hides the next shows at once. */
export const TIP_DELAY = 450;
export const TIP_WARM = 300;
/** Where a shown element's title waits, and the marks for what the host added to keep the accessible name. */
export const STASH = 'data-ui-tip-title';
const ARIA_MARK = 'data-ui-tip-aria';
const DESC_MARK = 'data-ui-tip-desc';
const SVG_NS = 'http://www.w3.org/2000/svg';
/** Parts that draw their own titles or are another program's surface. */
const SKIP_CLASSES = ['xterm', 'cm-editor', 'br-host'] as const;
const SKIP_TAGS = new Set(['IFRAME', 'WEBVIEW', 'OBJECT', 'EMBED', 'FRAME']);

/** The parts of an element the pure helpers read and write: a real Element has them all. */
export interface TipNode {
  tagName: string;
  namespaceURI: string | null;
  parentElement: TipNode | null;
  textContent: string | null;
  classList?: { contains(c: string): boolean };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  labels?: ArrayLike<unknown> | null;
}

export interface TipSource<T extends TipNode = TipNode> {
  el: T;
  text: string;
}

/** True for an element the host must leave alone, by itself (not its ancestors). */
export function skips(el: TipNode): boolean {
  if (el.getAttribute('data-ui-tip') === 'off') return true;
  if (SKIP_TAGS.has(el.tagName.toUpperCase())) return true;
  return SKIP_CLASSES.some((c) => el.classList?.contains(c));
}

/**
 * The element whose title a tooltip shows for a pointer or focus on `start`: the nearest element (itself or an ancestor)
 * with a non-empty title, or the one shown now (its title stashed). None when that path, or any ancestor above it, opts
 * out or is a part the host leaves alone. SVG elements are passed over (their titles are `<title>` children, not tips).
 */
export function tipSource<T extends TipNode>(start: T | null): TipSource<T> | null {
  let found: TipSource<T> | null = null;
  for (let el: T | null = start; el; el = el.parentElement as T | null) {
    if (skips(el)) return null;
    if (found || el.namespaceURI === SVG_NS) continue;
    const t = el.getAttribute('title') ?? el.getAttribute(STASH);
    if (t && t.trim()) found = { el, text: t };
  }
  return found;
}

/** True when the title is the element's only name: no label of its own, no words inside it, no alt, no labelling element. */
export function titleIsName(el: TipNode): boolean {
  if (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')) return false;
  if ((el.textContent ?? '').trim()) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'IMG' && (el.getAttribute('alt') ?? '').trim()) return false;
  if ((tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') && ((el.labels?.length ?? 0) > 0 || (el.getAttribute('placeholder') ?? '').trim())) return false;
  return true;
}

/**
 * Moves the title aside while its tooltip shows: to `data-ui-tip-title`, with the accessible name kept (`aria-label` when
 * the title was the name, `aria-describedby` to the tooltip when it was the description).
 */
export function stashTitle(el: TipNode, tipId: string): void {
  const text = el.getAttribute('title');
  if (text === null) return;
  el.setAttribute(STASH, text);
  el.removeAttribute('title');
  if (titleIsName(el)) {
    el.setAttribute('aria-label', text);
    el.setAttribute(ARIA_MARK, text);
  } else if ((el.getAttribute('aria-label') ?? '').trim() !== text.trim()) {
    // a title that only repeats the element's aria-label was no description (it is dropped as one), so nothing to keep
    const prev = el.getAttribute('aria-describedby');
    const next = prev ? `${prev} ${tipId}` : tipId;
    el.setAttribute('aria-describedby', next);
    el.setAttribute(DESC_MARK, JSON.stringify({ prev, next }));
  }
}

/**
 * Puts the title back as it was and takes away what the host added. A title the app set while it was stashed wins (the
 * stash is dropped); an `aria-label` or `aria-describedby` the app changed meanwhile is left as the app set it, less the
 * tooltip's own id.
 */
export function restoreTitle(el: TipNode, tipId: string): void {
  const stashed = el.getAttribute(STASH);
  el.removeAttribute(STASH);
  const aria = el.getAttribute(ARIA_MARK);
  if (aria !== null) {
    if (el.getAttribute('aria-label') === aria) el.removeAttribute('aria-label');
    el.removeAttribute(ARIA_MARK);
  }
  const desc = el.getAttribute(DESC_MARK);
  if (desc !== null) {
    let mark: { prev: string | null; next: string } = { prev: null, next: tipId };
    try {
      mark = JSON.parse(desc) as typeof mark;
    } catch {
      /* a mark the host did not write: treat it as the bare id */
    }
    const now = el.getAttribute('aria-describedby');
    if (now === mark.next) {
      if (mark.prev) el.setAttribute('aria-describedby', mark.prev);
      else el.removeAttribute('aria-describedby');
    } else if (now !== null) {
      const rest = now.split(/\s+/).filter((t) => t && t !== tipId).join(' ');
      if (rest) el.setAttribute('aria-describedby', rest);
      else el.removeAttribute('aria-describedby');
    }
    el.removeAttribute(DESC_MARK);
  }
  if (stashed !== null && !el.hasAttribute('title')) el.setAttribute('title', stashed);
}

export interface TipPlace {
  left: number;
  top: number;
  side: 'above' | 'below';
}

/**
 * Where a tooltip goes: centred on the element, above it with a small gap, below when there is no room above (and the
 * side with more room when neither fits), and kept inside the window by `margin`.
 */
export function placeTip(anchor: { left: number; top: number; width: number; height: number }, tip: { width: number; height: number }, view: { width: number; height: number }, gap = 6, margin = 8): TipPlace {
  const roomAbove = anchor.top - gap - margin;
  const roomBelow = view.height - (anchor.top + anchor.height) - gap - margin;
  const side: TipPlace['side'] = tip.height <= roomAbove || (tip.height > roomBelow && roomAbove >= roomBelow) ? 'above' : 'below';
  const rawTop = side === 'above' ? anchor.top - gap - tip.height : anchor.top + anchor.height + gap;
  const top = Math.max(margin, Math.min(rawTop, view.height - margin - tip.height));
  const rawLeft = anchor.left + anchor.width / 2 - tip.width / 2;
  const left = Math.max(margin, Math.min(rawLeft, view.width - margin - tip.width));
  return { left: Math.round(left), top: Math.round(top), side };
}

let seq = 0;

/**
 * The host for one document; returns its clean-up. Listens on the document only (delegated, passive), measures only when
 * a tooltip shows, and watches the shown element only while it shows.
 */
export function attachTooltips(doc: Document): () => void {
  const win = doc.defaultView;
  if (!win || !doc.body || typeof doc.addEventListener !== 'function') return () => undefined;
  const view: Window = win;
  const id = `ui-tip-${++seq}`;
  let tip: HTMLDivElement | null = null;
  let current: { el: HTMLElement; how: 'pointer' | 'focus' } | null = null;
  let timer = 0;
  let warmUntil = 0;
  let suppressed: Element | null = null;
  let watch: MutationObserver | null = null;

  const element = (t: EventTarget | null): HTMLElement | null => (t && typeof (t as Element).getAttribute === 'function' && typeof (t as Element).closest === 'function' ? (t as HTMLElement) : null);
  const ensureTip = (): HTMLDivElement => {
    if (tip && tip.isConnected) return tip;
    tip = doc.createElement('div');
    tip.className = 'ui-tip';
    tip.id = id;
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    doc.body.appendChild(tip);
    return tip;
  };
  const cancel = () => {
    if (timer) view.clearTimeout(timer);
    timer = 0;
  };
  const onScroll = () => hide(false);
  const hide = (warm: boolean) => {
    cancel();
    if (!current) return;
    watch?.disconnect();
    watch = null;
    view.removeEventListener('scroll', onScroll, true);
    restoreTitle(current.el, id);
    if (tip) {
      tip.hidden = true;
      tip.removeAttribute('data-in');
    }
    current = null;
    warmUntil = warm ? Date.now() + TIP_WARM : 0;
  };
  const show = (el: HTMLElement, how: 'pointer' | 'focus', cold: boolean) => {
    cancel();
    if (current?.el === el) return;
    hide(false);
    const text = el.getAttribute('title');
    if (!el.isConnected || !text || !text.trim()) return;
    const t = ensureTip();
    stashTitle(el, id);
    t.textContent = text;
    t.style.left = '0px';
    t.style.top = '0px';
    t.hidden = false;
    const a = el.getBoundingClientRect();
    const r = t.getBoundingClientRect();
    const at = placeTip(a, r, { width: doc.documentElement.clientWidth || view.innerWidth, height: view.innerHeight });
    t.style.left = `${at.left}px`;
    t.style.top = `${at.top}px`;
    t.setAttribute('data-side', at.side);
    t.removeAttribute('data-in');
    if (cold) {
      void t.offsetWidth;
      t.setAttribute('data-in', '');
    }
    current = { el, how };
    view.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // while it shows: the app changing its title (its value wins) or the element leaving the page hides it
    const Observer = (view as Window & { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof Observer === 'function') {
      watch = new Observer(() => {
        if (!current) return;
        if (!current.el.isConnected || current.el.hasAttribute('title')) hide(false);
      });
      watch.observe(el, { attributes: true, attributeFilter: ['title'] });
      watch.observe(doc.body, { childList: true, subtree: true });
    }
  };
  const soon = (el: HTMLElement, how: 'pointer' | 'focus') => {
    if (current || Date.now() < warmUntil) return show(el, how, false);
    cancel();
    timer = view.setTimeout(() => {
      timer = 0;
      show(el, how, true);
    }, TIP_DELAY);
  };

  const over = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return hide(false);
    const src = tipSource(element(e.target));
    if (suppressed && src?.el !== suppressed) suppressed = null;
    if (!src) {
      cancel();
      if (current?.how === 'pointer') hide(true);
      return;
    }
    if (src.el === suppressed || src.el === current?.el) return;
    soon(src.el as HTMLElement, 'pointer');
  };
  const out = (e: PointerEvent) => {
    // the pointer left the window
    if (!e.relatedTarget) {
      cancel();
      if (current?.how === 'pointer') hide(false);
    }
  };
  const press = (e: Event) => {
    suppressed = current?.el ?? tipSource(element(e.target))?.el ?? null;
    hide(false);
  };
  const focusIn = (e: FocusEvent) => {
    const el = element(e.target);
    if (!el) return;
    let visible = false;
    try {
      visible = el.matches(':focus-visible');
    } catch {
      visible = false;
    }
    if (!visible) return;
    const src = tipSource(el);
    // a field clicked into is focus-visible too: the press that focused it already said no tooltip for it
    if (src && src.el !== current?.el && src.el !== suppressed) soon(src.el, 'focus');
  };
  const focusOut = () => {
    if (current?.how === 'focus') hide(false);
    else if (!current) cancel();
  };
  const blur = () => hide(false);

  doc.addEventListener('pointerover', over, { capture: true, passive: true });
  doc.addEventListener('pointerout', out, { capture: true, passive: true });
  doc.addEventListener('pointerdown', press, { capture: true, passive: true });
  doc.addEventListener('keydown', press, { capture: true, passive: true });
  doc.addEventListener('focusin', focusIn, { capture: true });
  doc.addEventListener('focusout', focusOut, { capture: true });
  view.addEventListener('blur', blur);
  view.addEventListener('pagehide', blur);

  return () => {
    hide(false);
    doc.removeEventListener('pointerover', over, { capture: true });
    doc.removeEventListener('pointerout', out, { capture: true });
    doc.removeEventListener('pointerdown', press, { capture: true });
    doc.removeEventListener('keydown', press, { capture: true });
    doc.removeEventListener('focusin', focusIn, { capture: true });
    doc.removeEventListener('focusout', focusOut, { capture: true });
    view.removeEventListener('blur', blur);
    view.removeEventListener('pagehide', blur);
    tip?.remove();
    tip = null;
  };
}

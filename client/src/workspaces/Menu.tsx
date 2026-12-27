import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight } from 'lucide-react';
import { overlays } from './overlays';
import { useGlide } from '../ui/glide';

/**
 * One menu for the whole shell: panel menus, tab right-clicks, the library's "Open another", the workspace switcher.
 * Keyboard: arrows move, Enter or Space choose, Right opens a submenu, Left or Escape close. It renders into the
 * document of the window it was opened from, so it works the same in a native popout window.
 */
export interface MenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  title?: string;
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSelect?: () => void;
  items?: MenuEntry[];
}
export type MenuEntry = MenuItem | 'separator' | { heading: string };

export interface MenuState {
  x: number;
  y: number;
  entries: MenuEntry[];
  doc: Document;
  label?: string;
  returnFocusTo?: HTMLElement | null;
}

export type MenuCloseReason = 'escape' | 'select' | 'outside' | 'blur';

const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const openerParents = new WeakMap<MenuState, Element | null>();

/** Cross-document-safe check for a focusable element (never `instanceof HTMLElement` across popout windows). */
function isFocusableElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== 'object') return false;
  const el = value as { nodeType?: unknown; focus?: unknown; disabled?: unknown; getAttribute?: (k: string) => string | null };
  if (el.nodeType !== 1 || typeof el.focus !== 'function') return false;
  if (el.disabled === true) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return false;
  return true;
}

function isEligibleFallback(el: unknown, doc: Document): el is HTMLElement {
  if (!isFocusableElement(el) || !el.isConnected) return false;
  if (el === doc.body || el === doc.documentElement) return false;
  if (typeof el.closest === 'function' && el.closest('.sw-menus')) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('hidden') !== null) return false;
  const view = doc.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function findFallbackFocusable(doc: Document, startParent: Element | null | undefined): HTMLElement | null {
  let scope: Element | null | undefined = startParent;
  while (scope) {
    if (scope.isConnected && typeof scope.querySelectorAll === 'function') {
      for (const cand of scope.querySelectorAll(FOCUSABLE_SELECTOR)) {
        if (isEligibleFallback(cand, doc)) return cand;
      }
    }
    scope = scope.parentElement;
  }
  if (doc.body && typeof doc.body.querySelectorAll === 'function') {
    for (const cand of doc.body.querySelectorAll(FOCUSABLE_SELECTOR)) {
      if (isEligibleFallback(cand, doc)) return cand;
    }
  }
  return null;
}

function restoreMenuFocus(state: MenuState, fallbackParent?: Element | null): void {
  const target = state.returnFocusTo;
  if (isFocusableElement(target) && target.isConnected && target !== state.doc.body && target !== state.doc.documentElement) {
    target.focus();
    return;
  }
  findFallbackFocusable(state.doc, fallbackParent ?? null)?.focus();
}

export function dismissMenuFocus(state: MenuState, reason: MenuCloseReason): void {
  if (reason === 'escape') {
    restoreMenuFocus(state, openerParents.get(state));
  } else if (reason === 'select') {
    const target = state.returnFocusTo;
    if (isFocusableElement(target) && target.isConnected && target !== state.doc.body && target !== state.doc.documentElement) {
      target.focus();
    }
  }
}

export type MenuKeyAction =
  | { kind: 'move'; dir: 1 | -1 }
  | { kind: 'choose' }
  | { kind: 'open-sub' }
  | { kind: 'back' }
  | { kind: 'escape' }
  | { kind: 'swallow-tab' }
  | { kind: 'none' };

/** Pure keyboard transition for a menu level (shared with tests): ArrowLeft/Escape close submenus before root. */
export function menuKeyAction(key: string, ctx: { depth: number; hasSub: boolean; focusedItem?: MenuEntry }): MenuKeyAction {
  if (ctx.hasSub) return { kind: 'none' };
  if (key === 'ArrowDown') return { kind: 'move', dir: 1 };
  if (key === 'ArrowUp') return { kind: 'move', dir: -1 };
  if (key === 'Enter' || key === ' ') return { kind: 'choose' };
  if (key === 'ArrowRight') {
    return ctx.focusedItem && isItem(ctx.focusedItem) && ctx.focusedItem.items ? { kind: 'open-sub' } : { kind: 'none' };
  }
  if (key === 'Escape' || (key === 'ArrowLeft' && ctx.depth > 0)) {
    return ctx.depth > 0 ? { kind: 'back' } : { kind: 'escape' };
  }
  if (key === 'Tab') return { kind: 'swallow-tab' };
  return { kind: 'none' };
}

/** Captures the invoking control cross-document-safely when a menu opens. */
export function captureMenuFocusState(state: MenuState): MenuState {
  let returnFocusTo = state.returnFocusTo;
  if (returnFocusTo === undefined) {
    const active = state.doc?.activeElement;
    returnFocusTo = isFocusableElement(active) && active !== state.doc.body && active !== state.doc.documentElement
      ? active
      : null;
  }
  const next: MenuState = { ...state, returnFocusTo };
  openerParents.set(next, returnFocusTo && typeof returnFocusTo.parentElement !== 'undefined' ? returnFocusTo.parentElement : null);
  return next;
}

let openSetter: ((s: MenuState | null) => void) | undefined;

/** Opens a menu at a point (in the coordinates of `doc`'s window). */
export function openMenu(state: MenuState): void {
  openSetter?.(captureMenuFocusState(state));
}

export function openMenuAt(el: HTMLElement, entries: MenuEntry[], label?: string): void {
  const r = el.getBoundingClientRect();
  openMenu({ x: r.left, y: r.bottom + 4, entries, doc: el.ownerDocument, label, returnFocusTo: el });
}

export function MenuHost() {
  const [state, setState] = useState<MenuState | null>(null);
  const stateRef = useRef<MenuState | null>(null);
  stateRef.current = state;
  useEffect(() => {
    openSetter = setState;
    return () => {
      if (openSetter === setState) openSetter = undefined;
    };
  }, []);
  useEffect(() => {
    if (!state) return;
    return overlays.push('menu');
  }, [state]);
  if (!state) return null;
  const close = (reason: MenuCloseReason = 'escape') => {
    const current = stateRef.current;
    stateRef.current = null;
    setState(null);
    if (current) dismissMenuFocus(current, reason);
  };
  return createPortal(<MenuList state={state} depth={0} onClose={close} />, state.doc.body);
}

function isItem(e: MenuEntry): e is MenuItem {
  return typeof e === 'object' && 'id' in e;
}

/** The row of entry `i`: each item carries its own index in `entries`, which counts separators and headings too (2026-11-20:
 * the n-th row was taken for entry n, so a submenu after a separator opened beside a row further down). */
export function menuRow(root: ParentNode | null | undefined, i: number): HTMLElement | null {
  return root?.querySelector<HTMLElement>(`[data-mi="${i}"]`) ?? null;
}

/** Exported for its tests; the shell opens menus through openMenu. */
export function MenuList({ state, depth, onClose, onBack }: { state: MenuState; depth: number; onClose: (reason?: MenuCloseReason) => void; onBack?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: state.x, y: state.y });
  const [focus, setFocus] = useState(() => state.entries.findIndex((e) => isItem(e) && !e.disabled));
  const [sub, setSub] = useState<{ index: number; state: MenuState } | null>(null);
  const items = state.entries;
  // one highlight glides to the focused row (the pointer focuses the row it is over), UI package 2 (ui/glide.ts)
  useGlide(ref, { rows: '.sw-menu-item', active: '.focus', className: 'g-menu' });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const win = state.doc.defaultView ?? window;
    const r = el.getBoundingClientRect();
    const x = Math.max(6, Math.min(state.x, win.innerWidth - r.width - 6));
    const y = state.y + r.height > win.innerHeight - 6 ? Math.max(6, win.innerHeight - r.height - 6) : state.y;
    setPos({ x, y });
    el.focus();
  }, [state]);

  useEffect(() => {
    if (depth > 0) return;
    const doc = state.doc;
    // a menu in another window (a panel or workspace window) gets that window's nodes, which are not instances of this
    // page's Node, so the target is checked by what it has, not by instanceof (2026-11-03)
    const down = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!t || typeof t.nodeType !== 'number' || !doc.querySelector('.sw-menus')?.contains(t)) onClose('outside');
    };
    const blur = () => onClose('blur');
    doc.addEventListener('mousedown', down, true);
    doc.defaultView?.addEventListener('blur', blur);
    return () => {
      doc.removeEventListener('mousedown', down, true);
      doc.defaultView?.removeEventListener('blur', blur);
    };
  }, [state.doc, depth, onClose]);

  const choose = (i: number) => {
    const e = items[i];
    if (!e || !isItem(e) || e.disabled) return;
    if (e.items?.length) {
      const el = menuRow(ref.current, i);
      const r = el?.getBoundingClientRect();
      setSub({ index: i, state: { x: (r?.right ?? pos.x) + 2, y: (r?.top ?? pos.y) - 4, entries: e.items, doc: state.doc } });
      return;
    }
    onClose('select');
    e.onSelect?.();
  };

  const move = (dir: 1 | -1) => {
    if (!items.length) return;
    let i = focus;
    for (let n = 0; n < items.length; n++) {
      i = (i + dir + items.length) % items.length;
      const e = items[i];
      if (e && isItem(e) && !e.disabled) break;
    }
    setFocus(i);
  };

  return (
    <div className={depth === 0 ? 'sw-menus' : undefined}>
      <div
        ref={ref}
        className="sw-menu"
        role="menu"
        aria-label={state.label ?? 'Menu'}
        tabIndex={-1}
        style={{ left: pos.x, top: pos.y }}
        onKeyDown={(e) => {
          const action = menuKeyAction(e.key, { depth, hasSub: !!sub, focusedItem: items[focus] });
          if (action.kind === 'none') return;
          e.preventDefault();
          if (action.kind === 'move') move(action.dir);
          else if (action.kind === 'choose' || action.kind === 'open-sub') choose(focus);
          else if (action.kind === 'back') {
            e.stopPropagation();
            if (onBack) onBack();
            else onClose('escape');
          } else if (action.kind === 'escape') {
            e.stopPropagation();
            onClose('escape');
          }
        }}
      >
        {items.map((e, i) => {
          if (e === 'separator') return <div key={`s${i}`} className="sw-menu-sep" role="separator" />;
          if (!isItem(e)) return <div key={`h${i}`} className="sw-menu-head">{e.heading}</div>;
          return (
            <button
              key={e.id}
              data-mi={i}
              type="button"
              role={e.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
              aria-checked={e.checked}
              aria-disabled={e.disabled || undefined}
              className={`sw-menu-item${i === focus ? ' focus' : ''}${e.danger ? ' danger' : ''}`}
              disabled={e.disabled}
              title={e.title}
              onMouseEnter={() => setFocus(i)}
              onClick={() => choose(i)}
            >
              <span className="mi-icon">{e.checked ? <Check size={13} /> : e.icon}</span>
              <span className="mi-label">{e.label}</span>
              {e.hint ? <kbd className="mi-hint">{e.hint}</kbd> : null}
              {e.items ? <ChevronRight size={13} className="mi-sub" /> : null}
            </button>
          );
        })}
      </div>
      {sub ? <MenuList state={sub.state} depth={depth + 1} onClose={onClose} onBack={() => (setSub(null), ref.current?.focus())} /> : null}
    </div>
  );
}

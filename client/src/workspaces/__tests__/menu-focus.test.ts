import { describe, expect, it } from 'vitest';
import {
  captureMenuFocusState,
  dismissMenuFocus,
  menuKeyAction,
  type MenuEntry,
  type MenuState,
} from '../Menu';

/** Minimal cross-realm DOM node harness (no jsdom in repo): supports multiple independent documents. */
interface FakeEl {
  readonly nodeType: number;
  readonly tagName: string;
  readonly id: string;
  readonly ownerDocument: FakeDoc;
  parentElement: FakeEl | null;
  isConnected: boolean;
  disabled: boolean;
  hidden: boolean;
  display: string;
  inMenu: boolean;
  tabIndex: number;
  children: FakeEl[];
  focusCount: number;
  focus(): void;
  remove(): void;
  append(...kids: FakeEl[]): void;
  getAttribute(name: string): string | null;
  closest(sel: string): FakeEl | null;
  querySelectorAll(sel: string): FakeEl[];
  getBoundingClientRect(): { left: number; bottom: number; right: number; top: number };
}

interface FakeDoc {
  readonly realm: string;
  readonly body: FakeEl;
  readonly documentElement: FakeEl;
  activeElement: FakeEl | null;
  defaultView: {
    getComputedStyle(el: FakeEl): { display: string; visibility: string };
  };
  createEl(tag: string, id: string, opts?: Partial<{ disabled: boolean; hidden: boolean; display: string; inMenu: boolean; tabIndex: number }>): FakeEl;
  tabOrder(): FakeEl[];
  pressTab(): FakeEl | null;
}

function createFakeDoc(realm: string): FakeDoc {
  const doc: FakeDoc = {
    realm,
    body: null as unknown as FakeEl,
    documentElement: null as unknown as FakeEl,
    activeElement: null,
    defaultView: {
      getComputedStyle: (el: FakeEl) => ({ display: el.display, visibility: 'visible' }),
    },
    createEl(tag, id, opts = {}) {
      const el: FakeEl = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id,
        ownerDocument: doc,
        parentElement: null,
        isConnected: false,
        disabled: opts.disabled ?? false,
        hidden: opts.hidden ?? false,
        display: opts.display ?? 'block',
        inMenu: opts.inMenu ?? false,
        tabIndex: opts.tabIndex ?? (tag === 'button' || tag === 'input' ? 0 : -1),
        children: [],
        focusCount: 0,
        focus() {
          if (!el.isConnected || el.disabled) return;
          el.focusCount += 1;
          doc.activeElement = el;
        },
        remove() {
          if (el.parentElement) {
            el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
            el.parentElement = null;
          }
          const disconnect = (node: FakeEl) => {
            node.isConnected = false;
            if (doc.activeElement === node) doc.activeElement = doc.body;
            for (const c of node.children) disconnect(c);
          };
          disconnect(el);
        },
        append(...kids: FakeEl[]) {
          const connect = (node: FakeEl, connected: boolean) => {
            node.isConnected = connected;
            for (const c of node.children) connect(c, connected);
          };
          for (const k of kids) {
            k.parentElement = el;
            el.children.push(k);
            connect(k, el.isConnected);
          }
        },
        getAttribute(name: string) {
          if (name === 'hidden') return el.hidden ? '' : null;
          if (name === 'aria-disabled') return el.disabled ? 'true' : null;
          return null;
        },
        closest(sel: string) {
          if (sel !== '.sw-menus') return null;
          let cur: FakeEl | null = el;
          while (cur) {
            if (cur.inMenu) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelectorAll() {
          const out: FakeEl[] = [];
          const walk = (node: FakeEl) => {
            for (const c of node.children) {
              if ((c.tagName === 'BUTTON' || c.tagName === 'INPUT' || c.tabIndex >= 0) && !c.disabled) {
                out.push(c);
              }
              walk(c);
            }
          };
          walk(el);
          return out;
        },
        getBoundingClientRect: () => ({ left: 10, bottom: 30, right: 90, top: 10 }),
      };
      return el;
    },
    tabOrder() {
      return doc.body.querySelectorAll('*').filter((el) => el.isConnected && !el.disabled && !el.hidden && el.display !== 'none' && !el.inMenu && el.tabIndex >= 0);
    },
    pressTab() {
      const order = doc.tabOrder();
      if (!order.length) return null;
      const idx = doc.activeElement ? order.indexOf(doc.activeElement) : -1;
      const next = order[(idx + 1) % order.length]!;
      next.focus();
      return next;
    },
  };
  const html = doc.createEl('html', 'html');
  html.isConnected = true;
  const body = doc.createEl('body', 'body');
  html.append(body);
  (doc as { documentElement: FakeEl }).documentElement = html;
  (doc as { body: FakeEl }).body = body;
  doc.activeElement = body;
  return doc;
}

const sampleEntries: MenuEntry[] = [
  { id: 'rename', label: 'Rename' },
  { id: 'move', label: 'Move to workspace', items: [{ id: 'w1', label: 'Build' }] },
  { id: 'close', label: 'Close' },
];

describe('LA-12 — Menu keyboard focus restoration', () => {
  it('restores focus to opener on Escape and preserves subsequent Tab order', () => {
    const doc = createFakeDoc('main');
    const toolbar = doc.createEl('div', 'toolbar');
    const firstBtn = doc.createEl('button', 'focus-panel');
    const openerBtn = doc.createEl('button', 'panel-actions');
    const nextBtn = doc.createEl('button', 'next-control');
    toolbar.append(firstBtn, openerBtn, nextBtn);
    doc.body.append(toolbar);

    openerBtn.focus();
    const menuEl = doc.createEl('div', 'sw-menu', { inMenu: true, tabIndex: -1 });
    doc.body.append(menuEl);

    const state = captureMenuFocusState({
      x: 10,
      y: 34,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      label: 'Panel actions',
      returnFocusTo: openerBtn as unknown as HTMLElement,
    });
    menuEl.focus();
    expect(doc.activeElement).toBe(menuEl);

    // Escape at depth 0 closes root menu and restores focus to openerBtn before unmount.
    expect(menuKeyAction('Escape', { depth: 0, hasSub: false, focusedItem: sampleEntries[0] })).toEqual({ kind: 'escape' });
    dismissMenuFocus(state, 'escape');
    menuEl.remove();

    expect(doc.activeElement).toBe(openerBtn);
    // Subsequent Tab continues from openerBtn to nextBtn (not reset to document start).
    expect(doc.pressTab()).toBe(nextBtn);
    expect(doc.activeElement).toBe(nextBtn);
  });

  it('handles submenu ArrowRight -> ArrowLeft -> Escape without losing parent or opener focus', () => {
    const doc = createFakeDoc('main');
    const opener = doc.createEl('button', 'opener');
    doc.body.append(opener);
    opener.focus();

    const state = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener as unknown as HTMLElement,
    });
    const rootMenu = doc.createEl('div', 'root-menu', { inMenu: true, tabIndex: -1 });
    const subMenu = doc.createEl('div', 'sub-menu', { inMenu: true, tabIndex: -1 });
    doc.body.append(rootMenu, subMenu);
    rootMenu.focus();

    // ArrowRight on entry 1 (submenu item) opens submenu.
    expect(menuKeyAction('ArrowRight', { depth: 0, hasSub: false, focusedItem: sampleEntries[1] })).toEqual({ kind: 'open-sub' });
    subMenu.focus();
    // While submenu is open, parent ignores keyboard events.
    expect(menuKeyAction('Escape', { depth: 0, hasSub: true, focusedItem: sampleEntries[1] })).toEqual({ kind: 'none' });
    // ArrowLeft inside submenu closes only submenu (back to parent menu, not opener).
    expect(menuKeyAction('ArrowLeft', { depth: 1, hasSub: false, focusedItem: { id: 'w1', label: 'Build' } })).toEqual({ kind: 'back' });
    subMenu.remove();
    rootMenu.focus();
    expect(doc.activeElement).toBe(rootMenu);

    // Escape at depth 0 now closes root menu and restores focus to opener.
    expect(menuKeyAction('Escape', { depth: 0, hasSub: false, focusedItem: sampleEntries[1] })).toEqual({ kind: 'escape' });
    dismissMenuFocus(state, 'escape');
    rootMenu.remove();
    expect(doc.activeElement).toBe(opener);
  });

  it('captures activeElement for context menus (openMenu without explicit returnFocusTo)', () => {
    const doc = createFakeDoc('main');
    const tabBtn = doc.createEl('button', 'tab-agents');
    doc.body.append(tabBtn);
    tabBtn.focus();

    const state = captureMenuFocusState({
      x: 120,
      y: 44,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      label: 'Agents tab',
    });
    expect(state.returnFocusTo).toBe(tabBtn);

    const menuEl = doc.createEl('div', 'ctx-menu', { inMenu: true, tabIndex: -1 });
    doc.body.append(menuEl);
    menuEl.focus();

    dismissMenuFocus(state, 'escape');
    menuEl.remove();
    expect(doc.activeElement).toBe(tabBtn);
  });

  it('restores focus cross-document safely in a popout window without touching main document', () => {
    const mainDoc = createFakeDoc('main');
    const popoutDoc = createFakeDoc('popout');
    const mainBtn = mainDoc.createEl('button', 'main-btn');
    const popoutBtn = popoutDoc.createEl('button', 'popout-panel-actions');
    mainDoc.body.append(mainBtn);
    popoutDoc.body.append(popoutBtn);
    mainBtn.focus();
    popoutBtn.focus();

    // Cross-document element has nodeType === 1 and focus(), NOT instanceof main HTMLElement.
    const state = captureMenuFocusState({
      x: 10,
      y: 20,
      entries: sampleEntries,
      doc: popoutDoc as unknown as Document,
      label: 'Popout actions',
    });
    expect(state.returnFocusTo).toBe(popoutBtn);

    const popoutMenu = popoutDoc.createEl('div', 'popout-menu', { inMenu: true, tabIndex: -1 });
    popoutDoc.body.append(popoutMenu);
    popoutMenu.focus();
    expect(popoutDoc.activeElement).toBe(popoutMenu);

    dismissMenuFocus(state, 'escape');
    popoutMenu.remove();

    expect(popoutDoc.activeElement).toBe(popoutBtn);
    expect(mainDoc.activeElement).toBe(mainBtn);
  });

  it('falls back to nearest surviving focusable control when opener unmounts before Escape', () => {
    const doc = createFakeDoc('main');
    const group = doc.createEl('div', 'panel-header');
    const disabledSibling = doc.createEl('button', 'disabled-sibling', { disabled: true });
    const hiddenSibling = doc.createEl('button', 'hidden-sibling', { hidden: true });
    const opener = doc.createEl('button', 'unmounting-opener');
    const survivingSibling = doc.createEl('button', 'surviving-sibling');
    const fallbackBodyBtn = doc.createEl('button', 'body-fallback');
    group.append(disabledSibling, hiddenSibling, opener, survivingSibling);
    doc.body.append(group, fallbackBodyBtn);

    opener.focus();
    const state = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener as unknown as HTMLElement,
    });
    const menuEl = doc.createEl('div', 'menu', { inMenu: true, tabIndex: -1 });
    const menuItemBtn = doc.createEl('button', 'menu-item', { inMenu: true });
    menuEl.append(menuItemBtn);
    doc.body.append(menuEl);
    menuEl.focus();

    // Opener unmounts while menu is open.
    opener.remove();
    expect(opener.isConnected).toBe(false);

    dismissMenuFocus(state, 'escape');
    menuEl.remove();
    expect(doc.activeElement).toBe(survivingSibling);

    // If the entire opener container also unmounts, fall back to a surviving control in doc.body.
    const opener2 = doc.createEl('button', 'opener-2');
    const tempGroup = doc.createEl('div', 'temp-group');
    tempGroup.append(opener2);
    doc.body.append(tempGroup);
    opener2.focus();
    const state2 = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener2 as unknown as HTMLElement,
    });
    tempGroup.remove();
    dismissMenuFocus(state2, 'escape');
    expect(doc.activeElement).toBe(survivingSibling);
  });

  it('preserves intentional focus moves on action selection, outside click, and window blur while keeping focus when action does not move it', () => {
    const doc = createFakeDoc('main');
    const opener = doc.createEl('button', 'opener');
    const dialogInput = doc.createEl('input', 'dialog-input');
    const outsideBtn = doc.createEl('button', 'outside-btn');
    doc.body.append(opener, dialogInput, outsideBtn);

    // 1. Action moving focus: onSelect focuses dialogInput -> NOT overridden.
    opener.focus();
    const s1 = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener as unknown as HTMLElement,
    });
    dismissMenuFocus(s1, 'select');
    dialogInput.focus(); // e.onSelect?.() runs right after onClose('select')
    expect(doc.activeElement).toBe(dialogInput);

    // 2. Action keeping focus (e.g. toggling a flag without moving focus): opener keeps focus instead of dropping to body.
    const menuEl = doc.createEl('div', 'menu', { inMenu: true, tabIndex: -1 });
    doc.body.append(menuEl);
    opener.focus();
    const s2 = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener as unknown as HTMLElement,
    });
    menuEl.focus();
    dismissMenuFocus(s2, 'select');
    menuEl.remove();
    expect(doc.activeElement).toBe(opener);

    // 3. Outside pointer click: clicked outsideBtn keeps focus, never pulled back to opener.
    opener.focus();
    const s3: MenuState = captureMenuFocusState({
      x: 0,
      y: 0,
      entries: sampleEntries,
      doc: doc as unknown as Document,
      returnFocusTo: opener as unknown as HTMLElement,
    });
    outsideBtn.focus();
    dismissMenuFocus(s3, 'outside');
    expect(doc.activeElement).toBe(outsideBtn);

    // 4. Window blur: does not yank focus back to opener.
    outsideBtn.focus();
    dismissMenuFocus(s3, 'blur');
    expect(doc.activeElement).toBe(outsideBtn);
  });
});

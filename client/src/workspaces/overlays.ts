import { useSyncExternalStore } from 'react';

/**
 * What is drawn over the panels right now: menus, the command palette, dialogs, a drag in progress. A Browser panel's
 * page is a native view the operating system draws above the app's own content, so while anything here is open it
 * shows a still picture of the page instead, and the overlay stays usable. Explicit pushes cover the shell's own
 * overlays; a watch over the document covers the existing dialogs without changing them.
 */
type Listener = () => void;

const DOM_OVERLAYS = '.modal-backdrop, .modal, [role="dialog"], [role="alertdialog"], .sw-menu, .sw-palette, .dv-tabs-overflow-dropdown-root, .dv-context-menu';

class Overlays {
  private tokens = new Set<string>();
  /** Dialogs and menus found in each watched window's document. */
  private domCounts = new Map<Document, number>();
  private listeners = new Set<Listener>();
  private seq = 0;
  private watching = new WeakSet<Document>();

  push(kind: string): () => void {
    const token = `${kind}:${++this.seq}`;
    this.tokens.add(token);
    this.emit();
    return () => {
      if (this.tokens.delete(token)) this.emit();
    };
  }

  /** A drag in progress (a tab, a library tool): native views step aside so drop targets show everywhere. */
  get dragging(): boolean {
    for (const t of this.tokens) if (t.startsWith('drag:')) return true;
    return false;
  }

  get open(): boolean {
    if (this.tokens.size) return true;
    for (const n of this.domCounts.values()) if (n > 0) return true;
    return false;
  }

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private emit(): void {
    for (const l of this.listeners) l();
  }

  /** Watches a window's document (the main window, and each popout window) for dialogs and drags. */
  watch(doc: Document): void {
    if (this.watching.has(doc)) return;
    this.watching.add(doc);
    let timer = 0;
    const recount = () => {
      timer = 0;
      const before = this.open;
      this.domCounts.set(doc, doc.querySelectorAll(DOM_OVERLAYS).length);
      if (before !== this.open) this.emit();
    };
    const mo = new MutationObserver(() => {
      if (!timer) timer = (doc.defaultView ?? window).setTimeout(recount, 30);
    });
    mo.observe(doc.body, { childList: true, subtree: true });
    // a popout window that closes stops counting
    doc.defaultView?.addEventListener('pagehide', () => {
      const before = this.open;
      this.domCounts.delete(doc);
      mo.disconnect();
      if (before !== this.open) this.emit();
    });
    let dragRelease: (() => void) | undefined;
    doc.addEventListener('dragstart', () => {
      dragRelease?.();
      dragRelease = this.push('drag');
    }, true);
    const endDrag = () => {
      dragRelease?.();
      dragRelease = undefined;
    };
    doc.addEventListener('dragend', endDrag, true);
    doc.addEventListener('drop', endDrag, true);
    recount();
  }
}

export const overlays = new Overlays();

/** True while a tab or a library tool is being dragged. */
export function useDragging(): boolean {
  return useSyncExternalStore(overlays.subscribe, () => overlays.dragging);
}

/** True while anything is drawn over the panels. */
export function useOverlayOpen(): boolean {
  return useSyncExternalStore(overlays.subscribe, () => overlays.open);
}

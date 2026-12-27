import { docks, type DockController } from './dock';
import { useApp } from '../store';
import { bindingFor, invoke } from './commands';

/**
 * The shell's keyboard shortcuts, attached to the main window and every panel and workspace window. Each key is a binding
 * in the command registry (commands.ts KEY_BINDINGS, which also generates the cheat sheet) and runs its command through
 * `invoke`, on the window it was pressed in. They never take a key from a terminal (only Ctrl+Shift+P reaches the palette
 * there) and leave ordinary text editing alone: Ctrl+Z is the field's own undo, never layout undo. The ones with Ctrl+Alt
 * and a letter (layout undo and redo) never fire while typing or with AltGr held, which is how many keyboard layouts type
 * characters.
 */
export { focusComposer, OPEN_SHORTCUTS, openPalette, openShortcuts, setPaletteOpener, setShortcutsOpener, SHORTCUTS, type Shortcut } from './commands';

/** An element of any app window: one in a panel or workspace window is not an instance of this page's Element. */
function element(t: EventTarget | null): HTMLElement | undefined {
  const el = t as HTMLElement | null;
  return el && typeof el.closest === 'function' && typeof el.tagName === 'string' ? el : undefined;
}
function inTerminal(t: EventTarget | null): boolean {
  return !!element(t)?.closest('.xterm, .sw-terminal');
}
function typing(t: EventTarget | null): boolean {
  const el = element(t);
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable || !!el.closest('.cm-editor');
}
/** The dock of the window a key was pressed in: the main window's, a workspace window's, or (a panel window) the one it belongs to. */
function dockOf(win: Window): DockController {
  return docks.all().find((c) => c.win === win) ?? docks.current();
}

function modalOpen(doc: Document): boolean {
  // Theme Studio's preview draws a sample palette and dialog inside its .th-scope stage: those are pictures, not open overlays
  return !!useApp.getState().askState || !!useApp.getState().modal || !!doc.querySelector('.sw-palette:not(.th-scope *), .modal-backdrop:not(.th-scope *)');
}

export function attachWindowKeys(win: Window): () => void {
  const onKey = (e: KeyboardEvent) => {
    const hit = bindingFor(e);
    if (!hit) return;
    const { binding, args } = hit;
    const t = e.target;
    if (!binding.inTerminal && inTerminal(t)) return;
    if (!binding.withModal && modalOpen(win.document)) return;
    if (!binding.whileTyping && typing(t)) return;
    const r = invoke(binding.cmd, args, { target: dockOf(win), win });
    if (r.ok && r.handled) e.preventDefault();
  };
  win.addEventListener('keydown', onKey);
  return () => win.removeEventListener('keydown', onKey);
}

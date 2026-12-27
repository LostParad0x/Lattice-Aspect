import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { restoreOnClose, trapTarget } from '../focus-trap';

/**
 * Focus in the dialogs and the palette (2026-11-20 cross-check, F9): Tab stays inside, wrapping at either end, focus goes
 * back to the opener on close unless a choice moved it on purpose, and the dialogs say what labels them. There is no DOM
 * here, so the rules are checked as functions and the wiring by the source; the keyboard itself is checked in the app.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');

describe('Tab inside a dialog', () => {
  const [a, b, c] = ['first', 'middle', 'last'];
  const items = [a, b, c];

  it('wraps from the last control to the first, and back from the first to the last', () => {
    expect(trapTarget(items, c, false)).toBe(a);
    expect(trapTarget(items, a, true)).toBe(c);
  });

  it('leaves a move between two controls inside to the browser', () => {
    expect(trapTarget(items, a, false)).toBeUndefined();
    expect(trapTarget(items, b, true)).toBeUndefined();
  });

  it('brings focus that is on the dialog itself, or outside it, into the dialog; with nothing to focus, nothing moves', () => {
    expect(trapTarget(items, 'the dialog', false)).toBe(a);
    expect(trapTarget(items, null, true)).toBe(c);
    expect(trapTarget([], a, false)).toBeUndefined();
  });
});

describe('focus on close', () => {
  const root = { contains: (n: unknown) => n === 'inside' };
  it('goes back to the opener when focus was still in the dialog or lost with it', () => {
    expect(restoreOnClose(root, 'inside' as unknown as Element, 'body' as unknown as Element)).toBe(true);
    expect(restoreOnClose(root, 'body' as unknown as Element, 'body' as unknown as Element)).toBe(true);
    expect(restoreOnClose(root, null, 'body' as unknown as Element)).toBe(true);
  });
  it('stays where a choice put it (a palette command focusing the panel it opened)', () => {
    expect(restoreOnClose(root, 'the new panel' as unknown as Element, 'body' as unknown as Element)).toBe(false);
  });
});

describe('the wiring', () => {
  it('ModalBody traps focus and is labelled by its heading', () => {
    const ui = source('components/ui.tsx');
    expect(ui).toContain('useFocusTrap(ref);');
    expect(ui).toContain('role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>');
    expect(ui).toContain('<h2 id={titleId}>{title}</h2>');
    // the trap is set up before the effect that focuses the first control, so the opener is what it remembers
    expect(ui.indexOf('useFocusTrap(ref);')).toBeLessThan(ui.indexOf("root?.querySelector<HTMLElement>('[data-autofocus]')"));
  });

  it('the palette is a modal dialog whose input is a combobox over its listbox, trapping focus while open', () => {
    const p = source('workspaces/Palette.tsx');
    expect(p).toContain('useFocusTrap(boxRef, open);');
    expect(p).toContain('role="dialog" aria-modal="true" aria-label="Command palette" ref={boxRef}>');
    expect(p).toMatch(/role="combobox"\s+aria-expanded="true"\s+aria-controls=\{listId\}\s+aria-autocomplete="list"\s+aria-activedescendant=\{shown\[sel\] \? `\$\{listId\}-\$\{sel\}` : undefined\}/);
    expect(p).toContain('role="listbox" aria-label="Results" id={listId}>');
    expect(p).toContain('id={`${listId}-${i}`} role="option"');
  });
});

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AppBoundary } from '../AppBoundary';

/**
 * A render error outside any panel (2026-11-20 cross-check, F10) shows one plain screen in the app's look instead of a
 * blank window: what happened, the message and a way back. The server renderer runs no error boundaries, so the boundary
 * is driven as React drives it after a child throws: getDerivedStateFromError, then render.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', rel), 'utf8');

function afterThrow(props: { name: string; redraw?: boolean }, error: Error) {
  const b = new AppBoundary({ ...props, children: createElement('i', null, 'content') });
  b.state = AppBoundary.getDerivedStateFromError(error);
  return { b, html: renderToStaticMarkup(b.render() as ReactElement) };
}

describe('the top-level error boundary', () => {
  it('renders its children while nothing has thrown', () => {
    const b = new AppBoundary({ name: 'Lattice Aspect', children: createElement('i', null, 'content') });
    expect(renderToStaticMarkup(b.render() as ReactElement)).toBe('<i>content</i>');
  });

  it('shows the fallback when a child throws: the sentence, Reload and the message under Details, and logs it as the panels do', () => {
    const { b, html } = afterThrow({ name: 'Lattice Aspect' }, new Error('menu.items is undefined'));
    expect(html).toContain('<div class="sw-fatal" role="alert">');
    expect(html).toContain('<p>Lattice Aspect stopped working. Reload to carry on.</p>');
    expect(html).toContain('<summary>Details</summary><code>menu.items is undefined</code>');
    expect(html).toMatch(/<button class="btn">.*Reload<\/button>/);
    expect(html).not.toContain('content');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    b.componentDidCatch(new Error('menu.items is undefined'), { componentStack: '\n    at Menu' });
    expect(log).toHaveBeenCalledWith('[app]', 'Lattice Aspect', expect.any(Error), '\n    at Menu');
    log.mockRestore();
  });

  it('in a workspace window, the way back draws that window again instead of reloading the page', () => {
    const { b, html } = afterThrow({ name: 'This workspace window', redraw: true }, new Error('boom'));
    expect(html).toContain('<p>This workspace window stopped working. Draw it again to carry on.</p>');
    expect(html).toContain('<summary>Details</summary><code>boom</code>');
    expect(html).toContain('Draw this window again');
    const set = vi.spyOn(b, 'setState').mockImplementation(() => undefined);
    const button = (b.render() as ReactElement<{ children: ReactElement<{ onClick: () => void }>[] }>).props.children[1]!;
    button.props.onClick();
    expect(set).toHaveBeenCalledWith({ error: undefined });
  });

  it('wraps the shell in main.tsx and each workspace window\'s portal', () => {
    expect(source('../main.tsx')).toMatch(/<AppBoundary name="Lattice Aspect">\s*<Shell \/>\s*<\/AppBoundary>/);
    expect(source('WorkspaceWindows.tsx')).toContain('createPortal(<AppBoundary name="This workspace window" redraw><WorkspaceWindow entry={w} /></AppBoundary>, w.root, w.name)');
  });
});

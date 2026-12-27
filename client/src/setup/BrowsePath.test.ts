import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pickerNameProblem } from '@shared/setup-picker';
import { BrowsePath } from './BrowsePath';

describe('BrowsePath folder browser trigger and validation', () => {
  it('renders a modal-dialog trigger and optional New folder here trigger for proposal cards', () => {
    const basic = renderToStaticMarkup(createElement(BrowsePath, { onPick: () => undefined, initialPath: 'C:\\Dev' }));
    expect(basic).toContain('aria-haspopup="dialog"');
    expect(basic).toContain('Browse');
    expect(basic).toContain('<dialog class="fb-dialog"');
    expect(basic).not.toContain('role="dialog"');
    expect(basic).not.toContain('aria-modal');

    const proposal = renderToStaticMarkup(createElement(BrowsePath, {
      onPick: () => undefined,
      onNewFolder: async () => undefined,
    }));
    expect(proposal).toContain('New folder here');
  });

  it('rejects unsafe folder names and accepts ordinary names', () => {
    for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', '.hidden', 'CON', 'NUL.txt', 'CONOUT$', ' leading', 'trailing ', 'end.']) {
      expect(pickerNameProblem(bad), bad).toBeTruthy();
    }
    for (const ok of ['my-project', 'Notes 2026', 'Lattice_Aspect']) {
      expect(pickerNameProblem(ok), ok).toBeUndefined();
    }
  });
});

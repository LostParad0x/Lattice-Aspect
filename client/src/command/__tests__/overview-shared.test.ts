import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

/**
 * One overview poll (2026-11-20 cross-check, F6a): the Projects panel reads the shared overview (useOverview.ts), which
 * skips hidden windows, instead of polling its own copy beside it; each ask starts git for every project on the service.
 * A change made on a project page reads it again at once, and a reload asked while a read is out gets one after it.
 */

const asks = vi.hoisted(() => ({ n: 0, answer: [] as Array<(o: unknown) => void> }));
vi.mock('../../api', () => ({
  api: {
    overview: vi.fn(() => {
      asks.n++;
      return new Promise((r) => asks.answer.push(r));
    }),
  },
}));

import { reloadOverview } from '../useOverview';

const here = path.dirname(fileURLToPath(import.meta.url));
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('the shared overview', () => {
  it('a reload reads at once; a reload while a read is out gets exactly one more after it', async () => {
    reloadOverview();
    expect(asks.n).toBe(1);
    // a change made while the first read is out: that read may predate it
    reloadOverview();
    reloadOverview();
    expect(asks.n).toBe(1);
    asks.answer.shift()!({ projects: [] });
    await flush();
    expect(asks.n).toBe(2);
    asks.answer.shift()!({ projects: [] });
    await flush();
    expect(asks.n).toBe(2);
  });

  it('the Projects view polls no overview of its own: it reads the shared one and reloads through it', () => {
    const src = readFileSync(path.join(here, '..', '..', 'projects', 'ProjectsView.tsx'), 'utf8');
    expect(src).not.toContain('api.overview(');
    expect(src).toContain("import { reloadOverview, useOverview as useSharedOverview } from '../command/useOverview';");
    expect(src).toContain('return { overview: useSharedOverview(), reload: reloadOverview };');
    // the shared poll skips a hidden window
    expect(readFileSync(path.join(here, '..', 'useOverview.ts'), 'utf8')).toMatch(/if \(!document\.hidden\) read\(\);\s+\}, 20000\);/);
  });
});

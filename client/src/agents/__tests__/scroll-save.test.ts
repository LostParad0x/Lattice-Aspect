import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCROLL_SAVE_DELAY, scrollSaver } from '../scroll-save';

/**
 * A managed conversation's scroll place (2026-11-20 cross-check, C3): written to its panel once the scrolling stops,
 * instead of a workspace store update on every scroll event, and at once when the panel is hidden or goes.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the scroll place', () => {
  it('many scroll events make one write, with the last place, after the scrolling stops', () => {
    const save = vi.fn();
    const s = scrollSaver(save);
    for (let i = 1; i <= 40; i++) {
      s.note({ scrollTop: i * 10, followTail: false });
      vi.advanceTimersByTime(16);
    }
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SCROLL_SAVE_DELAY);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ scrollTop: 400, followTail: false });
    vi.advanceTimersByTime(5000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('hiding (or unmounting) writes a waiting place at once, and only once; with nothing waiting it writes nothing', () => {
    const save = vi.fn();
    const s = scrollSaver(save);
    s.flush();
    expect(save).not.toHaveBeenCalled();
    s.note({ scrollTop: 120, followTail: false });
    s.note({ scrollTop: 900, followTail: true });
    s.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ scrollTop: 900, followTail: true });
    vi.advanceTimersByTime(SCROLL_SAVE_DELAY * 2);
    s.flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('ManagedConversation notes each scroll and flushes when hidden and on unmount; the restore on show is as it was', () => {
    const src = readFileSync(path.join(here, '..', 'ManagedConversation.tsx'), 'utf8');
    expect(src).toContain('scrollSave.note({ scrollTop: el.scrollTop, followTail: nearBottom.current })');
    expect(src).not.toMatch(/saveScroll\?\.\(\{ scrollTop/);
    expect(src).toContain('useEffect(() => { if (!visible) scrollSave.flush(); }, [visible, scrollSave]);');
    expect(src).toContain('useEffect(() => () => scrollSave.flush(), [scrollSave]);');
    expect(src).toContain('if (!restored.current) { el.scrollTop = initialScroll.current; restored.current = true; }');
    expect(src).toContain('if (nearBottom.current) el.scrollTop = el.scrollHeight;');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApp } from '../../store';
import { wsApi } from '../api';
import { draftWrite, onQuitSave, saveBeforeQuit } from '../save-on-quit';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('what the page waits for before acknowledging desktop Quit', () => {
  it('immediately saves the newest unsent text without waiting for the composer timer or sending a message', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, sessionStorage: { setItem: vi.fn() } });
    const put = vi.spyOn(wsApi, 'putDraft').mockResolvedValue({} as never);
    const set = useApp.getState().setDraft;
    set('pending', 'first');
    set('pending', 'last keystroke');
    set('cleared', 'discarded');
    set('cleared', '');
    expect(put).not.toHaveBeenCalled();
    await saveBeforeQuit();
    expect(put.mock.calls).toEqual([['conversation:pending', 'conversation', 'last keystroke'], ['conversation:cleared', 'conversation', '']]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('waits for the earlier write before the final one and lets independent saves run even if one panel fails', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const order: string[] = [];
    void draftWrite('editing', async () => { await gate; order.push('first'); });
    const off = onQuitSave(() => draftWrite('editing', async () => { order.push('last'); }));
    const removed = onQuitSave(() => { order.push('unmounted'); });
    removed();
    const settled = saveBeforeQuit(() => { throw Error('one layout failed'); }, () => { order.push('another layout'); })
      .then(() => order.push('ready'));
    try {
      await Promise.resolve();
      expect(order).toEqual(['another layout']);
      finish();
      await settled;
      expect(order).toEqual(['another layout', 'first', 'last', 'ready']);
    } finally { off(); }
  });

  it('does not acknowledge a timer that has already fired while its write is still pending', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    void draftWrite('in-flight', () => gate);
    let ready = false;
    const done = saveBeforeQuit().then(() => { ready = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(ready).toBe(false);
    finish();
    await done;
    expect(ready).toBe(true);
  });
});

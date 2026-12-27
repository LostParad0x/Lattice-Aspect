import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HostFrames } from '../host-frames';

/**
 * The Graph's frames and visibility come from the window its element is in (2026-11-20 cross-check, F3): in a panel window
 * it kept drawing while the main window was minimized, and follows its element when Dockview moves it in or out. WebGL is
 * not available here, so the engine itself is not run: these are stand-in windows and documents.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

function standIn(name: string) {
  const listeners = new Set<() => void>();
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const win = {
    name,
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => (frames.set(++next, cb), next)),
    cancelAnimationFrame: vi.fn((id: number) => void frames.delete(id)),
    /** Runs the frames waiting now, as the window's next paint would. */
    paint() {
      const due = [...frames.values()];
      frames.clear();
      for (const cb of due) cb(16);
    },
    waiting: () => frames.size,
  };
  const doc = {
    hidden: false,
    defaultView: win,
    addEventListener: vi.fn((_t: string, f: () => void) => void listeners.add(f)),
    removeEventListener: vi.fn((_t: string, f: () => void) => void listeners.delete(f)),
    listening: () => listeners.size,
    fire: () => listeners.forEach((f) => f()),
  };
  return { win, doc };
}

describe('frames from the host\'s own window', () => {
  it('asks the host window for frames and reads that document\'s visibility, not the main window\'s', () => {
    const main = standIn('main'), panelWin = standIn('panel');
    const host = { ownerDocument: panelWin.doc } as unknown as HTMLElement;
    const seen = vi.fn();
    const f = new HostFrames(host, seen);
    expect(f.view()).toBe(panelWin.win);
    // the main window is minimized: the panel window's document is still shown
    main.doc.hidden = true;
    main.doc.fire();
    expect(f.hidden()).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    const loop = vi.fn();
    f.request(loop);
    expect(panelWin.win.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(main.win.requestAnimationFrame).not.toHaveBeenCalled();
    panelWin.win.paint();
    expect(loop).toHaveBeenCalledTimes(1);
    // the panel window itself hidden: its own document says so, and its listener is told
    panelWin.doc.hidden = true;
    panelWin.doc.fire();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(f.hidden()).toBe(true);
    f.dispose();
    expect(panelWin.doc.listening()).toBe(0);
  });

  it('follows the host into a panel window and back: the listener moves, and a waiting frame is asked of the new window once', () => {
    const main = standIn('main'), panelWin = standIn('panel');
    const host = { ownerDocument: main.doc } as unknown as HTMLElement & { ownerDocument: unknown };
    const f = new HostFrames(host, () => undefined);
    const loop = vi.fn(() => f.request(loop));
    f.request(loop);
    expect(main.win.waiting()).toBe(1);
    // Dockview moves the panel's element into a panel window, and the main window is minimized (its frames stop)
    (host as { ownerDocument: unknown }).ownerDocument = panelWin.doc;
    main.doc.hidden = true;
    expect(f.bind()).toBe(true);
    expect(main.win.waiting()).toBe(0);
    expect(panelWin.win.waiting()).toBe(1);
    expect(main.doc.listening()).toBe(0);
    expect(panelWin.doc.listening()).toBe(1);
    // the loop keeps one frame waiting at a time there
    panelWin.win.paint();
    panelWin.win.paint();
    expect(loop).toHaveBeenCalledTimes(2);
    expect(panelWin.win.waiting()).toBe(1);
    expect(f.bind()).toBe(false);
    // back to the main window: the same, the other way
    (host as { ownerDocument: unknown }).ownerDocument = main.doc;
    main.doc.hidden = false;
    f.bind();
    expect(panelWin.win.waiting()).toBe(0);
    expect(main.win.waiting()).toBe(1);
    f.cancel();
    expect(main.win.waiting()).toBe(0);
    // with no frame waiting, a move asks for none
    (host as { ownerDocument: unknown }).ownerDocument = panelWin.doc;
    f.bind();
    expect(panelWin.win.waiting()).toBe(0);
  });

  it('the engine uses it for every frame and visibility check, and disposes its output pass', () => {
    const src = readFileSync(path.join(here, '..', 'GraphCore.tsx'), 'utf8');
    const engine = src.slice(src.indexOf('class CoreEngine'), src.indexOf('function disposeObject'));
    expect(engine).not.toMatch(/\brequestAnimationFrame\(|\bcancelAnimationFrame\(|document\.hidden|document\.(add|remove)EventListener\('visibilitychange'/);
    expect(engine).toContain('this.frames = new HostFrames(host, this.onVisibility);');
    expect(engine).toContain('this.frames.request(this.loop);');
    expect(engine).toContain('else if (!this.frames.hidden()) {');
    expect(engine).toContain('this.output.dispose();');
  });
});

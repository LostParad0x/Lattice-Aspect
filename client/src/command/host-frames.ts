/**
 * A drawing loop's frames and visibility, taken from the window its host element is in (2026-11-20 cross-check, F3). The
 * Graph used the main window's requestAnimationFrame and the main document's visibility, so in a panel window (a Dockview
 * popout moves the panel's element into that window's document) it froze while the main window was minimized, and a
 * restart was refused for as long as the main window stayed hidden. Dockview moves the element in and out of panel
 * windows, so the host's document is read again whenever the loop asks (each frame, a pause or resume, a resize): when it
 * changed, the visibility listener moves to the new document and a frame waiting in the old window is asked of the new one.
 */
export class HostFrames {
  private doc?: Document;
  private win?: Window;
  private raf = 0;
  private cb?: FrameRequestCallback;

  constructor(
    private readonly host: HTMLElement,
    private readonly onVisibility: () => void,
  ) {
    this.bind();
  }

  /** The window whose frames and visibility the loop follows now. */
  view(): Window | undefined {
    return this.win;
  }

  /** Whether the host's own document is hidden (its window minimized or behind), not the main window's. */
  hidden(): boolean {
    this.bind();
    return !!this.doc?.hidden;
  }

  /** Follows the host into another document. Answers whether it moved. */
  bind(): boolean {
    const doc = this.host.ownerDocument;
    if (doc === this.doc) return false;
    this.doc?.removeEventListener('visibilitychange', this.onVisibility);
    doc.addEventListener('visibilitychange', this.onVisibility);
    const waiting = this.raf !== 0;
    if (waiting) this.win?.cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.doc = doc;
    this.win = doc.defaultView ?? window;
    if (waiting) this.raf = this.win.requestAnimationFrame(this.tick);
    return true;
  }

  /** The next frame, from the host's window; one at a time (a second request replaces the first). */
  request(cb: FrameRequestCallback): void {
    this.bind();
    this.cb = cb;
    if (this.raf) this.win!.cancelAnimationFrame(this.raf);
    this.raf = this.win!.requestAnimationFrame(this.tick);
  }

  /** A frame that has come is no longer waiting: only one still waiting is moved by bind. */
  private tick = (ts: number) => {
    this.raf = 0;
    this.cb?.(ts);
  };

  cancel(): void {
    if (this.raf) this.win?.cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  dispose(): void {
    this.cancel();
    this.doc?.removeEventListener('visibilitychange', this.onVisibility);
    this.doc = undefined;
    this.win = undefined;
  }
}

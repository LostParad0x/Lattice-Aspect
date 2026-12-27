/**
 * Screen and window sharing for the shared call (Shared projects package 6A, 2026-11-22). Pure parts, so they are tested
 * without Electron; desktop/main.ts wires them to `desktopCapturer` and the session's display-media handler.
 *
 * How a share is started, and why nothing is shared that the person did not pick:
 * 1. The page asks for the sources, on a click (preload: only with a live user gesture). The shell answers each window and
 *    screen by its own name, with a small picture, so the picker names the actual window or screen.
 * 2. The person picks one; the page tells the shell which (`choose`), and the shell keeps that one choice for that page
 *    only, for CHOICE_MS.
 * 3. The page calls getDisplayMedia; the session's display-media handler takes the choice (once: a second call needs a
 *    second pick) and grants exactly that source, looked up again by its id. Without a fresh choice it grants nothing.
 * Stopping is the page's: it ends the track, which ends the capture at once. A reconnect never asks again by itself.
 */

/** A source id as desktopCapturer gives it: `screen:<n>:<n>` or `window:<n>:<n>`. */
export const SOURCE_ID_RE = /^(screen|window):\d{1,20}:\d{1,20}$/;
/** How long a pick waits for its getDisplayMedia. */
export const CHOICE_MS = 30_000;
const MAX_SOURCES = 64;
const NAME_MAX = 200;
/** A thumbnail is a small PNG data URL; a larger one is dropped rather than sent. */
const THUMB_MAX = 256 * 1024;

export interface CaptureSourceView { id: string; name: string; kind: 'screen' | 'window'; thumbnail: string | null }

interface RawSource { id: string; name: string; thumbnail?: { isEmpty(): boolean; toDataURL(): string } | null }

/** The sources as the page may see them: id, kind, the name Windows gives it, and a small picture. Bounded. */
export function listSources(raw: readonly RawSource[]): CaptureSourceView[] {
  const out: CaptureSourceView[] = [];
  for (const s of raw) {
    if (out.length >= MAX_SOURCES) break;
    if (typeof s?.id !== 'string' || !SOURCE_ID_RE.test(s.id)) continue;
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is taken out of a window's name
    const name = String(s.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, NAME_MAX) || (s.id.startsWith('screen') ? 'Screen' : 'Window');
    let thumbnail: string | null = null;
    try {
      if (s.thumbnail && !s.thumbnail.isEmpty()) {
        const url = s.thumbnail.toDataURL();
        if (url.startsWith('data:image/png;base64,') && url.length <= THUMB_MAX) thumbnail = url;
      }
    } catch { thumbnail = null; }
    out.push({ id: s.id, name, kind: s.id.startsWith('screen') ? 'screen' : 'window', thumbnail });
  }
  return out;
}

/** One pick per page, used once and only within CHOICE_MS. */
export class CaptureChoices {
  private readonly picks = new Map<number, { id: string; at: number }>();

  choose(pageId: number, sourceId: unknown, now: number): boolean {
    if (typeof sourceId !== 'string' || !SOURCE_ID_RE.test(sourceId)) return false;
    this.picks.set(pageId, { id: sourceId, at: now });
    return true;
  }

  /** The page's pick, if fresh; it is gone afterwards either way. */
  take(pageId: number, now: number): string | null {
    const pick = this.picks.get(pageId);
    this.picks.delete(pageId);
    return pick && now - pick.at <= CHOICE_MS ? pick.id : null;
  }

  forget(pageId: number): void {
    this.picks.delete(pageId);
  }
}

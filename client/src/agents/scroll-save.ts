/**
 * Where a managed conversation is scrolled, kept with its panel (2026-11-20 cross-check, C3). Each scroll event wrote it
 * to the panel's parameters at once: a workspace store update, a re-render of the panel and its transcript and the frame's
 * readers, a title refresh, the workspace marked to save. The place now lives in the conversation and is written once
 * the scrolling has stopped for `delay` ms, and at once when the panel is hidden or goes while a write is waiting, so the
 * place a reopened or re-shown panel restores is the same as before.
 */
export interface ScrollPlace {
  scrollTop: number;
  followTail: boolean;
}

export interface ScrollSaver {
  /** A scroll event's place: written `delay` ms after the last one. */
  note(place: ScrollPlace): void;
  /** Writes the waiting place now, if there is one (the panel hidden or unmounted). */
  flush(): void;
}

export const SCROLL_SAVE_DELAY = 300;

export function scrollSaver(save: (place: ScrollPlace) => void, delay = SCROLL_SAVE_DELAY): ScrollSaver {
  let waiting: ScrollPlace | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const place = waiting;
    waiting = undefined;
    if (place) save(place);
  };
  return {
    note(place) {
      waiting = place;
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
    },
    flush,
  };
}

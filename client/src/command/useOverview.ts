import { useEffect, useState } from 'react';
import type { Overview } from '@shared/types';
import { api } from '../api';

/**
 * Every project, its agents and the week's activity (`/api/overview`), polled once every 20 s however many readers
 * there are: the Projects panel and the top bar's "needs you" bell share it (2026-11-20: the Projects panel polled its
 * own copy beside this one, hidden or not, and each ask starts git for every project). A new `stamp` (the workspace
 * changed) reads at once, and so does `reloadOverview` (after a change made on a project page).
 */
let cache: Overview | undefined;
const readers = new Set<(o: Overview) => void>();
let timer = 0;
let inflight = false;
/** A reload asked while a read was out: that read may predate the change, so one more follows it. */
let again = false;

function read(reload = false): void {
  if (inflight) {
    // a poll that finds a read out is dropped, as before; only a reload is owed one after it
    if (reload) again = true;
    return;
  }
  inflight = true;
  void api
    .overview()
    .then((o) => {
      cache = o;
      for (const r of readers) r(o);
    })
    .catch(() => undefined)
    .finally(() => {
      inflight = false;
      if (again) {
        again = false;
        read(true);
      }
    });
}

/** Reads the overview again at once (a change made on a project page), for every reader. */
export function reloadOverview(): void {
  read(true);
}

/** Back in view: ask at once, since nothing was asked while the window was hidden. */
const onShown = () => {
  if (!document.hidden) read();
};

export function useOverview(stamp?: string): Overview | undefined {
  const [o, setO] = useState<Overview | undefined>(cache);
  useEffect(() => {
    readers.add(setO);
    if (readers.size === 1) {
      read();
      // nothing is asked while the window is hidden (upgrade plan 0.3: each ask starts git for every project); coming
      // back into view asks at once
      timer = window.setInterval(() => {
        if (!document.hidden) read();
      }, 20000);
      document.addEventListener('visibilitychange', onShown);
    } else if (cache) setO(cache);
    return () => {
      readers.delete(setO);
      if (!readers.size) {
        window.clearInterval(timer);
        timer = 0;
        document.removeEventListener('visibilitychange', onShown);
      }
    };
  }, []);
  useEffect(() => {
    if (stamp) read();
  }, [stamp]);
  return o;
}

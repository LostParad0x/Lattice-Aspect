/**
 * The workspace frame (2026-10-30), from the reference Aura showed the owner: "I actually really like this UI Direction that
 * Aura showed me ... if we can do something like that." He approved the plan as recommended: medium corners on Signal's
 * black glass, sans headings with mono kept for data, agent cards with orbs, the conversation with tabs and step cards,
 * a voice dock during calls. The look lives in ide-frame.css, scoped to html[data-frame], over the Signal identity.
 * ?frame=off shows the app without it for comparison (remembered in localStorage) and ?frame=on brings it back; with no
 * choice the frame is on. Decoration only: nothing here sends, starts, opens or changes anything.
 */
export const FRAME_KEY = 'aos.frame';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Whether a page opens with the frame: the address's ?frame= (remembered), else the remembered choice, else on. */
export function chooseFrame(search: string, store: Store | null | undefined): boolean {
  const asked = new URLSearchParams(search).get('frame')?.trim().toLowerCase();
  if (asked === 'off' || asked === 'on') {
    try {
      if (asked === 'off') store?.setItem(FRAME_KEY, 'off');
      else store?.removeItem(FRAME_KEY);
    } catch {
      // storage unavailable: the choice holds for this page only
    }
    return asked === 'on';
  }
  try {
    return store?.getItem(FRAME_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Sets data-frame on <html> before the first paint (main.tsx). */
export function applyFrame(win: Window): boolean {
  let store: Storage | null = null;
  try {
    store = win.localStorage;
  } catch {
    store = null;
  }
  const on = chooseFrame(win.location.search, store);
  if (on) win.document.documentElement.setAttribute('data-frame', 'workspace');
  else win.document.documentElement.removeAttribute('data-frame');
  return on;
}

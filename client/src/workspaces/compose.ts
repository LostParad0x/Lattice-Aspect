import { create } from 'zustand';

/**
 * Asking a conversation to take some text (2026-10-11, the Build workspace's contextual actions): the editor's Explain
 * or Review, the inspector's Request changes. The text goes into a visible composer's draft and the composer is
 * focused; nothing is ever sent from here. Composers register while mounted, so a button can say whether one listens.
 */
export interface ComposeRequest {
  text: string;
  /** Who should read it (a team handle): a shared conversation ticks that teammate alone (2026-11-13); others ignore it. */
  to?: string;
}
type Listener = (req: ComposeRequest) => boolean;
const listeners: Listener[] = [];

export const useComposers = create<{ count: number }>(() => ({ count: 0 }));

/** A composer listens while mounted; the newest one mounted is asked first. Returns the unregister function. */
export function listenCompose(l: Listener): () => void {
  listeners.unshift(l);
  useComposers.setState({ count: listeners.length });
  return () => {
    const i = listeners.indexOf(l);
    if (i >= 0) listeners.splice(i, 1);
    useComposers.setState({ count: listeners.length });
  };
}

/** Puts the text into the first composer that takes it. False when no conversation is open to take it. */
export function composeInto(req: ComposeRequest): boolean {
  for (const l of listeners) if (l(req)) return true;
  return false;
}

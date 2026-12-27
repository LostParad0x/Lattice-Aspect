import { useEffect, useRef } from 'react';
import type { ManagedSession } from '@shared/unified';
import { managedApi } from './managed-api';

/**
 * Start agents before you send (package C, 2026-11-13): the page asks the service to start a conversation's runtime while
 * The owner types in its composer, so his message goes into a runtime that is already up, as in a CLI. The trigger is a
 * keystroke in the composer, not its focus: clicking into a conversation to read or scroll it starts nothing, and opening
 * or moving a panel never does (layout actions start nothing). The first keystroke asks after WARM_DELAY_MS (once, not on
 * every key); typing on asks again every WARM_KEEP_MS so the service's idle time (three minutes) starts again; a composer
 * emptied by hand for WARM_LEAVE_MS, or the conversation's panel closed, says so and its runtime ends. A send needs
 * nothing from here: the service adopts the runtime when the message is recorded. The service decides everything (the
 * setting, the caps, what each runtime may do); this only asks.
 */
export const WARM_DELAY_MS = 400, WARM_KEEP_MS = 60_000, WARM_LEAVE_MS = 15_000;

/** Whether asking is worth a request at all: the service checks all of it again, and more. */
export function warmable(s: Pick<ManagedSession, 'provider' | 'binding' | 'config'> | undefined, on: boolean): boolean {
  if (!on || !s || !s.binding.nativeId || s.binding.nativeIdentityReserved) return false;
  return s.provider === 'claude' || s.provider === 'codex' || s.provider === 'antigravity' || s.provider === 'local';
}

/** typedAt: when the owner last typed in the composer (0: not since this panel opened); eligible: the conversation can
 * take a send now, with nothing attached and nothing queued, and warmable. */
export function useWarmStart(id: string, eligible: boolean, text: string, typedAt: number) {
  const asked = useRef(0), pending = useRef<number | undefined>(undefined), leave = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!typedAt || !eligible) return;
    window.clearTimeout(leave.current); leave.current = undefined;
    if (!text.trim()) {
      // emptied by hand: if it stays empty, its runtime is let go
      if (asked.current) leave.current = window.setTimeout(() => { leave.current = undefined; asked.current = 0; void managedApi.cool(id).catch(() => undefined); }, WARM_LEAVE_MS);
      return;
    }
    if (pending.current !== undefined || Date.now() - asked.current < WARM_KEEP_MS) return;
    pending.current = window.setTimeout(() => { pending.current = undefined; asked.current = Date.now(); void managedApi.warm(id).catch(() => undefined); }, WARM_DELAY_MS);
  }, [id, eligible, text, typedAt]);
  // the panel closed (or showed another conversation): its runtime started ahead of a send is let go; one a send took is not
  useEffect(() => () => {
    window.clearTimeout(pending.current); window.clearTimeout(leave.current); pending.current = undefined; leave.current = undefined;
    if (asked.current) { asked.current = 0; void managedApi.cool(id).catch(() => undefined); }
  }, [id]);
  // a message was sent: the runtime asked for is the send's now, and the next message asks afresh
  return { sent: () => { window.clearTimeout(pending.current); window.clearTimeout(leave.current); pending.current = undefined; leave.current = undefined; asked.current = 0; } };
}

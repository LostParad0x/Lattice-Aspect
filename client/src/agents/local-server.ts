import type { LocalServerState } from '@shared/local-runtimes';
import { contextShortText, startLabel, tokensLabel } from '@shared/local-runtimes';
import { isMachineEndpoint } from '@shared/machines';

/**
 * What a Local endpoint's server block says and offers in each state (WP11c, 2026-11-04; LocalServer.tsx renders it):
 * not running → "Start <server>"; starting → its progress, no button; running → a quiet line (Stop where a clean stop is
 * configured); failed → the reason, the launcher's last lines and "Try again". Send waits until the server answers.
 */
export interface LocalServerView { tone: 'warn' | 'progress' | 'quiet' | 'error'; text: string; start?: string; stop: boolean; lines?: string[]; sendBlocked: boolean }

/** An agent's server: the endpoint it recorded, or the first (every Local agent made before endpoints existed). */
export const pickServer = (list: LocalServerState[] | undefined, id: string | undefined) => (id === undefined ? list?.[0] : list?.find(s => s.id === id));

export function localServerView(s: LocalServerState): LocalServerView {
  // a model server on another computer (2026-12-22): its own words say why it isn't there, and where it is set up
  const away = isMachineEndpoint(s.id);
  const manual = s.canStart || away ? '' : ' Lattice Aspect can’t start this one. Start it yourself, or open Local models to set up one it can start.';
  switch (s.state) {
    // a server that came up with less than its configured window is said once it answers (the owner, 2026-11-04: full context)
    case 'running': return s.contextShort
      ? { tone: 'warn', text: `${s.label} · running${s.model ? ` · ${s.model}` : ''}. ${contextShortText(s)}`, stop: s.canStop, sendBlocked: false }
      : { tone: 'quiet', text: `${s.label} · running${s.model ? ` · ${s.model}` : ''}${s.context ? ` · ${tokensLabel(s.context)}` : ''}`, stop: s.canStop, sendBlocked: false };
    case 'starting': return { tone: 'progress', text: `Starting ${s.label} · ${s.elapsedSec ?? 0} s (up to ${s.timeoutSec} s). Send unlocks when it answers.`, stop: false, ...(s.lines?.length ? { lines: s.lines } : {}), sendBlocked: true };
    case 'stopping': return { tone: 'progress', text: `Stopping ${s.label}…`, stop: false, ...(s.lines?.length ? { lines: s.lines } : {}), sendBlocked: true };
    case 'failed': return { tone: 'error', text: `${s.label} did not start: ${s.detail ?? 'it did not answer.'}${manual}`, ...(s.canStart ? { start: `Try again: ${startLabel(s)}` } : {}), stop: false, ...(s.lines?.length ? { lines: s.lines } : {}), sendBlocked: true };
    // a launch profile's server (2026-11-23): said plainly, its model and its window, with the profile's own Start
    default: if (away) return { tone: 'warn', text: `${s.detail ?? `${s.label} is not running.`}${s.canStart ? ' Start it, then send.' : ''}`, ...(s.canStart ? { start: startLabel(s) } : {}), stop: false, sendBlocked: true };
      return s.profile
      ? { tone: 'warn', text: `${s.label} is not running, so this model cannot reply.${s.contextTokens ? ` It is set up for ${tokensLabel(s.contextTokens)}.` : ''}${s.canStart ? ' Start it, then send.' : ''}`, ...(s.canStart ? { start: startLabel(s) } : {}), stop: false, sendBlocked: true }
      : { tone: 'warn', text: `${s.label} is not running.${s.contextTokens ? ` It is set up for ${tokensLabel(s.contextTokens)}.` : ''}${manual}`, ...(s.canStart ? { start: startLabel(s) } : {}), stop: false, sendBlocked: true };
  }
}

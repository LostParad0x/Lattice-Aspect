import type { ResolvedBinary } from '../../providers/common.js';
import { coded } from '../../lib/http.js';
import type { RuntimePin } from './binary-identity.js';
import { OpenCodeProbeBlocked, probeOwnerRefusal, type OpenCodeProbeAgent } from './opencode-probe-owner.js';

const MAX_ENTRIES = 32, MAX_CALLERS = 16;
const RETRY_DELAY_MS = 60_000;

type Entry = { pending: Promise<void>; listeners: Set<(message: string) => void>; notice?: string; callers: number; agent?: OpenCodeProbeAgent } | { verified: true } | { retryAt: number; error: unknown; notice?: string };

/** Keep proofs and short retry delays for one service lifetime, keyed by the exact pinned executable chain and arguments. */
export function createOpenCodeIsolationCache(now = Date.now) {
  const entries = new Map<string, Entry>();

  const retryError = ({ retryAt, error }: Extract<Entry, { retryAt: number }>) => {
    const diagnostic = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNSUPPORTED';
    return Object.assign(coded(`${diagnostic} Send again at or after ${new Date(retryAt).toISOString()} to retry the check. To retry sooner, choose Quit in Lattice Aspect and reopen it, or select a different compatible OpenCode executable.`, code), { cause: error });
  };

  const notifyWait = (onWait?: () => void) => { try { onWait?.(); } catch { /* Progress is observational. */ } };

  return async (bin: ResolvedBinary, pin: RuntimePin, check: (notify: (message: string) => void) => Promise<void>, { cachedOnly, onWait, onLocation, agent }: { cachedOnly?: () => Error; onWait?: () => void; onLocation?: (message: string) => void; agent?: OpenCodeProbeAgent } = {}) => {
    pin();
    const key = JSON.stringify([pin.identity, bin.prefixArgs ?? []]);
    const current = entries.get(key);
    if (current && 'pending' in current) {
      if (cachedOnly) throw cachedOnly();
      if (current.callers >= MAX_CALLERS) throw coded('Too many callers are waiting for the OpenCode safety check. Retry after it ends. Nothing was sent.', 'UNAVAILABLE');
      current.callers++;
      if (onLocation) {
        current.listeners.add(onLocation);
        if (current.notice) notifyWait(() => onLocation(current.notice!));
      }
      try { notifyWait(onWait); await current.pending; } finally { if (onLocation) current.listeners.delete(onLocation); current.callers--; }
    }
    else if (current && 'retryAt' in current && now() < current.retryAt) {
      if (current.notice && onLocation) notifyWait(() => onLocation(current.notice!));
      throw retryError(current);
    }
    else if (!current || 'retryAt' in current) {
      if (cachedOnly) throw cachedOnly();
      const checking = [...entries.values()].find(entry => 'pending' in entry);
      if (checking) throw probeOwnerRefusal(checking.agent, 'active');
      const expiredAt = now();
      for (const [id, entry] of entries) {
        if ('retryAt' in entry && expiredAt >= entry.retryAt) entries.delete(id);
      }
      if (entries.size >= MAX_ENTRIES) {
        const replaceable = [...entries].find(([, entry]) => 'verified' in entry);
        if (!replaceable) throw coded('Lattice Aspect is at its limit for pending or recently failed OpenCode safety checks. Nothing was sent. Retry when a check finishes or a retry delay ends.', 'UNAVAILABLE');
        entries.delete(replaceable[0]);
      }
      const listeners = new Set(onLocation ? [onLocation] : []);
      const pending = Promise.resolve().then(() => check(message => {
        entry.notice = message;
        for (const listener of listeners) notifyWait(() => listener(message));
      })).then(() => {
        entries.set(key, { verified: true });
      }, error => {
        // An ownership refusal is resolved by the owner, independently of this executable's conformance.
        if (error instanceof OpenCodeProbeBlocked) { entries.delete(key); throw error; }
        const failed = { retryAt: now() + RETRY_DELAY_MS, error, notice: entry.notice };
        entries.set(key, failed);
        throw retryError(failed);
      });
      const entry: Extract<Entry, { pending: Promise<void> }> = { pending, listeners, callers: 1, agent };
      entries.set(key, entry);
      notifyWait(onWait);
      await pending;
    }
    await pin.verify();
  };
}

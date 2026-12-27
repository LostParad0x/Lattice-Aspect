import type { AppConfig } from '../config.js';
import type { ResolvedBinary } from '../providers/common.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { codexRoute } from '../agents/managed/codex-policy.js';
import { subscriptionProfile } from '../agents/managed/codex-profile.js';

/**
 * Codex's account/rateLimits/read for the usage row (wave 5, P4, 2026-11-05): an account call through Codex's own
 * app-server, with no thread and no turn, so an idle Codex row can show a current figure instead of the last rollout's.
 *
 * Off until the owner’s OK for the first real call: "providers": { "codexAccountUsage": true } in data/config.json. Even then it
 * runs only while a Codex account route is approved (the route managed Codex runs on; codexRoute), at most once per poll
 * of the usage row, never twice at once, at least five minutes apart and within a time limit. The poll answers from the
 * last reading and starts the next read in the background, so the row's minute poll never waits on a Codex process.
 * What is kept is Codex's own figures (accountRateLimits in codex.ts), never the account id.
 */

export type CodexAccountReading = { observedAt: string; info: Record<string, unknown> };
export interface RateLimitReader {
  rateLimits(cwd: string): Promise<{ rateLimits: Record<string, unknown>; ordinaryUsageAllowed?: boolean } | undefined>;
}

export const CODEX_ACCOUNT_MIN_INTERVAL_MS = 5 * 60_000;
export const CODEX_ACCOUNT_TIMEOUT_MS = 60_000;

export interface CodexAccountUsageOptions {
  /** The flag, read on every poll so turning it off stops the next read. */
  enabled: () => boolean;
  /** The approved Codex account route; without one nothing is read and the old reading is dropped. */
  route: () => AppConfig['providers']['codexManagedRoute'];
  /** The reader for that route, or undefined when Codex is not installed. */
  reader: () => RateLimitReader | undefined;
  cwd: () => string;
  minIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export class CodexAccountUsage {
  private last?: CodexAccountReading;
  private lastAttempt = -Infinity;
  private inFlight?: Promise<void>;
  /** The newest failure, in words, for diagnostics; a failure keeps the older reading. */
  lastError?: string;
  /** How many reads were started, for tests. */
  started = 0;

  constructor(private readonly opts: CodexAccountUsageOptions) {}

  private active(): boolean {
    return this.opts.enabled() && codexRoute(this.opts.route());
  }

  /** The newest reading, while the flag is on and the route is approved. */
  reading(): CodexAccountReading | undefined {
    if (!this.active()) {
      this.last = undefined;
      return undefined;
    }
    return this.last;
  }

  /** One poll of the usage row: start a read when one is due, and return what is known now. */
  poll(): CodexAccountReading | undefined {
    if (!this.active()) return this.reading();
    const now = (this.opts.now ?? Date.now)();
    if (this.inFlight || now - this.lastAttempt < (this.opts.minIntervalMs ?? CODEX_ACCOUNT_MIN_INTERVAL_MS)) return this.last;
    const reader = this.opts.reader();
    if (!reader) return this.last;
    this.lastAttempt = now;
    this.started++;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The Codex account read did not answer in time.')), this.opts.timeoutMs ?? CODEX_ACCOUNT_TIMEOUT_MS);
      timer.unref?.();
    });
    this.inFlight = Promise.race([reader.rateLimits(this.opts.cwd()), limit])
      .then((info) => {
        if (info) {
          this.last = { observedAt: new Date((this.opts.now ?? Date.now)()).toISOString(), info };
          this.lastError = undefined;
        } else this.lastError = 'Codex answered with no rate limits.';
      })
      .catch((error: Error) => {
        this.lastError = String(error?.message ?? error).slice(0, 300);
      })
      .finally(() => {
        clearTimeout(timer);
        this.inFlight = undefined;
      });
    return this.last;
  }

  /** For tests: the read in progress, if any. */
  settled(): Promise<void> {
    return this.inFlight ?? Promise.resolve();
  }
}

/** The service's poller: the same adapter construction as managed Codex's (agents/managed/service.ts), for reads only. */
export function codexAccountUsage(config: AppConfig, resolve: () => ResolvedBinary | undefined): CodexAccountUsage {
  return new CodexAccountUsage({
    enabled: () => config.providers.codexAccountUsage === true,
    route: () => config.providers.codexManagedRoute,
    reader: () => {
      const bin = resolve(), p = config.providers;
      return bin ? new CodexManagedAdapter(bin, undefined, p.codexManagedRoute, p.codexTrial, !p.codexTrial && p.codexManagedRoute?.account === 'chatgpt' ? subscriptionProfile() : undefined) : undefined;
    },
    cwd: () => config.providers.codexTrial?.workDir ?? config.dataDir,
  });
}

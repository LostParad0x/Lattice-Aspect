import { findJoinLink, parseJoinLink, type JoinLink, type JoinRefusal } from './policy.js';
import type { InstallChannel } from '../shared/install-channel.js';

/**
 * Join links in the desktop shell (S1, 2026-11-22; docs/collab/progress/S1.md). policy.ts reads a link; this keeps what
 * the shell does with it small and free of Electron, so main.ts only wires it up and the tests need no Electron process.
 *
 * What the shell does with a link is narrow on purpose: it passes the page the invitation text (or, for a link it
 * refused, the refusal code and never the text) over one channel. It never joins, never loads anything, never starts a
 * process. The page shows the join preview and the person decides.
 *
 * Where a link may come from (fix pass, 2026-11-22): Windows (the command line at launch, and a second launch while the
 * app runs) and the app's own page. A link met inside web content in the Browser panel is refused and goes nowhere: a
 * page there can navigate to one in a loop with no click, and each delivery used to bring the window forward and could
 * swap the invitation in the preview while the person read it. Only a link from Windows brings the window forward (the
 * person clicked it somewhere else), and even then at most once per JOIN_ACCEPT_GAP_MS.
 */

/** Where a delivered link came from: the command line at launch, the running app's second-instance, or the app's own page. */
export type JoinSource = 'launch' | 'running' | 'app-page';
/** What the page receives on `aos:join:link` (the preload copies exactly these fields). */
export type JoinPayload = { kind: 'join'; text: string; source: JoinSource } | { kind: 'refused'; code: JoinRefusal; source: JoinSource };

/** The main-to-page channel, and the page's subscribe and unsubscribe messages. */
export const JOIN_CHANNEL = 'aos:join:link';
export const JOIN_SUBSCRIBE = 'aos:join:subscribe';
export const JOIN_UNSUBSCRIBE = 'aos:join:unsubscribe';

/**
 * How long a link waits for the page to subscribe. Long enough for a cold start (the service starts before the window
 * loads), short enough that a link nobody saw is not shown long after the click, and the secret is not held for long.
 */
export const JOIN_PENDING_MS = 120_000;
/**
 * At most one link is accepted (logged, brought forward, handed over) per this gap. A link inside the gap replaces one
 * still waiting for the page, silently; one already handed over stays as it is, so the preview a person is reading cannot
 * be swapped faster than this. A person clicking twice in a row is the only real case, and the newest still wins while
 * the page has not yet taken the first.
 */
export const JOIN_ACCEPT_GAP_MS = 3000;
/** Log lines about links, per minute; one more line says the rest of that minute is not logged. */
export const JOIN_LOG_PER_MINUTE = 10;
/** Log lines about links refused from web content, per minute (no notice line: it would be the same line again). */
export const WEB_JOIN_LOG_PER_MINUTE = 1;

/**
 * At most one link waiting for the page. A newer one replaces it (the person clicked again; the older is dropped), and
 * one older than its limit is never handed over. A clock that moved backwards counts as expired, the safe side.
 */
export class JoinInbox<T> {
  private item: { value: T; at: number } | undefined;
  constructor(private readonly ttlMs: number = JOIN_PENDING_MS) {}
  offer(value: T, now: number): void { this.item = { value, at: now }; }
  /** The waiting item if it is still fresh, and the slot emptied either way. */
  take(now: number): T | undefined {
    const item = this.item;
    this.item = undefined;
    return item && this.fresh(item.at, now) ? item.value : undefined;
  }
  /** Drops a stale item, so the secret it may hold is not kept after its limit. */
  sweep(now: number): void { if (this.item && !this.fresh(this.item.at, now)) this.item = undefined; }
  get waiting(): boolean { return !!this.item; }
  /** How long until the waiting item goes stale (0 when it already has, or none waits). */
  remaining(now: number): number { return this.item && this.fresh(this.item.at, now) ? this.item.at + this.ttlMs - now : 0; }
  private fresh(at: number, now: number): boolean { return now >= at && now - at <= this.ttlMs; }
}

/**
 * A budget of log lines per fixed window: 'log' while under the limit, 'notice' once when it is first exceeded (when the
 * caller wants a notice), 'drop' after that until the window ends. A clock that moved backwards starts a new window.
 */
export class LineBudget {
  private start = 0;
  private count = 0;
  private started = false;
  constructor(private readonly limit: number, private readonly windowMs: number = 60_000) {}
  take(now: number): 'log' | 'notice' | 'drop' {
    if (!this.started || now < this.start || now - this.start >= this.windowMs) { this.started = true; this.start = now; this.count = 0; }
    this.count++;
    if (this.count <= this.limit) return 'log';
    return this.count === this.limit + 1 ? 'notice' : 'drop';
  }
}

/** The only line the shell logs for an accepted or refused link: that it arrived, from where, and the outcome. Never any of the link. */
export function joinLogLine(source: JoinSource, link: JoinLink): string {
  return `[join-link] ${source}: ${link.kind === 'join' ? 'accepted, passed to the page' : `refused (${link.code})`}`;
}
/** The other fixed lines: a link from web content, a failure while passing one on, and the per-minute cap. */
export const JOIN_WEB_LINE = '[join-link] browser-panel: a link from web content was ignored';
export const joinFailLine = (source: JoinSource): string => `[join-link] ${source}: failed while passing the link on`;
export const JOIN_CAP_LINE = `[join-link] more than ${JOIN_LOG_PER_MINUTE} links this minute; the rest of this minute is not logged`;

/**
 * Whether this start registers the app as Windows' handler for the scheme. The installed app does (a start with a test
 * profile does not); a development run does not by default, so it never takes the installed app's links. The
 * AGENTIC_OS_JOIN_LINKS variable (the kept AGENTIC_OS_ prefix, docs/BRAND.md) turns it on for a trial ("register") or
 * off in the installed app ("off").
 */
export function joinLinkRegistration(opts: { packaged: boolean; profile: boolean; env: string | undefined; channel?: InstallChannel }): boolean {
  // A test profile is never a Windows handler, even if its parent requested registration.
  if (opts.profile) return false;
  if (opts.env === 'off') return false;
  if (opts.env === 'register') return true;
  return opts.packaged && !opts.profile;
}

export type JoinHandlerState = 'here' | 'other' | 'off' | 'unavailable';

/** The release may keep its own handler or fill an empty slot. A failed owner check must
 * never give permission to replace another installation. Return only the state to the page. */
export function joinHandlerState(ops: { ours(): boolean; owner(): string; register?(): boolean }): JoinHandlerState {
  try {
    if (ops.ours()) return 'here';
    if (ops.owner()) return 'other';
    if (ops.register?.() && ops.ours()) return 'here';
  } catch { /* Keep paste available even when Windows cannot answer. */ }
  return 'unavailable';
}

export interface JoinLinkDeps {
  now: () => number;
  log: (line: string) => void;
  /** Brings the main window forward (restored if minimised); does nothing before it exists. */
  show: () => void;
  /** Sends to the main window's page; false when there is no live page to send to. */
  send: (payload: JoinPayload) => boolean;
  /** Runs `fn` after `ms`, to drop a link nobody took. At most one is pending at a time. */
  schedule?: (fn: () => void, ms: number) => void;
}

/** What main.ts holds: links in, the page's subscription, one waiting link, and the limits on all of it. */
export class JoinLinks {
  private subscribed = false;
  private readonly inbox = new JoinInbox<JoinPayload>();
  private lastAccepted: number | undefined;
  private sweepArmed = false;
  private readonly lines = new LineBudget(JOIN_LOG_PER_MINUTE);
  private readonly webLines = new LineBudget(WEB_JOIN_LOG_PER_MINUTE);
  constructor(private readonly deps: JoinLinkDeps) {}

  /**
   * A command line from Windows (launch or second-instance): true when it carried a link, valid or not. Other arguments
   * are ignored. The window comes forward for an accepted link (the person clicked it elsewhere), within the gap.
   */
  fromArgv(argv: readonly unknown[], source: 'launch' | 'running'): boolean {
    const link = findJoinLink(argv);
    if (!link) return false;
    this.guarded(source, () => this.receive(link, source, true));
    return true;
  }

  /**
   * A second launch while the app runs: one that carries a link is handled as a link (its bringing the window forward is
   * limited with the rest); a plain one brings the window forward, as a second launch always has.
   */
  secondInstance(argv: readonly unknown[]): void {
    if (this.fromArgv(argv, 'running')) return;
    try { this.deps.show(); } catch { /* the window is going away; nothing to bring forward */ }
  }

  /**
   * A link of the scheme the app's own page navigated to or opened: the same checks and channel, never bringing the
   * window forward (the page is in it already).
   */
  fromUrl(url: string, source: 'app-page'): void {
    this.guarded(source, () => this.receive(parseJoinLink(url), source, false));
  }

  /**
   * A link met inside web content in the Browser panel: refused. Nothing reaches the page, the window is not brought
   * forward, nothing is held or scheduled; at most one log line a minute says one was ignored. The link is not even
   * passed in, so its secret never leaves the panel's code.
   */
  fromWebContent(): void {
    if (this.webLines.take(this.deps.now()) === 'log') this.writeLine(JOIN_WEB_LINE);
  }

  /** The page subscribed (fromApp checked in main.ts): a waiting link is handed over now. */
  subscribe(): void {
    this.subscribed = true;
    const waiting = this.inbox.take(this.deps.now());
    if (waiting) this.guarded(waiting.source, () => void this.deps.send(waiting));
  }

  /** The page unsubscribed, reloaded or went away: links wait again until a page subscribes. */
  unsubscribe(): void { this.subscribed = false; }

  private receive(link: JoinLink, source: JoinSource, bringForward: boolean): void {
    const now = this.deps.now();
    const payload: JoinPayload = link.kind === 'join' ? { kind: 'join', text: link.text, source } : { kind: 'refused', code: link.code, source };
    const inGap = this.lastAccepted !== undefined && now >= this.lastAccepted && now - this.lastAccepted < JOIN_ACCEPT_GAP_MS;
    if (inGap) {
      // newest wins only while the page has not taken the last one; nothing is logged, shown or sent
      if (this.inbox.waiting) this.inbox.offer(payload, now);
      return;
    }
    this.lastAccepted = now;
    this.log(joinLogLine(source, link), now);
    if (bringForward) this.attempt(source, () => this.deps.show());
    if (this.subscribed && this.attempt(source, () => this.deps.send(payload))) return;
    // not sent (no page listening, or the send failed): it waits for the next subscribe
    this.inbox.offer(payload, now);
    this.armSweep();
  }

  /** One call into the window; a throw is logged as one fixed line and counts as false. */
  private attempt(source: JoinSource, call: () => boolean | void): boolean {
    try { return call() !== false; } catch { this.log(joinFailLine(source), this.deps.now()); return false; }
  }

  /** One timer at a time drops a link nobody took; it sets itself again while a (replaced, fresher) one still waits. */
  private armSweep(): void {
    if (this.sweepArmed || !this.deps.schedule) return;
    this.sweepArmed = true;
    this.deps.schedule(() => {
      this.sweepArmed = false;
      this.inbox.sweep(this.deps.now());
      if (this.inbox.waiting) this.armSweep();
    }, this.inbox.remaining(this.deps.now()) + 1000);
  }

  /**
   * Runs one step of handling a link; anything it throws (a window torn down mid-send) is logged as one fixed line and
   * goes no further. An error's own message is never logged or rethrown: it could hold part of the payload, and an
   * uncaught error in the main process would show it in a dialog.
   */
  private guarded(source: JoinSource, step: () => void): void {
    try { step(); } catch { this.log(joinFailLine(source), this.deps.now()); }
  }

  private log(line: string, now: number): void {
    const verdict = this.lines.take(now);
    if (verdict === 'log') this.writeLine(line);
    else if (verdict === 'notice') this.writeLine(JOIN_CAP_LINE);
  }

  /** Writing a line never breaks the handling: a console whose stream closed can throw. */
  private writeLine(line: string): void {
    try { this.deps.log(line); } catch { /* nothing else to do with a log line that cannot be written */ }
  }
}

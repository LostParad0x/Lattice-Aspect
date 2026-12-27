import type { AppContext } from '../../app.js';
import { SHARE_LIMITS } from '../../../shared/collab/share.js';
import { TERMINAL_LIMITS, type TerminalClient, type TerminalServerMessage } from '../../terminal/manager.js';
import type { CollabService } from '../service.js';

/**
 * The service side of offered terminals (package 6B). The terminal itself stays the Terminal panel's: one PowerShell
 * session in TerminalManager, with its process custody (the session's job), its End session and Quit, its scrollback bound
 * and its slow-view rule (server/terminal/manager.ts). Offering it attaches one more view to that session, `ShareFeed`,
 * which carries its output to the engine (share.terminal.feed, one op at a time, at most FEED_CAP characters waiting) and
 * is held back by the manager's own rule when it falls behind, then gets a fresh paint of the scrollback. No second
 * terminal and no second process: ending the session in the panel ends the share (`exit`), and stopping the share only
 * lets go of the view.
 *
 * Input a viewer sent, which the engine took with its grant and input control and attributed to its sender, is written
 * into the session through the manager's own `input`, as this view's.
 *
 * The engine's `share-change` becomes the existing live message (2E's `{ type: 'collab', k: 'project', p }`), as the
 * room's does.
 */

/** Characters this view lets wait for the engine before the manager holds it back (it then repaints from the scrollback). */
const FEED_CAP = 256 * 1024;

interface Fed { projectId: string; terminalId: string; localId: string; feed: ShareFeed }
const attached = new WeakMap<CollabService, Map<string, Fed>>();
const keyOf = (projectId: string, terminalId: string) => `${projectId}/${terminalId}`;

/** One offered terminal's view of its session: what the manager sends it goes to the engine, bounded. */
export class ShareFeed implements TerminalClient {
  readonly id: string;
  private readonly push: (kind: 'out' | 'paint' | 'exit', data: string) => Promise<boolean>;
  private readonly gone: () => void;
  private pending = '';
  private paintNext: string | null = null;
  private exitNext = false;
  private inflight = 0;
  private busy = false;
  private ended = false;

  constructor(terminalId: string, push: (kind: 'out' | 'paint' | 'exit', data: string) => Promise<boolean>, gone: () => void) {
    this.id = `share:${terminalId}`;
    this.push = push;
    this.gone = gone;
  }

  send(msg: TerminalServerMessage): void {
    if (this.ended) return;
    if (msg.t === 'init') { this.pending = ''; this.paintNext = msg.scrollback.slice(-SHARE_LIMITS.paintChars); }
    else if (msg.t === 'out') this.pending += msg.d;
    else if (msg.t === 'exit') this.exitNext = true;
    else return;
    void this.pump();
  }

  /** What waits for the engine; past the cap, as much as the manager's bound, so it holds this view back and repaints it later. */
  buffered(): number {
    const n = this.pending.length + this.inflight;
    return n >= FEED_CAP ? TERMINAL_LIMITS.backlogBytes : n;
  }

  stop(): void { this.ended = true; this.pending = ''; this.paintNext = null; }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (!this.ended) {
        let kind: 'out' | 'paint' | 'exit', data: string;
        if (this.paintNext !== null) { kind = 'paint'; data = this.paintNext; this.paintNext = null; }
        else if (this.pending) { kind = 'out'; data = this.pending.slice(0, SHARE_LIMITS.feedChars); this.pending = this.pending.slice(data.length); }
        else if (this.exitNext) { kind = 'exit'; data = ''; this.exitNext = false; }
        else break;
        this.inflight += data.length;
        let accepted = false;
        try { accepted = await this.push(kind, data); } catch { accepted = false; } finally { this.inflight -= data.length; }
        // the engine no longer runs it (stopped, its project closed, the engine restarted): let go of the session
        if (!accepted || kind === 'exit') { this.ended = true; this.gone(); break; }
      }
    } finally { this.busy = false; }
  }
}

function fedOf(s: CollabService): Map<string, Fed> {
  let map = attached.get(s);
  if (!map) { map = new Map(); attached.set(s, map); }
  return map;
}

function release(ctx: AppContext, s: CollabService, projectId: string, terminalId: string): void {
  const map = fedOf(s), key = keyOf(projectId, terminalId), fed = map.get(key);
  if (!fed) return;
  map.delete(key);
  fed.feed.stop();
  ctx.terminals.detach(fed.localId, fed.feed.id);
}

const wired = new WeakSet<CollabService>();

/** Follows the engine's share events for this service, once per service (the module's start, or a share route's first call). */
export function attachShares(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || wired.has(s)) return;
  wired.add(s);
  s.supervisor.on('share-change', (e) => { s.feed.change('project', e.projectId); });
  s.supervisor.on('share-terminal-input', (e) => {
    const fed = fedOf(s).get(keyOf(e.projectId, e.terminalId));
    // written as this view's input: the session's own bound on one write applies
    if (fed) ctx.terminals.input(fed.localId, fed.feed.id, e.data);
  });
  s.supervisor.on('share-terminal-ended', (e) => { release(ctx, s, e.projectId, e.terminalId); s.feed.change('project', e.projectId); });
  // a new engine runs nothing this service fed the old one: every offered session is let go
  s.supervisor.on('ready', () => { for (const fed of [...fedOf(s).values()]) release(ctx, s, fed.projectId, fed.terminalId); });
}

/** Starts feeding one of this service's own Terminal sessions to the engine as an offered terminal. */
export function feedTerminal(ctx: AppContext, s: CollabService, projectId: string, terminalId: string, localId: string): void {
  const map = fedOf(s), key = keyOf(projectId, terminalId);
  if (map.has(key)) return;
  const feed = new ShareFeed(terminalId, async (kind, data) => {
    const r = await s.supervisor.request('share.terminal.feed', { projectId: projectId as never, terminalId, kind, data });
    return r.ok === true && r.accepted;
  }, () => release(ctx, s, projectId, terminalId));
  map.set(key, { projectId, terminalId, localId, feed });
  ctx.terminals.attach(localId, feed);
}

/** The offered terminals this service feeds, for one project (the local session behind each stays this PC's). */
export function fedTerminals(s: CollabService, projectId: string): Array<{ terminalId: string; localId: string }> {
  return [...fedOf(s).values()].filter((f) => f.projectId === projectId).map((f) => ({ terminalId: f.terminalId, localId: f.localId }));
}

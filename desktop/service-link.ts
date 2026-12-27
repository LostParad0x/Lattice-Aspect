import { pageCookieName, pageSession } from '../server/lib/page-key.js';
import type { ProofAnswer } from '../server/lib/service-status.js';

/**
 * The desktop shell's link to the service its window uses (review of claude/upgrade-sec-reads, findings 3 and 4,
 * 2026-11-10). The window holds the page's credential for this start of the service (server/lib/page-key.ts
 * pageSession), never the page key: the shell works it out itself after the service's proof, so the key never leaves the
 * shell, and a cookie that whatever takes the port later catches is worth nothing once the service has started again.
 *
 * A service this shell started holds its port in the shell's own process until Quit, so it is asked once, as the window
 * opens. A service the shell attached to is asked before every one of the shell's own calls, and every few seconds
 * besides: a proof sets the window's cookie (the new start's credential when the service started again); any other
 * answer drops it at once, and the call is not sent at all (finding 4); the next proof sets it again. Something that
 * answers without the proof is told to the owner once.
 *
 * Second review (2026-11-10): a drop wins over a proof that was asked before it, so a late "proven" cannot put the cookie
 * back after a wrong answer took it (item 5); a reset is a service that is not there right now, never an accusation
 * (item 6); and at Quit the cookies go only once the service this shell started has stopped, so a Quit that fails keeps
 * the window and its recovery controls working (item 1).
 */
export interface LinkDeps {
  ask: (port: number, key: string) => Promise<{ answer: ProofAnswer; start?: string }>;
  /** Sets the window's cookies (the page's and the shell's own) to this value. */
  setCookies: (value: string) => Promise<void>;
  /** Removes the window's cookies. */
  dropCookies: () => Promise<void>;
  /** Something other than this app's service answered on the port. */
  warn: (port: number) => void;
}

export class ServiceLink {
  /** What the window and the shell's calls hold now; undefined while nothing may be sent. */
  private value: string | undefined;
  private start: string | undefined;
  private warned = false;
  /** Questions asked so far, and how many had been asked when the cookies were last dropped: a proof from one of those does not undo the drop. */
  private asked = 0;
  private droppedAfter = 0;

  constructor(readonly port: number, private readonly key: string, readonly owned: boolean, private readonly deps: LinkDeps) {}

  /**
   * As the window opens: the credential for this start. A service this shell started from a build from before the proof
   * gets the page key, as before (its port is the shell's own). An attached service that does not prove gets nothing.
   */
  async open(): Promise<void> {
    const { answer, start } = await this.deps.ask(this.port, this.key);
    if (answer === 'proven' && start) return this.hold(pageSession(this.key, start), start);
    if (this.owned) return this.hold(this.key, undefined);
    throw new Error(`The service on port ${this.port} does not prove it holds this data folder's key. The window was given nothing.`);
  }

  /** The credential the shell's next call carries, or undefined, and then nothing is sent. */
  async credential(): Promise<string | undefined> {
    if (this.owned) return this.value;
    const asked = ++this.asked;
    const { answer, start } = await this.deps.ask(this.port, this.key);
    if (answer === 'proven' && start) {
      // a proof asked before the last drop answered late: the drop stands until a proof asked after it
      if (asked <= this.droppedAfter) return undefined;
      if (start !== this.start || this.value === undefined) await this.hold(pageSession(this.key, start), start);
      return this.value;
    }
    await this.close();
    // only an answer without the proof is something else on the port; a reset, silence or an empty port is the service
    // not being there right now (stopping, restarting), and is said to nobody
    if (answer === 'wrong' && !this.warned) {
      this.warned = true;
      this.deps.warn(this.port);
    }
    return undefined;
  }

  /** Drops the window's cookies (on any answer but a proof, and at Quit once the service is gone); a proof asked before this does not set them again. */
  async close(): Promise<void> {
    this.droppedAfter = this.asked;
    if (this.value === undefined) return;
    this.value = undefined;
    await this.deps.dropCookies();
  }

  /**
   * At Quit: `stop` (the service this shell started stopping) first, and only once it has stopped are the cookies dropped.
   * A stop that fails (a runtime that does not exit) leaves this start's credential with the window, whose recovery
   * controls need it, and its error goes on to the caller. Whatever reaches a listener that takes the port after the
   * service closed it is the credential of a start that is gone, which no later start accepts.
   */
  async release(stop: () => Promise<void>): Promise<void> {
    await stop();
    await this.close();
  }

  private async hold(value: string, start: string | undefined): Promise<void> {
    this.value = value;
    this.start = start;
    await this.deps.setCookies(value);
  }
}

export interface Request { method: string; route: string; cookie: string; body?: string; headers: Record<string, string> }
export type Transport = (request: Request) => Promise<{ status: number; text: string }>;

/**
 * The shell's own calls to the service (the tray's switches, notifications, opening outside the app): each carries the
 * link's credential, and none is sent when there is none.
 */
export function serviceCaller(link: ServiceLink, transport: Transport) {
  return async <T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    const credential = await link.credential();
    if (!credential) throw new Error(`Nothing was sent: the service on port ${link.port} did not prove it is this app's service.`);
    const data = body === undefined ? undefined : JSON.stringify(body);
    const res = await transport({ method, route, cookie: `${pageCookieName(link.port)}=${credential}`, ...(data ? { body: data } : {}), headers });
    let json: { error?: string; code?: unknown } | null = null;
    try { json = res.text ? (JSON.parse(res.text) as { error?: string; code?: unknown }) : null; } catch { json = null; }
    // the code rides along (upgrade plan 5.2): MODULE_OFF tells the shell to stop asking a module that is switched off
    if (res.status >= 400) throw Object.assign(new Error(json?.error ?? `The service answered ${res.status}.`), { status: res.status, ...(typeof json?.code === 'string' ? { code: json.code } : {}) });
    return json as T;
  };
}

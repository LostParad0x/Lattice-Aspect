import { randomUUID } from 'node:crypto';
import type { AgentLayoutCommand as LayoutCommand, AgentLayoutRequest as LayoutRequest } from '../../shared/agent-navigation.js';

interface Delivery { page: string; command: LayoutCommand; finish: (opened: boolean | undefined) => void }

/** An acknowledged handoff to one local foreground page. The browser claims the item once; a lost acknowledgement
 * never causes an automatic second execution. No action is kept across a service restart. */
export class AgentNavigation {
  private waiting?: { page: string; take: (command: LayoutCommand | null) => void };
  private delivery?: Delivery;
  private stopped = false;

  /** Quit closes the long poll even if it was still reading its request body when the service sealed. */
  stop(): void {
    this.stopped = true;
    this.waiting?.take(null);
    this.delivery?.finish(undefined);
  }

  listen(page: string, signal: AbortSignal): Promise<LayoutCommand | null> {
    if (this.stopped || signal.aborted || this.waiting) return Promise.resolve(null);
    return new Promise(resolve => {
      const done = (command: LayoutCommand | null) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        if (this.waiting?.take === done) this.waiting = undefined;
        resolve(command);
      };
      const cancel = () => done(null);
      const timeout = setTimeout(cancel, 15_000);
      this.waiting = { page, take: done };
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async request(command: LayoutRequest): Promise<string> {
    const recipient = this.waiting;
    if (!recipient || this.delivery) throw new Error('Open the Lattice Aspect workspace window and try again.');
    const outgoing = { ...command, id: randomUUID() };
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.delivery?.finish(undefined), 10_000);
      this.delivery = { page: recipient.page, command: outgoing, finish: opened => {
        clearTimeout(timeout);
        this.delivery = undefined;
        if (opened) resolve('The workspace window confirmed the layout change.');
        else if (opened === false) reject(new Error('The workspace window could not apply this layout change.'));
        else reject(new Error('The workspace window did not confirm the change. Check the window before trying again.'));
      } };
      recipient.take(outgoing);
    });
  }

  acknowledge(page: string, id: string, ok: boolean): boolean {
    const entry = this.delivery;
    if (!entry || entry.page !== page || entry.command.id !== id) return false;
    entry.finish(ok);
    return true;
  }
}

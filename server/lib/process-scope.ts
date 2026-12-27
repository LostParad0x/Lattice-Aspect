import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';

const current = new AsyncLocalStorage<ProcessScope>();

/** A service owns only children spawned in its async request/lifecycle context. */
export class ProcessScope {
  private closing = false;
  private readonly children = new Map<object, { done: Promise<void>; kill: () => void; custodyActionId?: string }>();

  run<T>(fn: () => T): T { return current.run(this, fn); }
  seal(): void { this.closing = true; }
  assertOpen(): void {
    if (this.closing) throw Object.assign(new Error('Lattice Aspect is shutting down.'), { code: 'UNAVAILABLE' });
  }
  track(child: ChildProcess, kill: () => void, custodyActionId?: string): void {
    const done = new Promise<void>((resolve) => child.once('close', () => { this.children.delete(child); resolve(); }));
    this.children.set(child, { done, kill, custodyActionId });
  }
  /** A thread that starts a child holds what a ChildProcess would here (providers/cli-thread.ts): `end` asks it to end
   * that child and leave, and `gone` settles when it has left. `gone` rejects when it left without having seen its child
   * exit; stop() reports that instead of a clean stop. Either way the holder is no longer tracked. */
  hold(gone: Promise<void>, end: () => void): void {
    const holder = {};
    const forget = () => { this.children.delete(holder); };
    gone.then(forget, forget);
    this.children.set(holder, { done: gone, kill: end });
  }
  /** Explicit Quit after durable custody recording only. Other children still require normal cleanup. */
  detachRecordedManaged(actionIds: Set<string>): void {
    for (const [child, value] of this.children) if (value.custodyActionId && actionIds.has(value.custodyActionId)) this.children.delete(child);
  }
  async stop(): Promise<void> {
    this.seal();
    const children = [...this.children.values()];
    for (const child of children) child.kill();
    await bounded(Promise.all(children.map((child) => child.done)), 15_000, 'Owned CLI processes did not stop; data ownership is retained.');
  }
}

export function assertProcessScopeOpen(): void { current.getStore()?.assertOpen(); }
export function trackProcess(child: ChildProcess, kill: () => void, custodyActionId?: string): void { current.getStore()?.track(child, kill, custodyActionId); }
export function trackHolder(gone: Promise<void>, end: () => void): void { current.getStore()?.hold(gone, end); }

export async function bounded<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally { clearTimeout(timer); }
}

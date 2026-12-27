// Custom Vitest test runner that flushes pending onTaskUpdate RPC ACKs at test and suite boundaries (Section 66).
//
// In Vitest 3.2.7, `@vitest/runner` sends `rpc().onTaskUpdate(...)` without awaiting it between tests, while `birpc`
// enforces a hardcoded 60 s reply timeout (`DEFAULT_TIMEOUT = 6e4`). When a heavy test file runs consecutive
// synchronous `it(..., () => { spawnSync(...) })` tests, microtask-only transitions between tests can starve libuv's
// I/O poll phase for >60 s under multi-worker load: the main process ACKs in ~1 ms, but libuv runs the timers phase
// before poll on the next yield and fires `Timeout calling "onTaskUpdate"` before reading the waiting IPC reply.
//
// Subclassing `VitestTestRunner` and awaiting the in-flight `onTaskUpdate` promises before/after each test and suite
// guarantees every RPC reply is drained before any synchronous test body starts, with zero error suppression, zero
// skipped tests, and no timeout weakening.
import { getFn } from '@vitest/runner';
import { VitestTestRunner } from 'vitest/runners';

export default class RpcFlushingTestRunner extends VitestTestRunner {
  #pendingUpdates = new Set();
  #wrapped = false;

  #ensureWrapped() {
    if (this.#wrapped) return;
    const base = this.onTaskUpdate;
    if (typeof base !== 'function') return;
    this.#wrapped = true;
    this.onTaskUpdate = (packs, events) => {
      const promise = base.call(this, packs, events);
      if (promise && typeof promise.then === 'function') {
        this.#pendingUpdates.add(promise);
        const clear = () => {
          this.#pendingUpdates.delete(promise);
        };
        promise.then(clear, clear);
      }
      return promise;
    };
  }

  async #flushTaskUpdates() {
    this.#ensureWrapped();
    while (this.#pendingUpdates.size > 0) {
      const batch = Array.from(this.#pendingUpdates);
      await Promise.all(batch);
    }
  }

  async onBeforeRunFiles(files) {
    this.#ensureWrapped();
    if (typeof super.onBeforeRunFiles === 'function') {
      await super.onBeforeRunFiles(files);
    }
    await this.#flushTaskUpdates();
  }

  async onBeforeRunSuite(suite) {
    this.#ensureWrapped();
    await super.onBeforeRunSuite(suite);
    await this.#flushTaskUpdates();
  }

  async onBeforeTryTask(test) {
    await this.#flushTaskUpdates();
    return super.onBeforeTryTask(test);
  }

  async runTask(test) {
    await this.#flushTaskUpdates();
    const fn = getFn(test);
    if (!fn) {
      throw new Error('Test function is not found. Did you add it using `setFn`?');
    }
    await fn();
  }

  async onAfterTryTask(test) {
    const result = super.onAfterTryTask(test);
    await this.#flushTaskUpdates();
    return result;
  }

  async onAfterRunTask(test) {
    const result = super.onAfterRunTask(test);
    await this.#flushTaskUpdates();
    return result;
  }

  async onAfterRunSuite(suite) {
    await super.onAfterRunSuite(suite);
    await this.#flushTaskUpdates();
  }
}

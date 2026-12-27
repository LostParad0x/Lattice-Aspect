import type { CloseBehavior } from './policy.js';

export const QUIT_FORCE_EXIT_MS = 2_000;
export const QUIT_HARD_EXIT_MS = 500;
export const DROP_COOKIES_TIMEOUT_MS = 2_000;

/** Awaits `work` up to `ms`, swallowing rejections and unref'ing the deadline timer so Quit never stalls. */
export async function boundAsync(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface QuitFinalizerDeps {
  clearTimers(): void;
  destroyTray(): void;
  dropChildren(): void;
  destroyWindow(): void;
  onceQuit(cb: () => void): void;
  quit(): void;
  exit(code: number): void;
  hardExit(code: number): void;
  exitCode?: number;
  forceExitMs?: number;
  hardExitMs?: number;
}

/**
 * Tears down desktop surfaces once the service has stopped (or durably recorded unresolved custody) and guarantees
 * the Electron process cannot linger as an invisible zombie if `app.quit()` stalls past its grace window.
 */
export function finalizeAppQuit(deps: QuitFinalizerDeps): () => void {
  deps.clearTimers();
  deps.destroyTray();
  deps.dropChildren();
  deps.destroyWindow();
  let exited = false;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const exitCode = deps.exitCode ?? 0;
  const forceExitMs = deps.forceExitMs ?? QUIT_FORCE_EXIT_MS;
  const hardExitMs = deps.hardExitMs ?? QUIT_HARD_EXIT_MS;
  if (exitCode !== 0) {
    const cancel = () => {
      exited = true;
      if (hardTimer) clearTimeout(hardTimer);
    };
    deps.onceQuit(cancel);
    hardTimer = setTimeout(() => {
      if (!exited) deps.hardExit(exitCode);
    }, hardExitMs);
    hardTimer.unref?.();
    deps.exit(exitCode);
    return cancel;
  }
  const cancel = () => {
    exited = true;
    clearTimeout(forceTimer);
    if (hardTimer) clearTimeout(hardTimer);
  };
  deps.onceQuit(cancel);
  const forceTimer = setTimeout(() => {
    if (exited) return;
    hardTimer = setTimeout(() => {
      if (!exited) deps.hardExit(exitCode);
    }, hardExitMs);
    hardTimer.unref?.();
    deps.exit(exitCode);
  }, forceExitMs);
  forceTimer.unref?.();
  deps.quit();
  return cancel;
}

export function effectiveCloseBehavior(behavior?: CloseBehavior): CloseBehavior {
  return behavior ?? 'ask';
}

export type ClosePromptOutcome = { action: 'tray' | 'quit' | 'cancel'; persist?: 'tray' | 'quit' };

export function interpretClosePrompt(result: { response: number; checkboxChecked: boolean }): ClosePromptOutcome {
  if (result.response === 0) return { action: 'tray', ...(result.checkboxChecked ? { persist: 'tray' } : {}) };
  if (result.response === 1) return { action: 'quit', ...(result.checkboxChecked ? { persist: 'quit' } : {}) };
  return { action: 'cancel' };
}

export function closeBehaviorSummary(behavior?: CloseBehavior): string {
  const mode = effectiveCloseBehavior(behavior);
  if (mode === 'tray') return 'Close minimizes the window to the tray. Use Quit to exit completely.';
  if (mode === 'quit') return 'Close quits the app completely.';
  return 'Close asks whether to minimize to the tray or quit completely.';
}

export const DEFAULT_PRESERVE_HOSTS_TTL_MS = 60_000;

export interface PreserveHostsServiceHandle {
  stop: () => Promise<void>;
  restartDetach?: () => Promise<void>;
}

export interface PreserveHostsController {
  arm(): void;
  clear(): void;
  isArmed(): boolean;
  consume(): boolean;
  stopService(owned?: PreserveHostsServiceHandle): Promise<void>;
}

/**
 * Bounded TTL controller for planned same-build v2 service-restart host preservation (`POST /api/app/prepare-restart-detach`).
 * Never used for cross-build installs/updates; explicit manual Quit (tray, menu Ctrl+Q, window-close Quit) always calls `clear()` so Full Quit ends everything.
 */
export function createPreserveHostsController(opts: { readonly ttlMs?: number; readonly now?: () => number } = {}): PreserveHostsController {
  const ttlMs = opts.ttlMs ?? DEFAULT_PRESERVE_HOSTS_TTL_MS;
  const now = opts.now ?? (() => Date.now());
  let untilMs = 0;
  return {
    arm() {
      untilMs = now() + ttlMs;
    },
    clear() {
      untilMs = 0;
    },
    isArmed() {
      return untilMs > 0 && now() < untilMs;
    },
    consume() {
      const armed = untilMs > 0 && now() < untilMs;
      untilMs = 0;
      return armed;
    },
    async stopService(owned?: PreserveHostsServiceHandle) {
      const shouldPreserve = this.consume();
      if (shouldPreserve && owned?.restartDetach) await owned.restartDetach();
      else await owned?.stop();
    },
  };
}

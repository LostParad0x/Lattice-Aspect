import { boundAsync } from './quit.js';

export const LOAD_URL_TIMEOUT_MS = 30_000;
export const STARTUP_STOP_TIMEOUT_MS = 10_000;

/** Races an async operation against a bounded timeout, cleaning up the timer on settle. */
export async function raceTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface StartupVisibilityDeps {
  hasLiveWindow(): boolean;
  showExistingWindow(): void;
  recreateWindow(): void;
  destroyUi?: () => void;
  showError(title: string, detail: string): void;
  promptRepoChoice?: () => Promise<void>;
  stopService(): Promise<void>;
  completeQuit(exitCode: number): void;
  stopTimeoutMs?: number;
  /** A copy run from a source checkout (startup-guard.ts asksForRepository): its words are for a developer. */
  developer?: boolean;
}

/** What a failed start says: what went wrong, then what to do about it unless the reason already says so. */
export function startFailureText(reason: string, developer = false): string {
  if (developer) return `${reason}\n\nNo existing service will be stopped. Use the repository build, select a valid repository on the next launch, or pass --port for another port.`;
  if (/Reinstall Lattice Aspect|open Lattice Aspect again/.test(reason)) return reason;
  return `${reason}\n\nOpen Lattice Aspect again. If that doesn’t help, restart this PC and try once more.`;
}

export interface StartupVisibilityController {
  requestShow(): void;
  flushPendingShow(): boolean;
  hasPendingShow(): boolean;
  markStarted(): void;
  isStarted(): boolean;
  isStartupFailed(): boolean;
  failStartup(err: unknown, opts?: { allowRepoPrompt?: boolean }): Promise<void>;
}

/**
 * Coordinates desktop window visibility across launch, second-instance handoff, and startup failure so the shell
 * never runs unseen:
 * - A second launch arriving before the main window is created queues `pendingShow`, which is flushed as soon as
 *   the window exists.
 * - A show request arriving after startup when the window was unexpectedly destroyed recreates the window.
 * - Any startup failure (window creation, service boot, or bounded `loadURL`) shows an error dialog, tears down
 *   any owned service within a bounded timeout (never entering a headless recovery loop), and exits non-zero.
 */
export function createStartupVisibilityController(deps: StartupVisibilityDeps): StartupVisibilityController {
  let pendingShow = false;
  let started = false;
  let startupFailed = false;
  const stopTimeoutMs = deps.stopTimeoutMs ?? STARTUP_STOP_TIMEOUT_MS;

  return {
    requestShow() {
      if (startupFailed) return;
      if (deps.hasLiveWindow()) {
        pendingShow = false;
        deps.showExistingWindow();
        return;
      }
      if (started) {
        pendingShow = false;
        deps.recreateWindow();
        return;
      }
      pendingShow = true;
    },
    flushPendingShow() {
      if (!pendingShow || startupFailed || !deps.hasLiveWindow()) return false;
      pendingShow = false;
      deps.showExistingWindow();
      return true;
    },
    hasPendingShow() {
      return pendingShow;
    },
    markStarted() {
      started = true;
    },
    isStarted() {
      return started;
    },
    isStartupFailed() {
      return startupFailed;
    },
    async failStartup(err: unknown, opts?: { allowRepoPrompt?: boolean }) {
      if (startupFailed) return;
      startupFailed = true;
      pendingShow = false;
      // Tear down blank desktop surfaces and stop any owned service BEFORE blocking on the modal error dialog
      // so /api/health and window/tray checks drop immediately and cannot fool release.mjs (H1).
      try {
        deps.destroyUi?.();
      } catch { /* best-effort UI teardown */ }
      await boundAsync(
        Promise.resolve().then(() => deps.stopService()),
        stopTimeoutMs,
      );
      const msg = err instanceof Error ? err.message : String(err);
      try {
        deps.showError('Lattice Aspect could not start', startFailureText(msg, deps.developer));
      } catch { /* never hang or skip completeQuit(1) if modal dialog fails */ }
      if (opts?.allowRepoPrompt && deps.promptRepoChoice) {
        try {
          await deps.promptRepoChoice();
        } catch { /* never stay running unseen if the prompt fails */ }
      }
      deps.completeQuit(1);
    },
  };
}

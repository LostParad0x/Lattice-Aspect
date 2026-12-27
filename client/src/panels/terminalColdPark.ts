/**
 * Offscreen terminal renderer cold-parking (WP-8, Track G).
 *
 * When a Terminal panel stays hidden beyond `idleMs` (default 120 s), `ColdParkController` invokes `onPark()` so the
 * panel detaches ONLY the offscreen xterm canvas and WebSocket observer. It NEVER calls `endTerminal` or interrupts
 * the service-owned PowerShell/PTY session. When the panel becomes visible again, it cancels any pending park timer
 * and invokes `onResume({ needsRepaint: true })` so `TerminalPanel` reattaches cleanly and repaints from `{ t: 'init' }`.
 */

export const DEFAULT_COLD_PARK_IDLE_MS = 120_000;

/**
 * Resolves whether hidden-view terminal cold-parking is enabled:
 * - An explicit user preference (`true` or `false`) always wins.
 * - When unset (`undefined`), cold-parking defaults ON strictly in the `v2` channel and OFF in `v1`.
 */
export function resolveTerminalColdParkEnabled(pref: boolean | undefined, installChannel?: 'v1' | 'v2'): boolean {
  if (typeof pref === 'boolean') return pref;
  return installChannel === 'v2';
}

export interface ColdParkResumeDetail {
  readonly needsRepaint: boolean;
  readonly parkedAt?: number;
  readonly parkedForMs: number;
}

export interface ColdParkControllerOptions {
  readonly idleMs?: number;
  readonly enabled?: boolean;
  readonly initialVisible?: boolean;
  readonly now?: () => number;
  readonly onPark: () => void;
  readonly onResume: (detail: ColdParkResumeDetail) => void;
}

export class ColdParkController {
  private visible = true;
  private enabledState: boolean;
  private parkedState = false;
  private parkedAtMs: number | undefined = undefined;
  private timer: ReturnType<typeof setTimeout> | undefined = undefined;
  private disposed = false;
  private readonly idleMs: number;
  private readonly now: () => number;
  private readonly onPark: () => void;
  private readonly onResume: (detail: ColdParkResumeDetail) => void;

  constructor(options: ColdParkControllerOptions) {
    this.idleMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs!) : DEFAULT_COLD_PARK_IDLE_MS;
    this.enabledState = options.enabled !== false;
    this.visible = options.initialVisible !== false;
    this.now = options.now ?? (() => Date.now());
    this.onPark = options.onPark;
    this.onResume = options.onResume;
    if (!this.visible && this.enabledState) {
      this.schedulePark();
    }
  }

  get parked(): boolean {
    return this.parkedState;
  }

  get parkedAt(): number | undefined {
    return this.parkedAtMs;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  get enabled(): boolean {
    return this.enabledState;
  }

  setEnabled(nextEnabled: boolean): void {
    if (this.disposed) return;
    const prev = this.enabledState;
    this.enabledState = nextEnabled;
    if (!nextEnabled) {
      this.clearTimer();
      if (this.parkedState) {
        const since = this.parkedAtMs;
        const parkedForMs = since !== undefined ? Math.max(0, this.now() - since) : 0;
        this.parkedState = false;
        this.parkedAtMs = undefined;
        this.onResume({ needsRepaint: true, parkedAt: since, parkedForMs });
      }
      return;
    }
    if (!prev && !this.visible) {
      this.schedulePark();
    }
  }

  setVisible(nextVisible: boolean): void {
    if (this.disposed) return;
    this.visible = nextVisible;
    if (nextVisible) {
      this.clearTimer();
      if (this.parkedState) {
        const since = this.parkedAtMs;
        const parkedForMs = since !== undefined ? Math.max(0, this.now() - since) : 0;
        this.parkedState = false;
        this.parkedAtMs = undefined;
        this.onResume({ needsRepaint: true, parkedAt: since, parkedForMs });
      }
      return;
    }
    if (!this.enabledState) return;
    this.schedulePark();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private schedulePark(): void {
    if (this.disposed || this.visible || !this.enabledState || this.parkedState || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.visible || !this.enabledState || this.parkedState) return;
      this.parkedState = true;
      this.parkedAtMs = this.now();
      this.onPark();
    }, this.idleMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

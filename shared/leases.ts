/**
 * The heavy-job leases as System shows them (upgrade plan 1.1, 2026-11-10): what `status()` in scripts/job-lease.mjs
 * reads from the lease folder (`~/.agentic-os/leases`). One machine-wide lease keeps full test suites, installs and
 * other heavy commands from running at once, whoever starts them and whether or not Agentic OS runs. Read only here:
 * nothing in the app takes, releases or cancels a lease. The one file the app writes in that folder is the pause's hold
 * (upgrade plan 1.2, server/pause/lease-hold.ts): while it is in force no lease is granted.
 */

/** held: its process is there and beating. gone: its process has ended, and the next taker clears it. silent: its
 * process is there but its heartbeat is too old; it is cleared if it stays silent. */
export type LeaseState = 'held' | 'gone' | 'silent';

export interface LeaseClassView { name: string; limit: number; /** Runs with no other lease beside it. */ alone: boolean; about: string; held: number }

/** A lease that was cleared because nobody held it any more, and why. */
export interface LeaseTakeover { id: string; class: string; pid: number | null; label: string; command: string; cwd: string; began: string | null; reason: string; at: string }

export interface LeaseHolder {
  id: string; class: string; pid: number | null; label: string; command: string; cwd: string;
  began: string | null; heartbeatAt: string | null; state: LeaseState;
  /** Why it is not simply held. */
  note?: string;
  /** The holder's own time limit for its work, when it gave one. */
  limitMs?: number;
  tookOver?: LeaseTakeover[];
}

export interface LeaseWaiter { id: string; class: string; pid: number | null; label: string; command: string; cwd: string; since: string; /** 1 is next. */ position: number }

/** One line of the lease log: granted, released, recovered (a takeover), timed-out, cancelled, cancel-requested or lost. */
export interface LeaseEvent { at: string; event: string; id?: string; class?: string; pid?: number | null; label?: string; reason?: string; waitedMs?: number; heldMs?: number }

/**
 * The pause's hold (upgrade plan 1.2): set by Agentic OS while its owner has paused it. in force: no lease is granted
 * until it is released. lapsed: the service that set it is gone or silent; the next job to ask for a lease clears it.
 */
export interface LeaseHold { by: string; level: string; since: string | null; pid: number | null; heartbeatAt: string; state: 'in force' | 'lapsed'; note?: string }

export interface LeaseStatus { dir: string; at: string; heartbeatMs: number; staleAfterMs: number; classes: LeaseClassView[]; leases: LeaseHolder[]; waiters: LeaseWaiter[]; hold?: LeaseHold; recent: LeaseEvent[] }

/** What GET /api/system/leases answers. Not available: this copy of the app has no lease module, or the folder cannot be read. */
export type LeaseReport = ({ available: true } & LeaseStatus) | { available: false; at: string; reason: string };

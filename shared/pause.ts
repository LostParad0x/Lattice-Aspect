/**
 * Pause everything (upgrade plan 1.2, 2026-11-10): one control over the work Agentic OS runs itself, and one answer to
 * "is this running". The service keeps the state (server/pause/control.ts) and every dispatch point reads it before it
 * starts or hands out anything. Four levels, each holding what the one before it holds:
 *  - hold: nothing new is dispatched. Work in flight carries on; held work is kept and says it is held and by what.
 *  - drain: hold, and wait for the work in flight to finish by itself.
 *  - cancel: hold, and ask each piece in flight to stop the cooperative way its own service has.
 *  - force: for what did not stop, end only processes Agentic OS started and can prove it owns, after the owner
 *    confirmed exactly what ends.
 * Releasing (off) reopens dispatch: held work goes out, and nothing that was cancelled restarts by itself. Sessions the
 * app only observes are listed as not ours to stop and are never touched.
 */
export const PAUSE_LEVELS = ['off', 'hold', 'drain', 'cancel', 'force'] as const;
export type PauseLevel = (typeof PAUSE_LEVELS)[number];
/** What a level request may set. Force is reached only through its own confirmed request. */
export type PauseSetLevel = Exclude<PauseLevel, 'force'>;

export const PAUSE_LEVEL_LABEL: Record<PauseLevel, string> = { off: 'Running', hold: 'Holding new work', drain: 'Letting work finish', cancel: 'Cancelling', force: 'Forced' };
/** What setting each level is called on a button or a menu item (the control and the tray use the same words). */
export const PAUSE_LEVEL_ACTION: Record<PauseSetLevel, string> = { off: 'Release', hold: 'Hold new work', drain: 'Let work finish', cancel: 'Cancel work in flight' };
/** What each level does, in one sentence (the control's buttons and the tray say the same). */
export const PAUSE_LEVEL_ABOUT: Record<PauseLevel, string> = {
  off: 'Work starts as usual.',
  hold: 'Nothing new starts. Work in flight carries on, and held work is kept until you release it.',
  drain: 'Nothing new starts, and work already running is left to finish.',
  cancel: 'Nothing new starts, and each piece of work in flight is asked to stop.',
  force: 'Nothing new starts, and the programs you confirmed were ended.',
};

/** running: in flight. held: kept waiting, by the pause or by its own queue. draining: in flight while the pause waits
 * for it. cancelling: asked to stop, not stopped yet. stopped: was in flight during this pause and has ended. */
export type PauseWorkState = 'running' | 'held' | 'draining' | 'cancelling' | 'stopped';
export const PAUSE_WORK_STATES: readonly PauseWorkState[] = ['running', 'draining', 'cancelling', 'held', 'stopped'];
export type PauseWorkKind = 'turn' | 'delivery' | 'managed-turn' | 'queued-message' | 'room-delivery' | 'outbox' | 'team-run' | 'voice-run' | 'summary' | 'job';
export const PAUSE_KIND_LABEL: Record<PauseWorkKind, string> = {
  turn: 'Agent reply', delivery: 'Delivery', 'managed-turn': 'Agent reply', 'queued-message': 'Queued message', 'room-delivery': 'Conversation delivery', outbox: 'Outbox entry',
  'team-run': 'Team Run', 'voice-run': 'Voice request', summary: 'Project summary', job: 'Job',
};

export interface PauseWork {
  id: string;
  kind: PauseWorkKind;
  title: string;
  state: PauseWorkState;
  /** Who started it, in words. */
  startedBy: string;
  since?: string;
  /** Why it is in this state: what holds it, when it was asked to stop, or why it cannot be asked. */
  detail?: string;
  /** In-flight work at the cancel and force levels: what a forced end would end, or why it ends nothing. */
  force?: { ok: boolean; ends?: string; why?: string };
  /** Stopped work: when it was first seen gone, and how it ended when its service says. */
  endedAt?: string;
  outcome?: string;
}

/** A session Agentic OS did not start: shown, never touched. runtime, state and where are words for the list (Claude,
 * Working, a terminal). */
export interface PauseObserved { key: string; title: string; runtime: string; state: string; where: string }

/** One change of level: who, when, from what to what, and what was running at that moment. */
export interface PauseChange {
  at: string;
  by: string;
  from: PauseLevel;
  to: PauseLevel;
  counts: Record<PauseWorkState, number>;
  /** The work listed at that moment (at most 40 pieces; `more` counts the rest). */
  running: Array<Pick<PauseWork, 'kind' | 'title' | 'state' | 'startedBy'>>;
  more?: number;
  /** What the change itself did: what was asked to stop, what was ended, what was refused. */
  note?: string;
}

export interface PauseStatus {
  level: PauseLevel;
  since?: string;
  by?: string;
  /** This level was read from disk as the service started: it was paused when it closed. */
  restored?: boolean;
  /** Why new work is held now, in one sentence. Absent while dispatch is open. */
  holding?: string;
  work: PauseWork[];
  counts: Record<PauseWorkState, number>;
  /** When the last piece of work in flight ended after the pause began, and what it was. Absent while something runs. */
  drained?: { at: string; last?: string };
  observed: { asOf?: string; sessions: PauseObserved[]; more: number };
  /** Whether heavy jobs on this PC are held too (the lease folder's hold marker), or why they are not; and, as of the
   * hold's last beat, how many leased jobs run on and how many wait. Those jobs are not Agentic OS's own work: System's
   * Heavy jobs lists them. */
  leases?: { held: boolean; reason?: string; running?: number; waiting?: number };
  /** The level could not be saved: it holds now, and a restart would not remember it. */
  notSaved?: string;
  /** Services whose work could not be read for this answer, each with why. The list is then not the whole of it. */
  unread?: string[];
  /** The newest changes of level, oldest first. */
  log: PauseChange[];
  checkedAt: string;
}

export interface PauseForceResult {
  ended: Array<{ id: string; title: string; ends: string }>;
  refused: Array<{ id: string; title: string; why: string }>;
  status: PauseStatus;
}

export const emptyCounts = (): Record<PauseWorkState, number> => ({ running: 0, held: 0, draining: 0, cancelling: 0, stopped: 0 });

/** How many pieces are in flight: running, draining or asked to stop. */
export const inFlight = (counts: Record<PauseWorkState, number>): number => counts.running + counts.draining + counts.cancelling;

/** The state in a few words, for the status bar, the tray and a tooltip: "Paused (draining) · 2 in flight · 3 held". */
export function pauseSummary(s: Pick<PauseStatus, 'level' | 'counts'>): string {
  if (s.level === 'off') return 'Not paused';
  const flying = inFlight(s.counts);
  return `Paused (${PAUSE_LEVEL_LABEL[s.level].toLowerCase()}) · ${flying ? `${flying} in flight` : 'nothing in flight'}${s.counts.held ? ` · ${s.counts.held} held` : ''}`;
}

/** What a dispatch point asks before it starts or hands out anything. */
export interface PauseGate {
  /** Why new work is held now, in one sentence, or undefined while dispatch is open. */
  holding(): string | undefined;
  /** Resolves once dispatch is open, at once when it already is: for work that waits in place instead of being refused. */
  whenOpen?(): Promise<void>;
}

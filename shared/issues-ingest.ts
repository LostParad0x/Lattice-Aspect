/**
 * What the Issues and Releases wiring reports (package A3, 2026-11-19; docs/issues/notes/A3.md, server/issues/wiring.ts):
 * the last pass that read the release controller's own records (build manifests, install, rollback and restore receipts,
 * check receipts) into the domain service, and the service's own runtime observation. The page shows it (GET
 * /api/issues/release-records); nothing in it is a fact a request can supply: POST /api/issues/release-records takes no
 * body and only asks the service to read the controller's folders itself.
 */

/** One kind of record in one pass. */
export interface IngestKindResult {
  /** Files read this pass (records already in the domain are not read again). */
  read: number;
  /** Taken in now: a new effect in the domain. */
  recorded: number;
  /** Read again but already recorded (the domain found the same id): no new effect. */
  already: number;
  /** No registered project could be matched: kept in the controller's folder, not recorded, retried next pass. */
  unassigned: number;
  /** Files the reader left out (unreadable, too big, not valid) or that could not be mapped. */
  skipped: number;
  /** Of skipped: written by a newer controller, in a format this build does not know. */
  newer: number;
  /** Refused by the domain service (for example a build id recorded before with other contents). */
  refused: number;
  /** More new records than one pass reads: the rest wait for the next pass. */
  truncated: boolean;
}

/** The service's own observation of what it loaded (component service only). */
export interface SelfObservationResult {
  at: string;
  recorded: boolean;
  /** The same identity seen again: its observation's time moved on, history did not grow. */
  refreshed?: boolean;
  /** Whether the service knows which build it loaded (a stamped build) or not (run from source, no manifest). */
  known: boolean;
  projectId?: string; instanceId?: string; instanceLabel?: string; buildId?: string; bootId?: string;
  /** Why nothing was recorded. */
  why?: string;
}

export interface IngestPass {
  /** start: the module's start; request: POST /api/issues/release-records; timer: the follow-up after start and the
   * five-minute pass (package G, 2026-11-20), which take in what the controller wrote once this service was up. */
  id: string; trigger: 'start' | 'request' | 'timer'; startedAt: string; endedAt: string;
  /** Whether the controller's records folder was there at all. */
  recordsFound: boolean;
  builds: IngestKindResult; receipts: IngestKindResult; checks: IngestKindResult;
  /** The records no registered project matched, and why (at most 50). */
  unassigned: Array<{ kind: 'build' | 'receipt'; id: string; why: string }>;
  /** Plain sentences about anything refused or not mapped (at most 50). */
  problems: string[];
  self: SelfObservationResult;
}

export interface IngestStatus {
  lastPass?: IngestPass;
  running: boolean;
  /** The newest self-observation (the timer keeps it fresh). */
  self?: SelfObservationResult;
  /** How often the service observes itself while it runs; null when its timer is not running (tests, stand-ins). */
  selfEveryMs: number | null;
}

/** How often the running service reads new release records and records its own loaded identity: well inside the
 * domain's freshness window (15 min). A pass that finds nothing new lists three folders and reads no file. */
export const SELF_OBSERVE_MS = 5 * 60_000;
/**
 * The one pass after the start pass (package G, 2026-11-20). install --restart writes its health-observed and
 * identity-confirmed receipts only once this service answers, so the start pass can never hold them: measured on the
 * rehearsal's first real install, the start pass took in three of the attempt's five receipts and the attempt stayed
 * "in progress". The confirmation comes within seconds of the first health answer (1 s on the rehearsal).
 */
export const INGEST_FOLLOW_UP_MS = 30_000;
/** One pass reads at most this many new records of each kind, in pages of INGEST_PAGE (shared so the page can say it). */
export const INGEST_CAPS = { builds: 1000, receipts: 5000, checks: 2000 } as const;
export const INGEST_PAGE = 200;

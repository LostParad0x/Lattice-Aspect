import type { LatticeMigration } from './001-initial.js';

/**
 * Forward-only WP-2 runtime migration (`version: 2`, `002-wp2-runtime`).
 * Adds durable SQLite storage for transactional outbox committed results (`outbox_results`)
 * and replayed execution host stream events (`execution_events`), keeping `minReader = 1`
 * additive compatibility until SQLite-only features explicitly flip `ignoredByOlder: false`.
 */
export const MIGRATION_002_WP2_RUNTIME: LatticeMigration = {
  version: 2,
  name: '002-wp2-runtime',
  sql: `
CREATE TABLE outbox_results (
  operation_id TEXT PRIMARY KEY REFERENCES outbox(operation_id),
  ordering_scope TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch >= 0),
  result_json TEXT NOT NULL,
  committed_at TEXT NOT NULL
);

CREATE TABLE execution_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL REFERENCES outbox(operation_id),
  ordering_scope TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq >= 1),
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE(operation_id, seq)
);

CREATE INDEX idx_execution_events_op_seq ON execution_events(operation_id, seq);
`.trim(),
};

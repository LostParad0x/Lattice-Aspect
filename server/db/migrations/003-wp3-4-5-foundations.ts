import type { LatticeMigration } from './001-initial.js';

/**
 * Forward-only WP-3 / WP-4 / WP-5 shared foundation migration (`version: 3`, `003-wp3-4-5-foundations`).
 * Strictly additive: keeps `minReader = 1` and `ignoredByOlder = true` while legacy JSON retains authority.
 * Adds:
 * - `room_shadow_meta` (Track B: room floor/ordering/archive/hop/fanout bounds for rooms.json <-> SQLite equivalence)
 * - `wake_capabilities` (Track C: durable per-agent WakeCapability negotiation registry, Aura §6.4)
 * - `worktree_pool_entries` & `diff_annotations` (Track D: bounded worktree prep pool & revision-bound inline diff annotations)
 * - Composite query indexes across turn reservations, tasks, dispatches, reviews, review findings, decisions, pool, and annotations.
 */
export const MIGRATION_003_WP3_4_5_FOUNDATIONS: LatticeMigration = {
  version: 3,
  name: '003-wp3-4-5-foundations',
  sql: `
CREATE TABLE room_shadow_meta (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
  legacy_room_id TEXT UNIQUE,
  floor TEXT NOT NULL CHECK(floor IN ('open', 'addressed')),
  ordering TEXT NOT NULL CHECK(ordering IN ('concurrent', 'sequential')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  max_agent_hops INTEGER NOT NULL DEFAULT 6 CHECK(max_agent_hops >= 1),
  max_fanout_per_turn INTEGER NOT NULL DEFAULT 12 CHECK(max_fanout_per_turn >= 1),
  source_sha256 TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE wake_capabilities (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  mode TEXT NOT NULL CHECK(mode IN ('native_managed', 'external_auto', 'notification_only', 'disconnected', 'polling_only')),
  max_batch_bytes INTEGER NOT NULL CHECK(max_batch_bytes >= 1),
  last_seen_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE worktree_pool_entries (
  id TEXT PRIMARY KEY,
  repository_key TEXT NOT NULL,
  worktree_path TEXT NOT NULL UNIQUE,
  branch TEXT NOT NULL,
  base_commit_sha TEXT NOT NULL,
  pool_state TEXT NOT NULL CHECK(pool_state IN ('preparing', 'prepared', 'claimed', 'dirty', 'integrating', 'refreshing', 'archived', 'broken')),
  owner_agent_id TEXT,
  owner_session_id TEXT,
  base_ref TEXT NOT NULL,
  refreshed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE diff_annotations (
  id TEXT PRIMARY KEY,
  review_id TEXT REFERENCES reviews(id),
  finding_id TEXT REFERENCES review_findings(id),
  project_id TEXT NOT NULL,
  repository_key TEXT NOT NULL,
  revision_ref TEXT NOT NULL,
  snapshot_sha TEXT,
  file_path TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('base', 'after')),
  start_line INTEGER NOT NULL CHECK(start_line >= 1),
  end_line INTEGER NOT NULL CHECK(end_line >= start_line),
  line_anchor_sha TEXT,
  body TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human', 'agent', 'system')),
  author_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'resolved', 'outdated_moved', 'routed_agent', 'routed_issue')),
  routed_target TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_turn_reservations_conv_state ON turn_reservations(conversation_id, state);
CREATE INDEX idx_turn_reservations_conv_trigger ON turn_reservations(conversation_id, trigger_seq);
CREATE INDEX idx_tasks_run_status ON tasks(run_id, status);
CREATE INDEX idx_dispatches_run_task ON dispatches(run_id, task_id);
CREATE INDEX idx_reviews_proj_task_verdict ON reviews(project_id, task_id, verdict);
CREATE INDEX idx_review_findings_rev_sev_status ON review_findings(review_id, severity, status);
CREATE INDEX idx_decisions_proj_scope_rev ON decisions(project_id, scope, revision_ref);
CREATE INDEX idx_worktree_pool_repo_state ON worktree_pool_entries(repository_key, pool_state);
CREATE INDEX idx_diff_annotations_proj_rev_file ON diff_annotations(project_id, revision_ref, file_path);
`.trim(),
};

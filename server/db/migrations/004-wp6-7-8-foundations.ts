import type { LatticeMigration } from './001-initial.js';

/**
 * Forward-only WP-6 / WP-7 / WP-8 shared foundation migration (`version: 4`, `004-wp6-7-8-foundations`).
 * Strictly additive: keeps `minReader = 1` and `ignoredByOlder = true` while legacy JSON retains authority.
 * Adds:
 * - `host_pairings` & `host_session_tokens` (Track E / WP-6: Ed25519 pairing records & SHA-256 hashed capability tokens)
 * - `compute_allocation_events` (Track F / WP-7: write-ahead lifecycle audit trail for `compute_allocations`)
 * - Supporting query indexes across pairings, session tokens, compute allocations/events, and artifacts.
 */
export const MIGRATION_004_WP6_7_8_FOUNDATIONS: LatticeMigration = {
  version: 4,
  name: '004-wp6-7-8-foundations',
  sql: `
CREATE TABLE host_pairings (
  host_id TEXT PRIMARY KEY REFERENCES execution_hosts(id),
  public_key_pem TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport IN ('local_pipe', 'local_uds', 'ssh_tunnel', 'mtls_tcp', 'stdio_loopback')),
  allowed_roots_json TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL DEFAULT 1 CHECK(fencing_epoch >= 1),
  status TEXT NOT NULL CHECK(status IN ('pending', 'paired', 'revoked')),
  paired_at TEXT,
  revoked_at TEXT,
  revocation_reason TEXT,
  last_heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE host_session_tokens (
  token_hash TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES execution_hosts(id),
  scopes_json TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch >= 1),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE compute_allocation_events (
  id TEXT PRIMARY KEY,
  allocation_id TEXT NOT NULL REFERENCES compute_allocations(id),
  from_state TEXT,
  to_state TEXT NOT NULL CHECK(to_state IN ('requested', 'awaiting_owner_auth', 'provisioning', 'ready', 'running', 'suspended', 'cleaning', 'cleaned', 'cleanup_uncertain')),
  reason TEXT,
  operation_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_host_pairings_status ON host_pairings(status);
CREATE INDEX idx_host_tokens_host_exp ON host_session_tokens(host_id, expires_at);
CREATE INDEX idx_compute_alloc_state_exp ON compute_allocations(state, expires_at);
CREATE INDEX idx_compute_events_alloc ON compute_allocation_events(allocation_id, created_at);
CREATE INDEX idx_artifacts_project_kind ON artifacts(project_id, kind);
`.trim(),
};

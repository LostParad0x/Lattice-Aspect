/**
 * Initial Lattice Aspect relational schema migration (`user_version = 1`).
 * Matches `shared/runtime-contract-v2.ts` and rejects retired `'cursor'` backends on active runtime tables,
 * isolating any historical Cursor metadata inside read-only `legacy_cursor_records`.
 */
export interface LatticeMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATION_001_INITIAL: LatticeMigration = {
  version: 1,
  name: '001-initial',
  sql: `
CREATE TABLE metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  hue INTEGER NOT NULL CHECK(hue >= 0 AND hue <= 359),
  persona TEXT NOT NULL,
  role_defaults_json TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK(trust_tier IN ('standard', 'restricted', 'trusted')),
  preferred_provider TEXT NOT NULL CHECK(preferred_provider IN ('claude', 'codex', 'antigravity', 'grok', 'opencode', 'local') AND preferred_provider != 'cursor'),
  preferred_account_id TEXT,
  preferred_host_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'archived', 'tombstoned')),
  config_version INTEGER NOT NULL CHECK(config_version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  tombstoned_at TEXT
);

CREATE TABLE execution_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport IN ('local_pipe', 'local_uds', 'ssh_tunnel', 'mtls_tcp')),
  endpoint TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('online', 'offline', 'degraded', 'revoked')),
  capabilities_json TEXT NOT NULL,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE execution_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  project_id TEXT,
  host_id TEXT NOT NULL REFERENCES execution_hosts(id),
  worktree_id TEXT,
  cwd TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity', 'grok', 'opencode', 'local') AND provider != 'cursor'),
  provider_session_id TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('structured_turn', 'terminal_tui', 'view_attach', 'history_import', 'new_provider_session')),
  access TEXT NOT NULL CHECK(access IN ('read', 'write')),
  fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch >= 0),
  custody_state TEXT NOT NULL CHECK(custody_state IN ('idle', 'reserved', 'owned', 'cleanup_pending', 'released', 'uncertain')),
  state TEXT NOT NULL CHECK(state IN ('idle', 'starting', 'running', 'awaiting_input', 'awaiting_approval', 'stopping', 'stopped', 'failed')),
  budget_cap_usd REAL CHECK(budget_cap_usd IS NULL OR budget_cap_usd >= 0),
  agent_config_version INTEGER NOT NULL CHECK(agent_config_version >= 1),
  conversation_id TEXT,
  thread_id TEXT,
  context_scope_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  team_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('direct', 'room', 'shared_room')),
  title TEXT NOT NULL,
  participant_agent_ids_json TEXT NOT NULL,
  open_floor INTEGER NOT NULL CHECK(open_floor IN (0, 1)),
  revision INTEGER NOT NULL CHECK(revision >= 0),
  stopped_through_seq INTEGER NOT NULL CHECK(stopped_through_seq >= 0),
  last_seq INTEGER NOT NULL CHECK(last_seq >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  parent_message_seq INTEGER CHECK(parent_message_seq IS NULL OR parent_message_seq >= 1),
  title TEXT,
  status TEXT NOT NULL CHECK(status IN ('open', 'resolved', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  thread_id TEXT REFERENCES threads(id),
  seq INTEGER NOT NULL CHECK(seq >= 1),
  author_kind TEXT NOT NULL CHECK(author_kind IN ('human', 'agent', 'system')),
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  mentioned_agent_ids_json TEXT NOT NULL,
  reply_to_seq INTEGER CHECK(reply_to_seq IS NULL OR reply_to_seq >= 1),
  operation_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id, seq)
);

CREATE TABLE turn_reservations (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  thread_id TEXT REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  operation_id TEXT NOT NULL UNIQUE,
  conversation_revision INTEGER NOT NULL CHECK(conversation_revision >= 0),
  trigger_seq INTEGER NOT NULL CHECK(trigger_seq >= 0),
  hop_depth INTEGER NOT NULL CHECK(hop_depth >= 0),
  seen_chain_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved', 'dispatched', 'settled', 'cancelled', 'superseded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE outbox (
  operation_id TEXT PRIMARY KEY,
  ordering_scope TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch >= 0),
  kind TEXT NOT NULL CHECK(kind IN ('conversation_delivery', 'provider_submit', 'task_dispatch', 'mailbox_wake', 'decision_publish', 'compute_action')),
  state TEXT NOT NULL CHECK(state IN ('reserved', 'submitting', 'submitted', 'acknowledged', 'completed', 'failed', 'cancelled', 'uncertain')),
  requires_conservative_reconciliation INTEGER NOT NULL CHECK(requires_conservative_reconciliation IN (0, 1)),
  lease_owner TEXT,
  lease_until TEXT,
  attempts INTEGER NOT NULL CHECK(attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  error TEXT,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  conversation_id TEXT REFERENCES conversations(id),
  coordinator_agent_id TEXT REFERENCES agents(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  project_id TEXT,
  assigned_agent_id TEXT REFERENCES agents(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  depends_on_task_ids_json TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'blocked', 'ready', 'in_progress', 'in_review', 'completed', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE dispatches (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id),
  task_id TEXT REFERENCES tasks(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  execution_session_id TEXT NOT NULL REFERENCES execution_sessions(id),
  operation_id TEXT NOT NULL UNIQUE,
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  result_state TEXT NOT NULL CHECK(result_state IN ('pending', 'succeeded', 'failed', 'cancelled')),
  execution_state TEXT NOT NULL CHECK(execution_state IN ('pending', 'running', 'execution_ended', 'uncertain')),
  resource_state TEXT NOT NULL CHECK(resource_state IN ('held', 'releasing', 'resources_released', 'release_pending', 'release_unconfirmed')),
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE mailbox (
  id TEXT PRIMARY KEY,
  recipient_agent_id TEXT NOT NULL REFERENCES agents(id),
  sender_kind TEXT NOT NULL CHECK(sender_kind IN ('human', 'agent', 'system', 'worker')),
  sender_id TEXT NOT NULL,
  run_id TEXT REFERENCES runs(id),
  task_id TEXT REFERENCES tasks(id),
  dispatch_id TEXT REFERENCES dispatches(id),
  kind TEXT NOT NULL CHECK(kind IN ('worker_done', 'worker_failed', 'question', 'approval_needed', 'peer_note', 'wake_notice')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'delivered', 'acknowledged', 'expired')),
  operation_id TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  reviewer_agent_id TEXT NOT NULL REFERENCES agents(id),
  target_ref TEXT NOT NULL,
  snapshot_sha TEXT,
  artifact_ids_json TEXT NOT NULL,
  acceptance_criteria_snapshot_json TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('pending', 'approved', 'changes_requested', 'blocked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE review_findings (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  severity TEXT NOT NULL CHECK(severity IN ('blocking_defect', 'advisory', 'follow_up_task')),
  criterion_ref TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence TEXT NOT NULL,
  file_range_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('open', 'fixed', 'waived', 'spawned_issue')),
  spawned_task_id TEXT REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('project', 'workstream', 'task', 'artifact')),
  target_ids_json TEXT NOT NULL,
  revision_ref TEXT NOT NULL,
  decision_text TEXT NOT NULL,
  accepted_risks_json TEXT NOT NULL,
  waived_finding_ids_json TEXT NOT NULL,
  reopen_conditions_json TEXT NOT NULL,
  author_id TEXT NOT NULL,
  authority TEXT NOT NULL CHECK(authority IN ('human_owner', 'delegated_authority')),
  supersedes_id TEXT REFERENCES decisions(id),
  signature TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE compute_allocations (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  requested_by_session_id TEXT REFERENCES execution_sessions(id),
  driver_id TEXT NOT NULL,
  owner_approval_id TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL CHECK(ttl_seconds >= 1),
  budget_cap_usd REAL NOT NULL CHECK(budget_cap_usd >= 0),
  state TEXT NOT NULL CHECK(state IN ('requested', 'awaiting_owner_auth', 'provisioning', 'ready', 'running', 'suspended', 'cleaning', 'cleaned', 'cleanup_uncertain')),
  external_instance_ref TEXT,
  ambient_credentials_mounted INTEGER NOT NULL CHECK(ambient_credentials_mounted = 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  run_id TEXT REFERENCES runs(id),
  task_id TEXT REFERENCES tasks(id),
  producer_session_id TEXT REFERENCES execution_sessions(id),
  kind TEXT NOT NULL CHECK(kind IN ('diff_snapshot', 'log_spool', 'report', 'bundle', 'media', 'binary')),
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  media_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE import_receipts (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  imported_count INTEGER NOT NULL CHECK(imported_count >= 0),
  status TEXT NOT NULL CHECK(status IN ('completed', 'partial', 'skipped')),
  details_json TEXT NOT NULL,
  imported_at TEXT NOT NULL
);

CREATE TABLE legacy_cursor_records (
  id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  provider_label TEXT NOT NULL DEFAULT 'Cursor (removed)' CHECK(provider_label = 'Cursor (removed)'),
  title TEXT,
  cwd TEXT,
  payload_json TEXT NOT NULL,
  quarantined_at TEXT NOT NULL
);

CREATE INDEX idx_outbox_state_next_attempt ON outbox(state, next_attempt_at);
CREATE INDEX idx_outbox_scope_created ON outbox(ordering_scope, created_at);
CREATE INDEX idx_execution_sessions_agent_state ON execution_sessions(agent_id, state);
CREATE INDEX idx_execution_sessions_provider_session ON execution_sessions(provider, provider_session_id);
CREATE INDEX idx_agents_handle ON agents(handle);
CREATE INDEX idx_messages_conv_seq ON messages(conversation_id, seq);
CREATE INDEX idx_mailbox_recipient_status ON mailbox(recipient_agent_id, status, created_at);
`.trim(),
};

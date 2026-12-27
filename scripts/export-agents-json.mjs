import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { checkExportDestination, commitRollback, prepareRollback, recoverRollback, validAuthorityMarker } from '../server/db/agents-rollback.mjs';

export const AGENTS_EXPORT_FORMAT = 'lattice-agents-export';
export const AGENTS_EXPORT_VERSION = 2;
export const LEGACY_ORCH_SCHEMA = 7;
export const LATTICE_SCHEMA_VERSION = 7;
export const LATTICE_AUTHORITY_MIN_READER = 6;
export const MIGRATION_007_VERSION = 7;
export const MIGRATION_007_CHECKSUM = '9b653120db0af7b601a2c7e8a70d960ef1022246269b5bb256b83263b1017f80';

const SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX = 'exec_snapshot:';
const SESSION_ISOLATION_KEY_PREFIX = 'session_isolation:';
const CUSTODY_RELEASE_KEY_PREFIX = 'custody_release:';
const SHADOW_SESSION_META_PREFIX = 'shadow_import:session:';
const WITHDRAWN_SESSION_META_PREFIX = 'withdrawn_session:';
const META_AGENTS_SQLITE_AUTHORITATIVE = 'agents_sqlite_authoritative';
const META_AGENTS_SQLITE_AUTHORITY_JSON = 'agents_sqlite:authority';
const META_AGENTS_ORCH_STATE_JSON = 'agents_store:orchestration_state';
const META_SQLITE_ONLY_FEATURES = 'sqlite_only_features';
const AGENTS_SQLITE_AUTHORITY_FILE = 'agents-sqlite-authority.json';
const OPTIONAL_MIGRATION_TRANSITION_FILE = 'optional-migration-transition.json';
const WRITER_LOCK_FILE = 'lattice.writer.lock';
const MIGRATION_007_PROVENANCE_COLUMNS = [
  'origin_revision_ref',
  'origin_start_line',
  'origin_end_line',
  'reanchored_from_ref',
  'reanchored_at',
];
const MIGRATION_007_PROVENANCE_INDEX = 'idx_diff_annotations_repo_rev_status';
const KNOWN_NON_V7_FEATURES = new Set([
  'orchestration_v2',
  'worktree_pool',
  'revision_annotations',
  'headless_host',
  'compute_allocations',
  'agents_sqlite',
  'rooms_sqlite',
]);

const PERSISTENT_AGENT_ID_RE = /^agent_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 6;

function sha256Buffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function deterministicEntityId(prefix, seed) {
  return `${prefix}_${sha256Hex(`${prefix}:${seed}`).slice(0, 16)}`;
}

function canonicalManagedAgentId(sessionId) {
  return deterministicEntityId('agent', `session:${sessionId}`);
}

function legacyTeamParticipantAgentId(teamId, participantId) {
  return deterministicEntityId('agent', `team:${teamId}:participant:${participantId}`);
}

function legacyParticipantAgentId(participantId) {
  return deterministicEntityId('agent', `participant:${participantId}`);
}

function legacyLiveBridgeAgentId(rawSessionId) {
  const trimmed = String(rawSessionId).trim();
  if (PERSISTENT_AGENT_ID_RE.test(trimmed)) {
    return trimmed;
  }
  const cleaned = trimmed
    .replace(/^agent_/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  const candidate = `agent_${cleaned}`;
  if (PERSISTENT_AGENT_ID_RE.test(candidate)) {
    return candidate;
  }
  return `agent_${sha256Hex(String(rawSessionId)).slice(0, 24)}`;
}

function allCandidateAgentIdsForSession(sessionId, hint) {
  const out = [];
  const seen = new Set();
  const push = (id, scheme) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, scheme });
  };
  push(canonicalManagedAgentId(sessionId), 'canonical_session');
  push(legacyLiveBridgeAgentId(sessionId), 'legacy_live_bridge');
  if (hint?.teamId && hint?.participantId) {
    push(legacyTeamParticipantAgentId(hint.teamId, hint.participantId), 'legacy_team_participant');
  }
  if (hint?.participantId) {
    push(legacyParticipantAgentId(hint.participantId), 'legacy_participant');
  }
  return out;
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
      if (attempt >= RENAME_RETRIES || !RETRY_CODES.has(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
}

/** Crash-safe durable write matching `server/lib/durable-write.ts` (`writeFileDurable`). */
function writeFileDurable(targetPath, data, opts = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, 'wx');
    try {
      if (typeof data === 'string') {
        fs.writeFileSync(fd, data, 'utf8');
      } else {
        fs.writeFileSync(fd, data);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (opts.backup && fs.existsSync(targetPath)) {
      fs.copyFileSync(targetPath, `${targetPath}.bak`);
    }
    renameWithRetry(tmpPath, targetPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

const MAX_PRE_EXPORT_BACKUPS = 3;

function prunePreExportBackups(targetPath, keepPath, maxFiles = MAX_PRE_EXPORT_BACKUPS) {
  const dir = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}.pre-export-`;
  try {
    const matching = fs.readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, name, mtimeMs };
      })
      .sort((a, b) => (a.full === keepPath ? -1 : b.full === keepPath ? 1 : (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name)));
    for (const stale of matching.slice(Math.max(1, maxFiles))) {
      try { fs.rmSync(stale.full, { force: true }); } catch { /* ignore */ }
    }
  } catch {
    // Best-effort retention pruning.
  }
}

function writeVerifiedPreOverwriteBackup(targetPath, nowDate) {
  if (!fs.existsSync(targetPath)) return undefined;
  const priorBytes = fs.readFileSync(targetPath);
  const expectedSha256 = sha256Buffer(priorBytes);
  const stamp = nowDate.toISOString().replace(/[:.]/g, '-');
  let backupPath = `${targetPath}.pre-export-${stamp}.bak`;
  if (fs.existsSync(backupPath)) {
    backupPath = `${targetPath}.pre-export-${stamp}-${randomBytes(3).toString('hex')}.bak`;
  }
  writeFileDurable(backupPath, priorBytes);
  const verifiedSha256 = sha256Buffer(fs.readFileSync(backupPath));
  if (verifiedSha256 !== expectedSha256) {
    throw new Error(`Pre-overwrite backup failed SHA-256 verification: ${backupPath}`);
  }
  prunePreExportBackups(targetPath, backupPath);
  return { backupPath, backupSha256: verifiedSha256 };
}

function mapV2StateToLegacyExecution(state) {
  switch (state) {
    case 'starting': return 'starting';
    case 'running': return 'running';
    case 'awaiting_input': return 'awaiting-input';
    case 'awaiting_approval': return 'awaiting-approval';
    case 'stopping': return 'interrupt-requested';
    case 'stopped': return 'finished';
    case 'failed': return 'failed';
    case 'idle':
    default:
      return 'idle';
  }
}

function mapV2StateToConnection(state) {
  if (state === 'starting') return 'connecting';
  if (state === 'running' || state === 'awaiting_input' || state === 'awaiting_approval' || state === 'stopping') {
    return 'connected';
  }
  if (state === 'failed') return 'failed';
  return 'disconnected';
}

function buildLegacyManagedConfig(agent, existing) {
  const rd = agent.roleDefaults;
  const next = {
    ...(existing ?? {}),
    model: rd.model ?? existing?.model ?? '',
    policy: rd.policy,
    role: rd.role,
    network: rd.network,
    trustRuntime: existing?.trustRuntime ?? true,
  };
  if (rd.effort !== undefined) next.effort = rd.effort;
  else delete next.effort;
  if (rd.access !== undefined) next.access = rd.access;
  else delete next.access;
  if (rd.approvals !== undefined) next.approvals = rd.approvals;
  else delete next.approvals;
  if (rd.domains?.length) next.domains = [...rd.domains];
  else delete next.domains;
  if (rd.tools?.length) next.tools = [...rd.tools];
  else delete next.tools;
  if (rd.grants?.length) next.grants = [...rd.grants];
  else delete next.grants;
  if (rd.mcp?.length) next.mcp = [...rd.mcp];
  else delete next.mcp;
  if (rd.mcpRead?.length) next.mcpRead = [...rd.mcpRead];
  else delete next.mcpRead;
  return next;
}

function readExistingLegacyStateBase(statePath) {
  if (!fs.existsSync(statePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function readWithdrawnSessionIndexCli(metadata) {
  const legacySessionIds = new Set();
  const executionSessionIds = new Set();
  const canonicalAgentIds = new Set();
  for (const entry of (Array.isArray(metadata) ? metadata : [])) {
    if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith(WITHDRAWN_SESSION_META_PREFIX)) continue;
    const keyLegacyId = entry.key.slice(WITHDRAWN_SESSION_META_PREFIX.length).trim();
    const parsed = parseJsonSafe(entry.value);
    const legacyId = typeof parsed?.legacySessionId === 'string' && parsed.legacySessionId.trim()
      ? parsed.legacySessionId.trim()
      : keyLegacyId;
    const execId = typeof parsed?.executionSessionId === 'string' && parsed.executionSessionId.trim()
      ? parsed.executionSessionId.trim()
      : '';
    const agentId = typeof parsed?.agentId === 'string' && parsed.agentId.trim()
      ? parsed.agentId.trim()
      : (legacyId ? canonicalManagedAgentId(legacyId) : '');
    if (legacyId) {
      legacySessionIds.add(legacyId);
      if (agentId && agentId === canonicalManagedAgentId(legacyId)) {
        canonicalAgentIds.add(agentId);
      }
    }
    if (execId) {
      executionSessionIds.add(execId);
    }
  }
  return { legacySessionIds, executionSessionIds, canonicalAgentIds };
}

function isExecutionSessionWithdrawnCli(session, withdrawn) {
  if (withdrawn.executionSessionIds.has(session.id)) return true;
  if (withdrawn.legacySessionIds.has(session.id)) return true;
  const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
    ? session.shadowMeta.legacySessionId.trim()
    : undefined;
  if (rawLegacyId && withdrawn.legacySessionIds.has(rawLegacyId)) return true;
  return false;
}

function buildLegacyStateDocument(exportDoc, existingBase, options = {}) {
  const authoritativeOrchState = Boolean(options.authoritativeOrchState);
  const rawManaged = existingBase?.managed && typeof existingBase.managed === 'object' ? existingBase.managed : {};
  const existingSessions = Array.isArray(rawManaged.sessions) ? rawManaged.sessions : [];
  const existingById = new Map();
  for (const s of existingSessions) {
    if (s && typeof s.id === 'string' && s.id) {
      existingById.set(s.id, s);
    }
  }

  const agentsById = new Map(exportDoc.agents.map((a) => [a.id, a]));
  const withdrawn = readWithdrawnSessionIndexCli(exportDoc.metadata);
  const authoritativeSessionIds = new Set();
  const activeSessionsByAgentId = new Map();
  const excludedOrphanAgentIds = new Set();

  const projectedSessions = [];
  const usedIds = new Set();
  const representedAgentIds = new Set();
  const allocateSessionId = (preferred, fallback) => {
    if (preferred && !usedIds.has(preferred)) {
      usedIds.add(preferred);
      return preferred;
    }
    if (fallback && !usedIds.has(fallback)) {
      usedIds.add(fallback);
      return fallback;
    }
    let idx = 2;
    while (usedIds.has(`${fallback}-${idx}`)) idx += 1;
    const unique = `${fallback}-${idx}`;
    usedIds.add(unique);
    return unique;
  };

  if (authoritativeOrchState && existingBase) {
    for (const rawSess of existingSessions) {
      if (!rawSess || typeof rawSess.id !== 'string' || !rawSess.id || rawSess.provider === 'cursor') continue;
      // A supported older writer may recreate the same ID without clearing r1's withdrawal marker.
      // The authoritative managed row wins. Tombstones still exclude synthetic and historical rows.
      if (usedIds.has(rawSess.id)) continue;
      const cloned = globalThis.structuredClone(rawSess);
      projectedSessions.push(cloned);
      usedIds.add(cloned.id);
      authoritativeSessionIds.add(cloned.id);
      representedAgentIds.add(canonicalManagedAgentId(cloned.id));
      if (typeof cloned.agentId === 'string' && cloned.agentId.trim()) {
        representedAgentIds.add(cloned.agentId.trim());
      }
    }
  }

  for (const session of exportDoc.sessions) {
    if (isExecutionSessionWithdrawnCli(session, withdrawn)) continue;
    const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
      ? session.shadowMeta.legacySessionId.trim()
      : undefined;
    if (authoritativeOrchState && (!rawLegacyId || !authoritativeSessionIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(session.agentId);
      continue;
    }
    const list = activeSessionsByAgentId.get(session.agentId) ?? [];
    list.push(session);
    activeSessionsByAgentId.set(session.agentId, list);
    representedAgentIds.add(session.agentId);
    const agent = agentsById.get(session.agentId);
    if (!agent) continue;
    if (authoritativeOrchState && (usedIds.has(rawLegacyId ?? '') || usedIds.has(session.id))) {
      continue;
    }
    const sessionId = allocateSessionId(rawLegacyId ?? session.id, session.id);
    const existing = existingById.get(sessionId);
    const archivedAt = existing?.archivedAt ?? session.endedAt;
    const isSecondarySession = session.agentId !== canonicalManagedAgentId(sessionId)
      || Boolean(existing?.agentId || typeof session.shadowMeta?.agentId === 'string');
    const resolvedAgentId = existing?.agentId
      ?? (typeof session.shadowMeta?.agentId === 'string' && session.shadowMeta.agentId.trim()
        ? session.shadowMeta.agentId.trim()
        : (isSecondarySession ? session.agentId : undefined));
    const resolvedParentSessionId = existing?.parentSessionId
      ?? (typeof session.shadowMeta?.parentSessionId === 'string' && session.shadowMeta.parentSessionId.trim()
        ? session.shadowMeta.parentSessionId.trim()
        : undefined);
    const resolvedTitle = isSecondarySession && existing?.title
      ? existing.title
      : (existing?.title && existing.title.trim().slice(0, 80) === agent.displayName
        ? existing.title
        : agent.displayName);
    const resolvedExecution = existing?.execution === 'unknown' || existing?.execution === 'interrupted'
      ? existing.execution
      : mapV2StateToLegacyExecution(session.state);
    const projected = {
      ...(existing ?? {}),
      id: sessionId,
      key: existing?.key ?? `managed:${session.provider}:${sessionId}`,
      version: 1,
      provider: session.provider,
      title: resolvedTitle,
      ...(session.projectId ? { projectId: session.projectId } : (existing?.projectId ? { projectId: existing.projectId } : {})),
      cwd: session.cwd,
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      createdBy: 'user',
      kind: 'managed',
      binding: {
        ...(existing?.binding ?? {}),
        ...(session.providerSessionId ? { nativeId: session.providerSessionId } : {}),
        executor: 'owned-process',
        writer: 'os',
      },
      config: isSecondarySession && existing?.config ? existing.config : buildLegacyManagedConfig(agent, existing?.config),
      configVersion: isSecondarySession && typeof existing?.configVersion === 'number' ? existing.configVersion : agent.configVersion,
      connection: existing?.connection ?? mapV2StateToConnection(session.state),
      execution: resolvedExecution,
      outcome: existing?.outcome ?? 'unreviewed',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(archivedAt ? { archivedAt } : {}),
    };
    if (!archivedAt) delete projected.archivedAt;
    projectedSessions.push(projected);
  }

  const defaultCwd = exportDoc.hosts[0]?.capabilities?.allowedRoots?.[0] ?? '';
  for (const agent of exportDoc.agents) {
    // With an authoritative roster, registry-only identities belong solely
    // in the lossless registry document, never in executable conversations.
    if (authoritativeOrchState || agent.id === 'agent_owner') continue;
    if (agent.status === 'tombstoned') continue;
    if ((activeSessionsByAgentId.get(agent.id)?.length ?? 0) > 0) continue;
    if (representedAgentIds.has(agent.id)) continue;
    if (withdrawn.canonicalAgentIds.has(agent.id) || excludedOrphanAgentIds.has(agent.id)) continue;
    const sessionId = allocateSessionId(agent.id, agent.id);
    const existing = existingById.get(sessionId);
    const archivedAt = agent.archivedAt ?? existing?.archivedAt;
    const projected = {
      ...(existing ?? {}),
      id: sessionId,
      key: existing?.key ?? `managed:${agent.preferredProvider}:${sessionId}`,
      version: 1,
      provider: agent.preferredProvider,
      title: agent.displayName,
      ...(existing?.projectId ? { projectId: existing.projectId } : {}),
      cwd: existing?.cwd ?? defaultCwd,
      createdBy: 'user',
      kind: 'managed',
      binding: {
        ...(existing?.binding ?? {}),
        executor: 'owned-process',
        writer: 'os',
      },
      config: buildLegacyManagedConfig(agent, existing?.config),
      configVersion: agent.configVersion,
      connection: 'disconnected',
      execution: 'idle',
      outcome: existing?.outcome ?? 'unreviewed',
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      ...(archivedAt ? { archivedAt } : {}),
    };
    if (!archivedAt) delete projected.archivedAt;
    projectedSessions.push(projected);
  }

  const nextSeq = typeof rawManaged.nextSeq === 'number' && Number.isSafeInteger(rawManaged.nextSeq) && rawManaged.nextSeq >= 1
    ? rawManaged.nextSeq
    : 1;

  return {
    schemaVersion: LEGACY_ORCH_SCHEMA,
    bootCount: typeof existingBase?.bootCount === 'number' && Number.isFinite(existingBase.bootCount) ? existingBase.bootCount : 0,
    managed: {
      version: 1,
      sessions: projectedSessions,
      actions: Array.isArray(rawManaged.actions) ? globalThis.structuredClone(rawManaged.actions) : [],
      requests: Array.isArray(rawManaged.requests) ? globalThis.structuredClone(rawManaged.requests) : [],
      events: Array.isArray(rawManaged.events) ? globalThis.structuredClone(rawManaged.events) : [],
      nextSeq,
      ...(rawManaged.cursors && typeof rawManaged.cursors === 'object' ? { cursors: globalThis.structuredClone(rawManaged.cursors) } : {}),
    },
    dispatches: Array.isArray(existingBase?.dispatches) ? globalThis.structuredClone(existingBase.dispatches) : [],
    roles: Array.isArray(existingBase?.roles) ? globalThis.structuredClone(existingBase.roles) : [],
    attentionMarks: existingBase?.attentionMarks && typeof existingBase.attentionMarks === 'object' ? globalThis.structuredClone(existingBase.attentionMarks) : {},
    usage: existingBase?.usage && typeof existingBase.usage === 'object' ? globalThis.structuredClone(existingBase.usage) : {},
    associations: Array.isArray(existingBase?.associations) ? globalThis.structuredClone(existingBase.associations) : [],
    links: Array.isArray(existingBase?.links) ? globalThis.structuredClone(existingBase.links) : [],
    relationsRev: typeof existingBase?.relationsRev === 'number' && Number.isFinite(existingBase.relationsRev) ? existingBase.relationsRev : 0,
    updatedAt: exportDoc.exportedAt,
    latticeAgentsExport: exportDoc,
  };
}

function codedError(code, message, cause) {
  const err = new Error(message, cause !== undefined ? { cause } : undefined);
  err.code = code;
  return err;
}

function normalizeFsPath(p) {
  const abs = path.resolve(p);
  let resolved = abs;
  try {
    resolved = fs.realpathSync.native(abs);
  } catch {
    try {
      const parent = fs.realpathSync.native(path.dirname(abs));
      resolved = path.join(parent, path.basename(abs));
    } catch {
      resolved = abs;
    }
  }
  const clean = resolved.replace(/^\\\\\?\\/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function isLiveStateJsonTarget(dataDir, outPath) {
  const liveStatePath = path.join(dataDir, 'orchestration', 'state.json');
  return normalizeFsPath(outPath) === normalizeFsPath(liveStatePath);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function normalizeTargetDbPath(dbPath) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync.native(dir);
  const full = path.join(realDir, path.basename(dbPath));
  return process.platform === 'win32' ? full.replace(/^\\\\\?\\/, '').toLowerCase() : full;
}

function getOsWriterLockEndpoint(dbPath) {
  const normalized = normalizeTargetDbPath(dbPath);
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\lattice-db-writer-${hash}`;
  }
  const localSock = path.join(path.dirname(normalized), `.lattice-writer-${hash.slice(0, 16)}.sock`);
  if (localSock.length <= 96) return localSock;
  return path.join(os.tmpdir(), `lattice-db-writer-${hash.slice(0, 24)}.sock`);
}

function assertOsEndpointFreeSync(dbPath) {
  const endpoint = getOsWriterLockEndpoint(dbPath);
  if (fs.existsSync(endpoint)) {
    throw codedError('WRITER_LOCKED', `LatticeDb OS writer lock is held at ${endpoint}`);
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && typeof err === 'object' && err.code === 'EPERM';
  }
}

let cachedSelfPid = -1;
let cachedSelfStartTime;

function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid && cachedSelfPid === pid && cachedSelfStartTime !== undefined) {
    return cachedSelfStartTime;
  }
  let result;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        const startTicks = fields[19];
        if (startTicks && /^\d+$/.test(startTicks)) result = `linux:${startTicks}`;
      }
    } catch {
      result = undefined;
    }
  } else if (process.platform === 'win32') {
    try {
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const out = execFileSync(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      result = out || undefined;
    } catch {
      result = undefined;
    }
  } else {
    try {
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      result = out || undefined;
    } catch {
      result = undefined;
    }
  }
  if (pid === process.pid && result !== undefined) {
    cachedSelfPid = pid;
    cachedSelfStartTime = result;
  }
  return result;
}

function readSyncLockRecord(lockPath) {
  let st;
  try {
    st = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return 'missing';
    throw codedError('UNSAFE_FILE', `Unable to inspect writer lock: ${lockPath}`, err);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) {
    throw codedError('UNSAFE_FILE', `Refusing unsafe writer lock file: ${lockPath}`);
  }
  if (st.size === 0) return 'corrupt';
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return 'corrupt';
    const parsed = JSON.parse(raw);
    if (
      typeof parsed.pid === 'number'
      && Number.isInteger(parsed.pid)
      && parsed.pid > 0
      && typeof parsed.startTime === 'string'
      && parsed.startTime.length > 0
      && typeof parsed.instanceId === 'string'
      && parsed.instanceId.length > 0
      && typeof parsed.acquiredAt === 'string'
    ) {
      return parsed;
    }
  } catch {
    return 'corrupt';
  }
  return 'corrupt';
}

function writeAndLinkAtomic(targetPath, payload) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmpPath, targetPath);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EEXIST') return false;
    throw err;
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

function releaseSyncWriterLock(lockPath, owner) {
  try {
    const existing = readSyncLockRecord(lockPath);
    if (existing !== 'missing' && existing !== 'corrupt' && existing.instanceId === owner.instanceId && existing.pid === owner.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Best-effort cleanup
  }
}

function acquireSyncWriterLockCli(lockPath, dbPath, nowDate) {
  assertOsEndpointFreeSync(dbPath);
  const startTime = getProcessStartTime(process.pid);
  if (!startTime) {
    throw codedError('LOCK_INSPECT_FAILED', `Unable to verify current process start time for PID ${process.pid}`);
  }
  const record = {
    pid: process.pid,
    startTime,
    instanceId: randomUUID(),
    acquiredAt: nowDate.toISOString(),
  };
  const payload = `${JSON.stringify(record)}\n`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  if (writeAndLinkAtomic(lockPath, payload)) {
    try {
      assertOsEndpointFreeSync(dbPath);
    } catch (err) {
      releaseSyncWriterLock(lockPath, record);
      throw err;
    }
    return { release: () => releaseSyncWriterLock(lockPath, record) };
  }

  const existing = readSyncLockRecord(lockPath);
  if (existing === 'corrupt') {
    throw codedError('WRITER_LOCKED', `Refusing unverifiable or empty writer lock file: ${lockPath}`);
  }
  if (existing !== 'missing') {
    const alive = isPidAlive(existing.pid);
    const actualStart = alive ? getProcessStartTime(existing.pid) : undefined;
    if (alive && (!actualStart || actualStart === existing.startTime)) {
      throw codedError(
        'WRITER_LOCKED',
        `LatticeDb writer lock is held by PID ${existing.pid} (started ${existing.startTime}, acquired ${existing.acquiredAt})`,
      );
    }
    const stalePath = `${lockPath}.stale-${randomUUID()}`;
    try {
      fs.renameSync(lockPath, stalePath);
      fs.rmSync(stalePath, { force: true });
    } catch (err) {
      throw codedError('WRITER_LOCKED', `LatticeDb writer lock could not be reclaimed: ${lockPath}`, err);
    }
  }

  if (!writeAndLinkAtomic(lockPath, payload)) {
    throw codedError('WRITER_LOCKED', `LatticeDb writer lock is held concurrently: ${lockPath}`);
  }
  try {
    assertOsEndpointFreeSync(dbPath);
  } catch (err) {
    releaseSyncWriterLock(lockPath, record);
    throw err;
  }
  return { release: () => releaseSyncWriterLock(lockPath, record) };
}

function compareCollectionCli(label, expected, actual, differences) {
  const expById = new Map((expected ?? []).map((item) => [item.id, item]));
  const actById = new Map((actual ?? []).map((item) => [item.id, item]));
  for (const [id, exp] of expById.entries()) {
    const act = actById.get(id);
    if (!act) {
      differences.push(`${label}[${id}]: missing after export`);
      continue;
    }
    if (canonicalJson(exp) !== canonicalJson(act)) {
      differences.push(`${label}[${id}]: field mismatch after export`);
    }
  }
  for (const id of actById.keys()) {
    if (!expById.has(id)) {
      differences.push(`${label}[${id}]: unexpected extra record after export`);
    }
  }
}

function compareAuthoritativeSessionFieldsCli(expected, actual, differences) {
  const scalarFields = [
    'id',
    'key',
    'provider',
    'title',
    'cwd',
    'projectId',
    'agentId',
    'parentSessionId',
    'execution',
    'archivedAt',
    'configVersion',
    'connection',
    'activeAction',
    'outcome',
    'compactedAt',
    'error',
  ];
  for (const field of scalarFields) {
    if (expected[field] !== actual[field]) {
      differences.push(`legacy.managed.sessions[${expected.id}].${field}: expected ${JSON.stringify(expected[field])}, got ${JSON.stringify(actual[field])}`);
    }
  }
  for (const field of ['config', 'binding', 'context', 'recovery']) {
    if (canonicalJson(expected[field] ?? null) !== canonicalJson(actual[field] ?? null)) {
      differences.push(`legacy.managed.sessions[${expected.id}].${field}: canonical mismatch against authoritative SQLite session`);
    }
  }
}

function inspectLiveStateFenceCli(statePath) {
  if (!fs.existsSync(statePath)) return { exists: false, fenced: false };
  const rawBytes = fs.readFileSync(statePath);
  const sha256 = sha256Buffer(rawBytes);
  const parsed = parseJsonSafe(rawBytes.toString('utf8').replace(/^\uFEFF/, ''));
  const fenced = Boolean(
    parsed
    && typeof parsed.schemaVersion === 'number'
    && parsed.schemaVersion > LEGACY_ORCH_SCHEMA
    && parsed.agentsCutover?.authoritativeStore === 'sqlite',
  );
  const cutoverId = typeof parsed?.agentsCutover?.cutoverId === 'string' && parsed.agentsCutover.cutoverId.trim()
    ? parsed.agentsCutover.cutoverId.trim()
    : undefined;
  return { exists: true, fenced, ...(cutoverId ? { cutoverId } : {}), sha256 };
}

function isPlainObjectCli(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function doAgentsCutoverMarkersMatchCli(dbMarker, fileMarker) {
  if (!dbMarker || dbMarker.authoritative !== true) {
    return { match: false, reason: 'SQLite authority marker is missing or not authoritative.' };
  }
  if (!fileMarker || fileMarker.authoritative !== true) {
    return { match: false, reason: 'On-disk agents-sqlite-authority.json marker is missing or not authoritative.' };
  }
  if (dbMarker.cutoverAt !== fileMarker.cutoverAt) {
    return { match: false, reason: `SQLite cutoverAt (${dbMarker.cutoverAt}) does not match agents-sqlite-authority.json cutoverAt (${fileMarker.cutoverAt}).` };
  }
  if ((dbMarker.cutoverId || fileMarker.cutoverId) && dbMarker.cutoverId !== fileMarker.cutoverId) {
    return { match: false, reason: `SQLite cutoverId (${dbMarker.cutoverId ?? 'none'}) does not match agents-sqlite-authority.json cutoverId (${fileMarker.cutoverId ?? 'none'}).` };
  }
  if (!dbMarker.fencedStateSha256 || !fileMarker.fencedStateSha256) {
    return { match: false, reason: 'Authoritative cutover markers are missing required fencedStateSha256 identity.' };
  }
  if (dbMarker.fencedStateSha256 !== fileMarker.fencedStateSha256) {
    return { match: false, reason: `SQLite fencedStateSha256 (${dbMarker.fencedStateSha256}) does not match agents-sqlite-authority.json fencedStateSha256 (${fileMarker.fencedStateSha256}).` };
  }
  if (dbMarker.snapshotManifestSha256 !== fileMarker.snapshotManifestSha256) {
    return { match: false, reason: `SQLite snapshotManifestSha256 (${dbMarker.snapshotManifestSha256}) does not match agents-sqlite-authority.json snapshotManifestSha256 (${fileMarker.snapshotManifestSha256}).` };
  }
  return { match: true };
}

function parseAuthoritativeOrchestrationStateStrictCli(rawJson, context = 'live rollback export') {
  const fail = (detail) => {
    throw codedError(
      'CORRUPT_AUTHORITATIVE_STATE',
      `Corrupt or missing authoritative SQLite orchestration state (${context}): ${detail}. Refusing to fall back to lossy normalized projections; restore a verified pre-cutover snapshot or inspect the database via read-only diagnostic export (--out <file>).`,
    );
  };
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    fail('metadata["agents_store:orchestration_state"] is missing or empty');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    fail(`invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!isPlainObjectCli(parsed)) {
    fail('root payload must be a JSON object');
  }
  const managed = parsed.managed;
  if (!isPlainObjectCli(managed)) {
    fail('managed must be an object');
  }
  if (managed.version !== 1) {
    fail(`managed.version must be 1 (got ${String(managed.version)})`);
  }
  for (const key of ['sessions', 'actions', 'events', 'requests']) {
    if (!Array.isArray(managed[key])) {
      fail(`managed.${key} must be an array`);
    }
  }
  if (typeof managed.nextSeq !== 'number' || !Number.isSafeInteger(managed.nextSeq) || managed.nextSeq < 1) {
    fail(`managed.nextSeq must be a safe integer >= 1 (got ${String(managed.nextSeq)})`);
  }
  if (managed.cursors !== undefined && !isPlainObjectCli(managed.cursors)) {
    fail('managed.cursors must be a plain object when present');
  }
  for (let i = 0; i < managed.sessions.length; i += 1) {
    const sess = managed.sessions[i];
    if (
      !isPlainObjectCli(sess)
      || typeof sess.id !== 'string'
      || !sess.id.trim()
      || typeof sess.key !== 'string'
      || !sess.key.trim()
      || typeof sess.provider !== 'string'
      || !sess.provider.trim()
    ) {
      fail(`managed.sessions[${i}] is malformed (requires non-empty string id, key, and provider)`);
    }
  }
  for (const key of ['dispatches', 'roles', 'associations', 'links']) {
    if (!Array.isArray(parsed[key])) {
      fail(`${key} must be an array`);
    }
  }
  if (!isPlainObjectCli(parsed.attentionMarks)) {
    fail('attentionMarks must be a plain object');
  }
  if (!isPlainObjectCli(parsed.usage)) {
    fail('usage must be a plain object');
  }
  if (typeof parsed.relationsRev !== 'number' || !Number.isFinite(parsed.relationsRev)) {
    fail(`relationsRev must be a finite number (got ${String(parsed.relationsRev)})`);
  }
  if (typeof parsed.bootCount !== 'number' || !Number.isFinite(parsed.bootCount)) {
    fail(`bootCount must be a finite number (got ${String(parsed.bootCount)})`);
  }
  if (typeof parsed.updatedAt !== 'string' || !parsed.updatedAt.trim()) {
    fail('updatedAt must be a non-empty timestamp string');
  }
  return { ...parsed, schemaVersion: LEGACY_ORCH_SCHEMA };
}

function computePermittedExportSessionIdsCli(exportDoc, effectiveBase, authoritativeOrchState) {
  const withdrawn = readWithdrawnSessionIndexCli(exportDoc.metadata);
  const agentsById = new Map(exportDoc.agents.map((a) => [a.id, a]));
  const permittedIds = new Set();
  const representedAgentIds = new Set();
  const activeSessionAgentIds = new Set();
  const excludedOrphanAgentIds = new Set();
  const authoritativeSessionIds = authoritativeOrchState && effectiveBase ? new Set() : undefined;

  const allocate = (preferred, fallback) => {
    if (preferred && !permittedIds.has(preferred)) {
      permittedIds.add(preferred);
      return preferred;
    }
    if (fallback && !permittedIds.has(fallback)) {
      permittedIds.add(fallback);
      return fallback;
    }
    let idx = 2;
    while (permittedIds.has(`${fallback}-${idx}`)) idx += 1;
    const unique = `${fallback}-${idx}`;
    permittedIds.add(unique);
    return unique;
  };

  if (effectiveBase) {
    const rawManaged = effectiveBase.managed && typeof effectiveBase.managed === 'object' ? effectiveBase.managed : {};
    for (const s of (Array.isArray(rawManaged.sessions) ? rawManaged.sessions : [])) {
      if (!s || typeof s.id !== 'string' || !s.id || s.provider === 'cursor') continue;
      if (authoritativeOrchState) {
        if (!permittedIds.has(s.id)) {
          permittedIds.add(s.id);
          authoritativeSessionIds?.add(s.id);
          representedAgentIds.add(canonicalManagedAgentId(s.id));
          if (typeof s.agentId === 'string' && s.agentId.trim()) {
            representedAgentIds.add(s.agentId.trim());
          }
        }
      }
    }
  }

  for (const session of exportDoc.sessions) {
    if (isExecutionSessionWithdrawnCli(session, withdrawn)) continue;
    const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
      ? session.shadowMeta.legacySessionId.trim()
      : undefined;
    if (authoritativeSessionIds && (!rawLegacyId || !authoritativeSessionIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(session.agentId);
      continue;
    }
    activeSessionAgentIds.add(session.agentId);
    representedAgentIds.add(session.agentId);
    if (!agentsById.has(session.agentId)) continue;
    if (authoritativeOrchState && (permittedIds.has(rawLegacyId ?? '') || permittedIds.has(session.id))) {
      continue;
    }
    allocate(rawLegacyId ?? session.id, session.id);
  }

  for (const agent of exportDoc.agents) {
    if (authoritativeSessionIds || agent.id === 'agent_owner') continue;
    if (agent.status === 'tombstoned') continue;
    if (activeSessionAgentIds.has(agent.id)) continue;
    if (representedAgentIds.has(agent.id)) continue;
    if (withdrawn.canonicalAgentIds.has(agent.id) || excludedOrphanAgentIds.has(agent.id)) continue;
    allocate(agent.id, agent.id);
  }

  return { permittedIds, withdrawn, authoritativeSessionIds };
}

function verifyLegacyExportParityCli(exportDoc, effectiveBase, candidateDisk, authoritativeOrchState = false) {
  const differences = [];
  if (!candidateDisk || typeof candidateDisk !== 'object') {
    differences.push('legacy.state: root must be a JSON object');
    return differences;
  }
  if (candidateDisk.schemaVersion !== LEGACY_ORCH_SCHEMA) {
    differences.push(`legacy.state.schemaVersion: expected ${LEGACY_ORCH_SCHEMA}, got ${String(candidateDisk.schemaVersion)}`);
  }
  if ('agentsCutover' in candidateDisk && candidateDisk.agentsCutover !== undefined) {
    differences.push('legacy.state.agentsCutover: fence field must not remain after rollback export');
  }
  const managed = candidateDisk.managed;
  if (
    !managed
    || managed.version !== 1
    || !['sessions', 'actions', 'events', 'requests'].every((k) => Array.isArray(managed[k]))
    || typeof managed.nextSeq !== 'number'
    || !Number.isSafeInteger(managed.nextSeq)
    || managed.nextSeq < 1
  ) {
    differences.push('legacy.state.managed: invalid legacy ManagedState schema');
    return differences;
  }
  if (!Array.isArray(candidateDisk.dispatches)) {
    differences.push('legacy.state.dispatches: expected array');
  }
  const { permittedIds, withdrawn, authoritativeSessionIds } = computePermittedExportSessionIdsCli(
    exportDoc,
    effectiveBase,
    authoritativeOrchState,
  );
  const byId = new Map();
  for (const s of managed.sessions) {
    if (!s || typeof s.id !== 'string' || !s.id.trim()) {
      differences.push('legacy.managed.sessions: exported session has missing or invalid id');
      continue;
    }
    if (byId.has(s.id)) {
      differences.push(`legacy.managed.sessions[${s.id}]: duplicate session id in exported legacy state`);
      continue;
    }
    byId.set(s.id, s);
    if (!authoritativeSessionIds?.has(s.id) && (withdrawn.legacySessionIds.has(s.id) || withdrawn.executionSessionIds.has(s.id))) {
      differences.push(`legacy.managed.sessions[${s.id}]: withdrawn session must not appear in exported legacy state`);
      continue;
    }
    if (!permittedIds.has(s.id)) {
      differences.push(`legacy.managed.sessions[${s.id}]: unexpected extra session not in permitted SQLite set`);
    }
  }
  for (const expectedId of permittedIds) {
    if (!byId.has(expectedId)) {
      differences.push(`legacy.managed.sessions[${expectedId}]: missing permitted session in exported legacy state`);
    }
  }

  const activeSessionAgentIds = new Set();
  const excludedOrphanAgentIds = new Set();
  for (const s of managed.sessions) {
    if (!s || typeof s.id !== 'string' || !s.id) continue;
    activeSessionAgentIds.add(canonicalManagedAgentId(s.id));
    if (typeof s.agentId === 'string' && s.agentId.trim()) {
      activeSessionAgentIds.add(s.agentId.trim());
    }
  }
  for (const execSess of exportDoc.sessions) {
    if (isExecutionSessionWithdrawnCli(execSess, withdrawn)) continue;
    const rawLegacyId = typeof execSess.shadowMeta?.legacySessionId === 'string' && execSess.shadowMeta.legacySessionId.trim()
      ? execSess.shadowMeta.legacySessionId.trim()
      : undefined;
    if (authoritativeSessionIds && (!rawLegacyId || !authoritativeSessionIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(execSess.agentId);
      continue;
    }
    activeSessionAgentIds.add(execSess.agentId);
    const legacyId = rawLegacyId ?? execSess.id;
    const found = byId.get(legacyId) ?? byId.get(execSess.id);
    if (!found) {
      differences.push(`legacy.managed.sessions[${legacyId}]: missing projected legacy session`);
      continue;
    }
    if (rawLegacyId && (found.agentId?.trim() || canonicalManagedAgentId(legacyId)) !== execSess.agentId) {
      differences.push(`legacy.managed.sessions[${legacyId}]: agent identity mismatch`);
    }
    const cwdMatches = found.cwd === execSess.cwd || (found.cwd === '' && execSess.cwd === 'unknown');
    if (found.provider !== execSess.provider || !cwdMatches) {
      differences.push(`legacy.managed.sessions[${legacyId}]: provider/cwd mismatch`);
    }
  }
  for (const agent of exportDoc.agents) {
    if (
      authoritativeSessionIds || agent.id === 'agent_owner'
      || agent.status === 'tombstoned'
      || activeSessionAgentIds.has(agent.id)
      || withdrawn.canonicalAgentIds.has(agent.id)
      || excludedOrphanAgentIds.has(agent.id)
    ) continue;
    if (!byId.has(agent.id)) {
      differences.push(`legacy.managed.sessions[${agent.id}]: missing projected session-less agent`);
    }
  }

  const diskDoc = candidateDisk.latticeAgentsExport;
  if (!diskDoc || diskDoc.format !== AGENTS_EXPORT_FORMAT) {
    differences.push('legacy.state.latticeAgentsExport: missing or invalid export block');
  } else {
    compareCollectionCli('export.hosts', exportDoc.hosts, diskDoc.hosts, differences);
    compareCollectionCli('export.agents', exportDoc.agents, diskDoc.agents, differences);
    compareCollectionCli('export.sessions', exportDoc.sessions, diskDoc.sessions, differences);
    compareCollectionCli('export.aliases', exportDoc.aliases, diskDoc.aliases, differences);
    compareCollectionCli('export.metadata', exportDoc.metadata, diskDoc.metadata, differences);
    compareCollectionCli('export.legacyCursorRecords', exportDoc.legacyCursorRecords, diskDoc.legacyCursorRecords, differences);
  }

  if (effectiveBase) {
    const rawManaged = effectiveBase.managed && typeof effectiveBase.managed === 'object' ? effectiveBase.managed : {};
    const baseActions = Array.isArray(rawManaged.actions) ? rawManaged.actions : [];
    const baseRequests = Array.isArray(rawManaged.requests) ? rawManaged.requests : [];
    const baseNextSeq = typeof rawManaged.nextSeq === 'number' && Number.isSafeInteger(rawManaged.nextSeq) && rawManaged.nextSeq >= 1
      ? rawManaged.nextSeq
      : 1;
    if (canonicalJson(managed.actions) !== canonicalJson(baseActions)) {
      differences.push('legacy.managed.actions: mismatch against authoritative SQLite actions');
    }
    if (canonicalJson(managed.requests) !== canonicalJson(baseRequests)) {
      differences.push('legacy.managed.requests: mismatch against authoritative SQLite requests');
    }
    if (managed.nextSeq !== baseNextSeq) {
      differences.push(`legacy.managed.nextSeq: expected ${baseNextSeq}, got ${managed.nextSeq}`);
    }
    if (rawManaged.cursors !== undefined || managed.cursors !== undefined) {
      if (canonicalJson(managed.cursors ?? null) !== canonicalJson(rawManaged.cursors ?? null)) {
        differences.push('legacy.managed.cursors: mismatch against authoritative SQLite cursors');
      }
    }
    for (const s of (Array.isArray(rawManaged.sessions) ? rawManaged.sessions : [])) {
      if (!s || typeof s.id !== 'string' || s.provider === 'cursor') continue;
      if (!authoritativeOrchState && withdrawn.legacySessionIds.has(s.id)) continue;
      const exportedSess = byId.get(s.id);
      if (!exportedSess) {
        differences.push(`legacy.managed.sessions[${s.id}]: missing authoritative managed session`);
        continue;
      }
      if (authoritativeOrchState) {
        compareAuthoritativeSessionFieldsCli(s, exportedSess, differences);
      }
    }
    const baseBootCount = typeof effectiveBase.bootCount === 'number' && Number.isFinite(effectiveBase.bootCount) ? effectiveBase.bootCount : 0;
    if (candidateDisk.bootCount !== baseBootCount) {
      differences.push(`legacy.state.bootCount: expected ${baseBootCount}, got ${String(candidateDisk.bootCount)}`);
    }
    if (Array.isArray(effectiveBase.dispatches) && canonicalJson(candidateDisk.dispatches) !== canonicalJson(effectiveBase.dispatches)) {
      differences.push('legacy.state.dispatches: mismatch against authoritative dispatches');
    }
    if (Array.isArray(effectiveBase.roles) && canonicalJson(candidateDisk.roles) !== canonicalJson(effectiveBase.roles)) {
      differences.push('legacy.state.roles: mismatch against authoritative roles');
    }
    if (effectiveBase.attentionMarks && typeof effectiveBase.attentionMarks === 'object'
      && canonicalJson(candidateDisk.attentionMarks ?? {}) !== canonicalJson(effectiveBase.attentionMarks)) {
      differences.push('legacy.state.attentionMarks: mismatch against authoritative attentionMarks');
    }
    if (effectiveBase.usage && typeof effectiveBase.usage === 'object'
      && canonicalJson(candidateDisk.usage ?? {}) !== canonicalJson(effectiveBase.usage)) {
      differences.push('legacy.state.usage: mismatch against authoritative usage');
    }
    if (Array.isArray(effectiveBase.associations)
      && canonicalJson(candidateDisk.associations ?? []) !== canonicalJson(effectiveBase.associations)) {
      differences.push('legacy.state.associations: mismatch against authoritative associations');
    }
    if (Array.isArray(effectiveBase.links)
      && canonicalJson(candidateDisk.links ?? []) !== canonicalJson(effectiveBase.links)) {
      differences.push('legacy.state.links: mismatch against authoritative links');
    }
    const baseRelationsRev = typeof effectiveBase.relationsRev === 'number' && Number.isFinite(effectiveBase.relationsRev)
      ? effectiveBase.relationsRev
      : 0;
    if (candidateDisk.relationsRev !== baseRelationsRev) {
      differences.push(`legacy.state.relationsRev: expected ${baseRelationsRev}, got ${String(candidateDisk.relationsRev)}`);
    }
  }

  return differences;
}

/**
 * Lossless SQLite -> actual legacy `orchestration/state.json` (`ORCH_SCHEMA = 7`) export.
 * - Diagnostic export (`--out` NOT targeting live `orchestration/state.json`): strictly read-only,
 *   never mutating `orchestration/state.json` or authority markers.
 * - Live rollback export (targeting live `orchestration/state.json`): enforces exclusive writer custody,
 *   SQLite authority guard, O-5 fence integrity check, O-6 staged verify + backup restore on post-write failure,
 *   and atomic fail-closed authority clear.
 */
function verifyOptionalMigrationV7Cli(rawDb, userVersion, schemaMarker, liveRollback) {
  const hasMigrationsTable = rawDb
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1")
    .get()?.present === 1;
  const row7 = hasMigrationsTable
    ? rawDb.prepare('SELECT version, name, checksum FROM schema_migrations WHERE version = ?').get(MIGRATION_007_VERSION)
    : undefined;
  const hasDiffAnnotations = rawDb
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'diff_annotations' LIMIT 1")
    .get()?.present === 1;
  const diffCols = hasDiffAnnotations
    ? new Set(rawDb.prepare('PRAGMA table_info(diff_annotations)').all().map((c) => c.name))
    : new Set();
  const presentCols = MIGRATION_007_PROVENANCE_COLUMNS.filter((c) => diffCols.has(c));
  const missingCols = MIGRATION_007_PROVENANCE_COLUMNS.filter((c) => !diffCols.has(c));
  const hasIdx = rawDb
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1")
    .get(MIGRATION_007_PROVENANCE_INDEX)?.present === 1;

  if (row7) {
    if (row7.checksum !== MIGRATION_007_CHECKSUM) {
      throw codedError(
        'MIGRATION_FAILED',
        `Applied optional migration 7 (${row7.name}) failed checksum verification; refusing export and leaving orchestration/state.json untouched.`,
      );
    }
    if (userVersion < MIGRATION_007_VERSION) {
      throw codedError(
        'MIGRATION_FAILED',
        `Applied optional migration 7 exceeds SQLite PRAGMA user_version ${userVersion}; refusing export and leaving orchestration/state.json untouched.`,
      );
    }
    if (missingCols.length > 0) {
      throw codedError(
        'MIGRATION_RECOVERY_REQUIRED',
        `SQLite schema_migrations records version 7 but diff_annotations is missing provenance columns (${missingCols.join(', ')}); refusing export.`,
      );
    }
    return;
  }

  if (!liveRollback) return;

  if (presentCols.length > 0 || hasIdx) {
    throw codedError(
      'MIGRATION_RECOVERY_REQUIRED',
      `Uncommitted migration 7 DDL artifacts found without schema_migrations row 7; refusing live rollback export and leaving orchestration/state.json untouched.`,
    );
  }
  const featuresRow = rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_SQLITE_ONLY_FEATURES);
  const parsedFeatures = parseJsonSafe(featuresRow?.value);
  const persistedFeatures = Array.isArray(parsedFeatures)
    ? parsedFeatures.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];
  const markerFeatures = Array.isArray(schemaMarker?.sqliteOnlyFeatures)
    ? schemaMarker.sqliteOnlyFeatures.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];
  if (
    markerFeatures.includes('revision_annotation_provenance')
    || persistedFeatures.includes('revision_annotation_provenance')
  ) {
    throw codedError(
      'MIGRATION_RECOVERY_REQUIRED',
      'Feature "revision_annotation_provenance" is declared without committed migration 7 in schema_migrations; refusing live rollback export and leaving orchestration/state.json untouched.',
    );
  }
  const hasNonV7CustomFeature = persistedFeatures.some((f) => !KNOWN_NON_V7_FEATURES.has(f));
  if (
    schemaMarker
    && typeof schemaMarker.minReader === 'number'
    && schemaMarker.minReader > LATTICE_AUTHORITY_MIN_READER
    && schemaMarker.minReader <= LATTICE_SCHEMA_VERSION
    && userVersion < schemaMarker.minReader
    && !hasNonV7CustomFeature
  ) {
    throw codedError(
      'MIGRATION_RECOVERY_REQUIRED',
      `schema.json requires minReader ${schemaMarker.minReader} without committed migration ${schemaMarker.minReader}; refusing live rollback export and leaving orchestration/state.json untouched.`,
    );
  }
}

export function exportAgentsFromSqliteCli({
  dataDir,
  outputPath,
  now = () => new Date(),
  allowRegistryOnlyConversion = false,
  liveRollback: rollbackIntent = false,
  onRollbackBoundary,
  onAfterTargetWrite,
  onBeforeRestoreBackup,
}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('Missing required --data-dir <path>');
  }
  const nowDate = now();
  const resolvedDataDir = path.resolve(dataDir);
  const dbPath = path.join(resolvedDataDir, 'lattice', 'lattice.sqlite');
  if (!fs.existsSync(dbPath)) {
    throw codedError('CONFLICT', `Lattice SQLite database not found at ${dbPath}`);
  }

  const defaultStatePath = path.join(resolvedDataDir, 'orchestration', 'state.json');
  const requested = outputPath ? path.resolve(outputPath)
    : rollbackIntent === true ? defaultStatePath : path.join(resolvedDataDir, 'lattice', 'agents-export.json');
  const liveRollback = isLiveStateJsonTarget(resolvedDataDir, requested);
  checkExportDestination(resolvedDataDir, requested, liveRollback, rollbackIntent);
  const outPath = liveRollback ? defaultStatePath : requested;

  let lockHandle;
  let rawDb;
  try {
    if (liveRollback) {
      // Guard 2: Exclusive writer custody guard (acquire lattice.writer.lock + verify OS endpoint free).
      const lockPath = path.join(resolvedDataDir, 'lattice', WRITER_LOCK_FILE);
      lockHandle = acquireSyncWriterLockCli(lockPath, dbPath, nowDate);
      rawDb = new DatabaseSync(dbPath);
      rawDb.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    } else {
      rawDb = new DatabaseSync(dbPath, { readOnly: true });
      rawDb.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    }

    const userVersion = Number(rawDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    let schemaVersion = userVersion;
    const schemaMarkerPath = path.join(resolvedDataDir, 'lattice', 'schema.json');
    let schemaMarker;
    if (fs.existsSync(schemaMarkerPath)) {
      const marker = parseJsonSafe(fs.readFileSync(schemaMarkerPath, 'utf8').replace(/^\uFEFF/, ''));
      const validMarker = Boolean(
        marker
        && typeof marker === 'object'
        && !Array.isArray(marker)
        && marker.store === 'lattice'
        && typeof marker.version === 'number'
        && Number.isInteger(marker.version)
        && marker.version >= 1
        && typeof marker.minReader === 'number'
        && Number.isInteger(marker.minReader)
        && marker.minReader >= 1
        && marker.minReader <= marker.version,
      );
      if (liveRollback && !validMarker) {
        throw codedError(
          'CONFLICT',
          `On-disk data/lattice/schema.json is malformed or unreadable; refusing live rollback export and leaving orchestration/state.json untouched. Inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>.`,
        );
      }
      if (validMarker) {
        schemaMarker = marker;
        schemaVersion = Math.max(schemaVersion, marker.version);
        if (liveRollback && marker.minReader > LATTICE_SCHEMA_VERSION) {
          throw codedError('SCHEMA_TOO_NEW', `SQLite schema marker requires reader version ${marker.minReader}; refusing export.`);
        }
      }
    }
    if (liveRollback && userVersion > LATTICE_SCHEMA_VERSION) {
      throw codedError('SCHEMA_TOO_NEW', `SQLite user_version ${userVersion} exceeds supported version ${LATTICE_SCHEMA_VERSION}; refusing export.`);
    }

    const authorityMarkerPath = path.join(resolvedDataDir, 'lattice', AGENTS_SQLITE_AUTHORITY_FILE);
    const transitionMarkerPath = path.join(resolvedDataDir, 'lattice', 'agents-cutover-transition.json');
    const optionalTransitionMarkerPath = path.join(resolvedDataDir, 'lattice', OPTIONAL_MIGRATION_TRANSITION_FILE);
    let fileMarker;
    let fileMarkerUnreadable = false;
    if (fs.existsSync(authorityMarkerPath)) {
      fileMarker = parseJsonSafe(fs.readFileSync(authorityMarkerPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!validAuthorityMarker(fileMarker)) {
        fileMarkerUnreadable = true;
      }
    }

    if (liveRollback && fs.existsSync(optionalTransitionMarkerPath)) {
      throw codedError(
        'MIGRATION_RECOVERY_REQUIRED',
        `An interrupted optional migration transition record (data/lattice/${OPTIONAL_MIGRATION_TRANSITION_FILE}) is present; refusing live rollback export and leaving orchestration/state.json untouched. Start Lattice Aspect once to run guarded migration recovery, or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>.`,
      );
    }

    verifyOptionalMigrationV7Cli(rawDb, userVersion, schemaMarker, liveRollback);

    if (liveRollback) {
      // Guard 1: Authority & cutover-identity guard (Section 42 HOLD) — refuse CONFLICT BEFORE touching
      // state.json or writing any backup!
      if (fs.existsSync(transitionMarkerPath)) {
        throw codedError(
          'CONFLICT',
          `An interrupted agents cutover transition record (data/lattice/agents-cutover-transition.json) is present; refusing live rollback export and leaving orchestration/state.json untouched. Start Lattice Aspect once to run guarded cutover recovery, or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>.`,
        );
      }
      const recovered = recoverRollback(resolvedDataDir, rawDb, writeFileDurable);
      if (recovered) return { ...recovered, outputPath: outPath, liveRollback, authorityCleared: true, verifiedOnDisk: true,
        legacySessionsCount: recovered.legacyState.managed.sessions.length, counts: recovered.document.counts };
      const authRow = rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_AGENTS_SQLITE_AUTHORITATIVE);
      const authJsonRow = rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(META_AGENTS_SQLITE_AUTHORITY_JSON);
      const dbMarker = parseJsonSafe(authJsonRow?.value);
      const dbAuthoritative = authRow?.value === '1' && validAuthorityMarker(dbMarker) && dbMarker.authoritative === true;
      const liveFence = inspectLiveStateFenceCli(defaultStatePath);
      if (!dbAuthoritative) {
        const msg = fileMarker?.authoritative || liveFence.fenced
          ? 'SQLite metadata does not confirm authoritative persistent-agent state (uncertain or uninitialized SQLite store); refusing live rollback export so orchestration/state.json is not overwritten.'
          : 'SQLite is not the authoritative persistent-agent store for this data folder (orchestration/state.json is authoritative); refusing live rollback export so legacy sessions and operational state are not overwritten. Pass --out <separate-file> for a read-only diagnostic export.';
        throw codedError('CONFLICT', msg);
      }
      if (fileMarkerUnreadable) {
        throw codedError(
          'CONFLICT',
          `On-disk data/lattice/agents-sqlite-authority.json is unreadable; refusing live rollback export and leaving orchestration/state.json untouched. Inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>.`,
        );
      }
      const identityMatch = doAgentsCutoverMarkersMatchCli(dbMarker, fileMarker);
      if (!identityMatch.match) {
        const snapHint = fileMarker?.cutoverSnapshotPath ?? dbMarker?.cutoverSnapshotPath;
        throw codedError(
          'CONFLICT',
          `SQLite authority marker does not match data/lattice/agents-sqlite-authority.json (${identityMatch.reason ?? 'cutover identity mismatch'}); refusing live rollback export and leaving orchestration/state.json untouched. Restore a matching lattice.sqlite + agents-sqlite-authority.json set${snapHint ? ` from snapshot "${snapHint}"` : ''} or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>.`,
        );
      }

      // Guard 1b (Orion O-5 + Section 42 HOLD): Verify orchestration/state.json is still the cutover fence
      // matching DB's recorded fencedStateSha256 (and cutoverId when present) before replacing it.
      const snapHint = dbMarker?.cutoverSnapshotPath ?? fileMarker?.cutoverSnapshotPath;
      const o5Remediation = `Compare orchestration/state.json against${snapHint ? ` snapshot "${snapHint}" and` : ''} a read-only SQLite export (node scripts/export-agents-json.mjs --data-dir "${resolvedDataDir}" --out <path>) before reconciling.`;
      if (liveFence.exists) {
        if (!liveFence.fenced) {
          throw codedError(
            'CONFLICT',
            `orchestration/state.json is no longer the expected SQLite cutover fence (schemaVersion > 7 with agentsCutover.authoritativeStore === "sqlite"); refusing live rollback export so potentially modified legacy state is left untouched. ${o5Remediation}`,
          );
        }
        const expectedFenceSha = dbMarker?.fencedStateSha256;
        if (!expectedFenceSha || liveFence.sha256 !== expectedFenceSha) {
          throw codedError(
            'CONFLICT',
            `orchestration/state.json SHA-256 no longer matches the SQLite cutover marker's recorded fencedStateSha256; refusing live rollback export and leaving orchestration/state.json untouched. ${o5Remediation}`,
          );
        }
        if (liveFence.cutoverId && dbMarker?.cutoverId && liveFence.cutoverId !== dbMarker.cutoverId) {
          throw codedError(
            'CONFLICT',
            `orchestration/state.json agentsCutover.cutoverId (${liveFence.cutoverId}) does not match SQLite cutoverId (${dbMarker.cutoverId}); refusing live rollback export and leaving orchestration/state.json untouched. ${o5Remediation}`,
          );
        }
      }
    }

    const hostRows = rawDb.prepare('SELECT * FROM execution_hosts ORDER BY created_at ASC, id ASC').all();
    const hosts = hostRows.map((row) => ({
      id: row.id,
      name: row.name,
      transport: row.transport,
      endpoint: row.endpoint,
      status: row.status,
      capabilities: JSON.parse(row.capabilities_json),
      ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    const agentRows = rawDb.prepare('SELECT * FROM agents ORDER BY created_at ASC, id ASC').all();
    const agents = agentRows.map((row) => ({
      id: row.id,
      handle: row.handle,
      displayName: row.display_name,
      hue: row.hue,
      persona: row.persona,
      roleDefaults: JSON.parse(row.role_defaults_json),
      trustTier: row.trust_tier,
      preferredProvider: row.preferred_provider,
      ...(row.preferred_account_id ? { preferredAccountId: row.preferred_account_id } : {}),
      ...(row.preferred_host_id ? { preferredHostId: row.preferred_host_id } : {}),
      status: row.status,
      configVersion: row.config_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      ...(row.tombstoned_at ? { tombstonedAt: row.tombstoned_at } : {}),
    }));

    const metaRows = rawDb.prepare('SELECT key, value FROM metadata ORDER BY key ASC').all();
    const metadata = metaRows.map((row) => ({
      id: String(row.key),
      key: String(row.key),
      value: String(row.value),
    }));
    const metaByPrefix = (prefix) => {
      const map = new Map();
      for (const m of metadata) {
        if (m.key.startsWith(prefix)) map.set(m.key.slice(prefix.length), m.value);
      }
      return map;
    };
    const snapshotsBySessionId = metaByPrefix(SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX);
    const isolationsBySessionId = metaByPrefix(SESSION_ISOLATION_KEY_PREFIX);
    const releasesBySessionId = metaByPrefix(CUSTODY_RELEASE_KEY_PREFIX);
    const shadowMetaBySessionId = metaByPrefix(SHADOW_SESSION_META_PREFIX);

    const sessionRows = rawDb.prepare('SELECT * FROM execution_sessions ORDER BY created_at ASC, id ASC').all();
    const sessions = sessionRows.map((row) => {
      const identitySnapshot = parseJsonSafe(snapshotsBySessionId.get(row.id));
      const isolation = parseJsonSafe(isolationsBySessionId.get(row.id));
      const custodyRelease = parseJsonSafe(releasesBySessionId.get(row.id));
      const shadowMeta = parseJsonSafe(shadowMetaBySessionId.get(row.id));
      return {
        id: row.id,
        agentId: row.agent_id,
        ...(row.project_id ? { projectId: row.project_id } : {}),
        hostId: row.host_id,
        ...(row.worktree_id ? { worktreeId: row.worktree_id } : {}),
        cwd: row.cwd,
        provider: row.provider,
        ...(row.provider_session_id ? { providerSessionId: row.provider_session_id } : {}),
        mode: row.mode,
        access: row.access,
        fencingEpoch: row.fencing_epoch,
        custodyState: row.custody_state,
        state: row.state,
        ...(row.budget_cap_usd !== null ? { budgetCapUsd: row.budget_cap_usd } : {}),
        agentConfigVersion: row.agent_config_version,
        ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        contextScopeHash: row.context_scope_hash,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(row.ended_at ? { endedAt: row.ended_at } : {}),
        ...(identitySnapshot ? { identitySnapshot } : {}),
        ...(isolation ? { isolation } : {}),
        ...(custodyRelease ? { custodyRelease } : {}),
        ...(shadowMeta ? { shadowMeta } : {}),
      };
    });

    const sessionsByAgent = new Map();
    for (const s of sessions) {
      const list = sessionsByAgent.get(s.agentId) ?? [];
      list.push(s);
      sessionsByAgent.set(s.agentId, list);
    }
    const aliases = agents
      .map((agent) => {
        const agentSessions = sessionsByAgent.get(agent.id) ?? [];
        const legacySessionIds = new Set();
        const candidateMap = new Map();
        for (const s of agentSessions) {
          const meta = s.shadowMeta;
          const legacySessionId = typeof meta?.legacySessionId === 'string' && meta.legacySessionId.trim()
            ? meta.legacySessionId.trim()
            : undefined;
          const teamId = typeof meta?.teamId === 'string' && meta.teamId.trim() ? meta.teamId.trim() : undefined;
          const participantId = typeof meta?.participantId === 'string' && meta.participantId.trim()
            ? meta.participantId.trim()
            : undefined;
          if (legacySessionId) {
            legacySessionIds.add(legacySessionId);
            for (const cand of allCandidateAgentIdsForSession(legacySessionId, { teamId, participantId })) {
              if (!candidateMap.has(cand.id)) candidateMap.set(cand.id, cand);
            }
          }
          for (const cand of allCandidateAgentIdsForSession(s.id, { teamId, participantId })) {
            if (!candidateMap.has(cand.id)) candidateMap.set(cand.id, cand);
          }
        }
        return {
          id: agent.id,
          agentId: agent.id,
          handle: agent.handle,
          legacySessionIds: [...legacySessionIds].sort((a, b) => a.localeCompare(b)),
          candidateIds: [...candidateMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
        };
      })
      .sort((a, b) => a.agentId.localeCompare(b.agentId));

    const cursorRows = rawDb.prepare('SELECT * FROM legacy_cursor_records ORDER BY quarantined_at ASC, id ASC').all();
    const legacyCursorRecords = cursorRows.map((row) => ({
      id: row.id,
      sourceSessionId: row.source_session_id,
      providerLabel: 'Cursor (removed)',
      ...(row.title !== null ? { title: row.title } : {}),
      ...(row.cwd !== null ? { cwd: row.cwd } : {}),
      payload: parseJsonSafe(row.payload_json) ?? row.payload_json,
      quarantinedAt: row.quarantined_at,
    }));

    const exportedAt = nowDate.toISOString();
    const exportDoc = {
      format: AGENTS_EXPORT_FORMAT,
      version: AGENTS_EXPORT_VERSION,
      exportedAt,
      schemaVersion,
      counts: {
        agents: agents.length,
        sessions: sessions.length,
        hosts: hosts.length,
        aliases: aliases.length,
        metadata: metadata.length,
        legacyCursorRecords: legacyCursorRecords.length,
      },
      hosts,
      agents,
      sessions,
      aliases,
      metadata,
      legacyCursorRecords,
    };

    const storedOrchMeta = metadata.find((m) => m.key === META_AGENTS_ORCH_STATE_JSON);
    const isStoreInitialized = metadata.find((m) => m.key === 'agents_store:initialized')?.value === '1';
    let storedOrchState;
    if (liveRollback) {
      const requireFullState = !allowRegistryOnlyConversion || isStoreInitialized;
      if (storedOrchMeta !== undefined) {
        storedOrchState = parseAuthoritativeOrchestrationStateStrictCli(storedOrchMeta.value, `live rollback export for "${resolvedDataDir}"`);
      } else if (requireFullState) {
        storedOrchState = parseAuthoritativeOrchestrationStateStrictCli(undefined, `live rollback export for "${resolvedDataDir}"`);
      }
    } else if (storedOrchMeta !== undefined) {
      storedOrchState = parseAuthoritativeOrchestrationStateStrictCli(storedOrchMeta.value, `diagnostic export for "${resolvedDataDir}"`);
    }
    const hasAuthoritativeOrchState = Boolean(storedOrchState);
    const existingBase = hasAuthoritativeOrchState
      ? storedOrchState
      : readExistingLegacyStateBase(defaultStatePath);
    const legacyState = buildLegacyStateDocument(exportDoc, existingBase, {
      authoritativeOrchState: hasAuthoritativeOrchState,
    });

    const serialized = `${JSON.stringify(legacyState, null, 2)}\n`;
    const expectedSha256 = sha256Buffer(serialized);

    // Guard 3 (O-6 staged pre-write verification): stage to sibling temp file and verify SHA-256 + parity
    // BEFORE touching state.json or taking any backup.
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const stagedPath = `${outPath}.export-verify-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    let preBackup;
    try {
      writeFileDurable(stagedPath, serialized);
      const stagedBytes = fs.readFileSync(stagedPath);
      const stagedSha256 = sha256Buffer(stagedBytes);
      if (stagedSha256 !== expectedSha256) {
        throw codedError(
          'EXPORT_VERIFICATION_FAILED',
          `Staged agents export failed SHA-256 verification before target replacement: ${stagedPath}; orchestration/state.json untouched and SQLite authority retained.`,
        );
      }
      const preDiffs = verifyLegacyExportParityCli(
        exportDoc,
        existingBase,
        JSON.parse(stagedBytes.toString('utf8')),
        hasAuthoritativeOrchState,
      );
      if (preDiffs.length > 0) {
        throw codedError(
          'EXPORT_VERIFICATION_FAILED',
          `SQLite agents failed pre-write parity verification (${preDiffs.slice(0, 5).join('; ')}); target remains untouched.`,
        );
      }

      preBackup = writeVerifiedPreOverwriteBackup(outPath, nowDate);
      if (liveRollback) {
        onRollbackBoundary?.('backup');
        prepareRollback(resolvedDataDir, rawDb, preBackup, expectedSha256, writeFileDurable);
        onRollbackBoundary?.('prepared');
      }
      writeFileDurable(outPath, serialized, { backup: true });
      if (liveRollback) onRollbackBoundary?.('target');
    } finally {
      try { fs.rmSync(stagedPath, { force: true }); } catch { /* ignore */ }
    }

    const restorePreExportTarget = () => {
      if (!liveRollback) return { restored: true };
      try {
        if (preBackup) {
          if (!fs.existsSync(preBackup.backupPath)) {
            return { restored: false, restoreError: `Pre-export backup file is missing at "${preBackup.backupPath}"` };
          }
          const backupBytes = fs.readFileSync(preBackup.backupPath);
          if (sha256Buffer(backupBytes) !== preBackup.backupSha256) {
            return { restored: false, restoreError: `Pre-export backup failed SHA-256 verification at "${preBackup.backupPath}"` };
          }
          if (typeof onBeforeRestoreBackup === 'function') {
            onBeforeRestoreBackup(outPath, preBackup.backupPath);
          }
          writeFileDurable(outPath, backupBytes);
          const restoredBytes = fs.readFileSync(outPath);
          if (sha256Buffer(restoredBytes) !== preBackup.backupSha256) {
            return { restored: false, restoreError: `Restored "${outPath}" failed SHA-256 verification against "${preBackup.backupPath}"` };
          }
          return { restored: true };
        }
        if (typeof onBeforeRestoreBackup === 'function') {
          onBeforeRestoreBackup(outPath, undefined);
        }
        if (fs.existsSync(outPath)) {
          fs.rmSync(outPath, { force: true });
        }
        return fs.existsSync(outPath)
          ? { restored: false, restoreError: `Failed to remove unverified "${outPath}"` }
          : { restored: true };
      } catch (err) {
        return { restored: false, restoreError: err instanceof Error ? err.message : String(err) };
      }
    };

    // Guard 3 (post-write) + O-6 (restore pre-export fenced backup if post-write verify fails) +
    // Section 42 honest restore-failure reporting + Guard 4 (atomic authority clear ONLY AFTER disk verification).
    let diskSha256 = '';
    try {
      if (typeof onAfterTargetWrite === 'function') {
        onAfterTargetWrite(outPath);
      }

      const diskBytes = fs.readFileSync(outPath);
      diskSha256 = sha256Buffer(diskBytes);
      if (diskSha256 !== expectedSha256) {
        throw codedError(
          'EXPORT_VERIFICATION_FAILED',
          `Exported JSON failed SHA-256 verification on disk: ${outPath}`,
        );
      }

      let parsedDisk;
      try {
        parsedDisk = JSON.parse(diskBytes.toString('utf8'));
      } catch (parseErr) {
        throw codedError(
          'EXPORT_VERIFICATION_FAILED',
          `Exported JSON could not be parsed after write (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`,
        );
      }
      const postDiffs = verifyLegacyExportParityCli(exportDoc, existingBase, parsedDisk, hasAuthoritativeOrchState);
      if (postDiffs.length > 0) {
        throw codedError(
          'EXPORT_VERIFICATION_FAILED',
          `Exported JSON failed post-write parity verification (${postDiffs.slice(0, 5).join('; ')})`,
        );
      }
    } catch (verifyErr) {
      if (!liveRollback) {
        throw verifyErr;
      }
      const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      const verifyCode = verifyErr && typeof verifyErr === 'object' && typeof verifyErr.code === 'string'
        ? verifyErr.code
        : 'EXPORT_VERIFICATION_FAILED';
      const restoreOutcome = restorePreExportTarget();
      if (restoreOutcome.restored) {
        recoverRollback(resolvedDataDir, rawDb, writeFileDurable);
        throw codedError(
          verifyCode,
          `${verifyMsg}; restored fenced orchestration/state.json from backup${preBackup ? ` ("${preBackup.backupPath}")` : ''} and retained SQLite authority.`,
        );
      }
      const backupDetail = preBackup ? `pre-export backup "${preBackup.backupPath}"` : 'no pre-export backup was available';
      throw codedError(
        'EXPORT_VERIFICATION_FAILED',
        `UNRESOLVED RECOVERY REQUIRED: ${verifyMsg}; automatic restore of fenced orchestration/state.json FAILED (${restoreOutcome.restoreError ?? 'unknown error'}). SQLite authority remains intact; manually restore ${backupDetail} to "${outPath}" before restarting.`,
      );
    }

    let authorityCleared = false;
    if (liveRollback) {
      onRollbackBoundary?.('verified');
      commitRollback(resolvedDataDir, rawDb, exportedAt, diskSha256, LATTICE_AUTHORITY_MIN_READER, writeFileDurable, onRollbackBoundary);
      authorityCleared = true;
    }

    return {
      outputPath: outPath,
      sha256: diskSha256,
      ...(preBackup ? { backupPath: preBackup.backupPath, backupSha256: preBackup.backupSha256 } : {}),
      legacySessionsCount: legacyState.managed.sessions.length,
      counts: exportDoc.counts,
      verifiedOnDisk: true,
      liveRollback,
      authorityCleared,
      legacyState,
      document: exportDoc,
    };
  } finally {
    if (rawDb) {
      try { rawDb.close(); } catch { /* ignore */ }
    }
    if (lockHandle) {
      lockHandle.release();
    }
  }
}

function parseCliArgs(argv) {
  let dataDir;
  let outputPath;
  let liveRollbackFlag = false;
  let allowRegistryOnlyConversion = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && !dataDir && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg === '--out' && !outputPath && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      outputPath = argv[i + 1];
      i += 1;
    } else if (arg === '--live-rollback') {
      liveRollbackFlag = true;
    } else if (arg === '--allow-registry-only') {
      allowRegistryOnlyConversion = true;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      return { help: false, dataDir: undefined };
    }
  }
  return { help: false, dataDir, outputPath, liveRollbackFlag, allowRegistryOnlyConversion };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || !args.dataDir) {
    console.log('Usage: node scripts/export-agents-json.mjs --data-dir <data-dir> [--live-rollback | --out <output-state-json-path>]');
    process.exit(args.help ? 0 : 1);
  }
  try {
    if (args.liveRollbackFlag && args.outputPath && !isLiveStateJsonTarget(path.resolve(args.dataDir), path.resolve(args.outputPath))) {
      throw codedError('CONFLICT', '--live-rollback cannot be combined with an --out path outside orchestration/state.json');
    }
    const res = exportAgentsFromSqliteCli({
      dataDir: args.dataDir,
      outputPath: args.outputPath,
      liveRollback: args.liveRollbackFlag,
      allowRegistryOnlyConversion: args.allowRegistryOnlyConversion,
    });
    const backupNote = res.backupPath ? ` (backup: ${res.backupPath})` : '';
    console.log(
      `Exported ${res.counts.agents} agents, ${res.counts.sessions} sessions (${res.legacySessionsCount} legacy state.json sessions), ${res.counts.aliases} aliases, ${res.counts.metadata} metadata entries, ${res.counts.hosts} hosts, and ${res.counts.legacyCursorRecords} quarantined Cursor records to ${res.outputPath}${backupNote} (sha256: ${res.sha256}).`,
    );
  } catch (err) {
    console.error(`Lattice Aspect agents export failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

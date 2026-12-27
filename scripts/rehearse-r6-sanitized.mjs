// Authorized R6 sanitized v2 migration/export/rollback rehearsal (Section 37 R6, 2026-12-07).
//
//   node scripts/rehearse-r6-sanitized.mjs --source-dir <v2-data-dir> [--json]
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
//
// Hard safety guarantees:
// - Strictly read-only on `--source-dir`; refuses v1 data folders, Obsidian vaults, and ~/.claude / ~/.codex.
// - Strict 2-file allowlist ONLY: `orchestration/state.json` and `rooms/rooms.json`.
// - Never opens, reads, stats, descends into, or copies `page.key`, `*.key`, `*-key.json`, `secret*`,
//   `SecretStore*`, `auth*`, `oauth*`, `token*`, `credentials*`, `*.pem`, `*.p12`, `*.pfx`, `id_rsa*`,
//   `id_ed25519*`, `voice/`, `mcp/`, `attachments/`, or live `lattice/lattice.sqlite*`.
// - Deeply sanitizes allowlisted JSON before staging in a fresh isolated `C:\Temp\aos-r6-rehearsal-*` folder.
// - Exercises Stage 3B (`ensureAgentsSqliteCutover` -> SQLite save/load -> `refused-rollback` -> guarded
//   `scripts/export-agents-json.mjs` rollback -> reopened legacy-JSON parity + SHA-256) and Stage 4
//   (`SqliteRoomStorage` cutover -> reopen -> `refused-rollback` -> guarded `scripts/export-sqlite-rooms.mjs`
//   rollback -> reopened delivery-inclusive legacy-JSON parity + SHA-256).
// - Outputs ONLY aggregate counts (zero private payloads, paths, titles, or messages).
// - Removes the temporary rehearsal directory unconditionally in `finally`.
// - Zero network calls.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPORT_AGENTS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'export-agents-json.mjs');
const EXPORT_ROOMS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'export-sqlite-rooms.mjs');

const LEGACY_ORCH_SCHEMA = 7;
const LEGACY_ROOM_SCHEMA = 2;

const ALLOWED_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local', 'cursor']);

const SECRET_KEY_EXACT = new Set([
  'apikey',
  'api_key',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'idtoken',
  'id_token',
  'secret',
  'clientsecret',
  'client_secret',
  'password',
  'passwd',
  'passphrase',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'set-cookie',
  'env',
  'headers',
  'credentials',
  'credential',
  'privatekey',
  'private_key',
  'auth',
  'oauth',
  'sessiontoken',
  'approvaltoken',
  'pagekey',
  'page_key',
  'signingkey',
  'signing_key',
]);

const SECRET_KEY_SUBSTRINGS = [
  'secret',
  'token',
  'password',
  'passwd',
  'passphrase',
  'apikey',
  'api_key',
  'credential',
  'privatekey',
  'private_key',
  'bearer',
  'cookie',
  'authorization',
  'oauth',
];

const FREE_TEXT_KEYS = new Set([
  'text',
  'title',
  'prompt',
  'instructions',
  'summary',
  'content',
  'note',
  'notes',
  'error',
  'body',
  'detail',
  'details',
  'reason',
  'description',
  'persona',
  'systemprompt',
  'system_prompt',
  'label',
  'name',
  'message',
  'command',
  'output',
  'stdout',
  'stderr',
  'snippet',
  'excerpt',
  'preview',
  'caption',
  'filename',
  'displayname',
  'display_name',
  'topic',
  'goal',
  'objective',
  'handle',
]);

const PATH_KEYS = new Set([
  'cwd',
  'workroot',
  'rootpath',
  'reporoot',
  'path',
  'filepath',
  'dir',
  'directory',
  'folder',
  'basepath',
  'vaultpath',
  'worktreepath',
  'sourcepath',
  'targetpath',
  'repotop',
  'rel',
]);

const SECRET_VALUE_RE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pou]_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})/i;
const USER_PATH_VALUE_RE = /(?:[A-Za-z]:\\Users\\[^\\/\s]+|\/Users\/[^/\s]+|\/home\/[^/\s]+)/i;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // non-existent path: compare normalized resolved path
  }
  const stripped = process.platform === 'win32' ? real.replace(/^\\\\\?\\/, '').toLowerCase() : real;
  return stripped.replace(/[\\/]+$/, '');
}

function isSameOrInside(candidate, forbiddenRoot) {
  const c = normalizePathForCompare(candidate);
  const f = normalizePathForCompare(forbiddenRoot);
  if (!f) return false;
  if (c === f) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return c.startsWith(`${f}${sep}`);
}

/**
 * Enforces Section 37 R6 source-directory safety boundaries BEFORE any directory listing or read.
 * Refuses v1 data folders, Obsidian vaults, ~/.claude, ~/.codex, ~/.agentic-os, ~/.ssh, and repo data/.
 */
export function assertAllowedSourceDir(sourceDir, env = process.env) {
  if (!sourceDir || typeof sourceDir !== 'string' || !sourceDir.trim()) {
    throw new Error('R6 rehearsal requires --source-dir <path>.');
  }
  const resolved = path.resolve(sourceDir);
  const normForward = normalizePathForCompare(resolved).replace(/\\/g, '/');

  const home = os.homedir();
  const forbiddenRoots = [
    path.join(REPO_ROOT, 'data'),
    path.join(home, '.claude'),
    path.join(home, '.codex'),
    path.join(home, '.agentic-os'),
    path.join(home, '.ssh'),
  ];
  if (env.AGENTIC_OS_VAULT?.trim()) {
    forbiddenRoots.push(path.resolve(env.AGENTIC_OS_VAULT.trim()));
  }

  for (const root of forbiddenRoots) {
    if (isSameOrInside(resolved, root)) {
      throw new Error('Refusing forbidden source directory (protected v1/vault/provider/home folder).');
    }
  }

  // Structural refusal for canonical v1 data folder or vault directories (independent of host env).
  if (/(?:^|\/)agentic-os\/data(?:\/|$)/i.test(normForward)) {
    throw new Error('Refusing v1 Agentic-OS/data source directory (R6 authorizes v2 data only).');
  }
  if (/(?:^|\/)robin-context(?:\/|$)/i.test(normForward)) {
    throw new Error('Refusing vault source directory (R6 never reads vaults).');
  }

  // Check directory exists without opening any files inside it.
  let entries;
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    throw new Error('Source directory does not exist or cannot be listed.');
  }

  const entryNames = new Set(entries.map((e) => e.name.toLowerCase()));
  if (entryNames.has('.obsidian') || entryNames.has('00 - start here')) {
    throw new Error('Refusing Obsidian vault source directory (R6 never reads vaults).');
  }

  return { resolved, topEntries: entries };
}

/**
 * Deterministic length-preserving synthetic text replacement using safe ASCII `[a-z0-9-]` chars.
 * Starts with `s` so handles/titles remain valid identifiers under `AgentHandleSchema`.
 */
export function syntheticText(original, seed = 'text') {
  if (typeof original !== 'string' || original.length === 0) return '';
  const digest = sha256Hex(`${seed}:${original}`);
  const len = original.length;
  if (len <= 2) return `s${digest.slice(0, len - 1)}`;
  const prefix = `syn-${digest.slice(0, 8)}`;
  if (len <= prefix.length) {
    return `s${digest.slice(0, len - 1)}`;
  }
  const restLen = len - prefix.length - 1;
  const repeat = digest.repeat(Math.ceil(restLen / digest.length)).slice(0, restLen);
  return `${prefix}-${repeat}`;
}

export function syntheticPath(original, seed = 'path') {
  if (typeof original !== 'string' || original.length === 0) return '';
  const digest = sha256Hex(`${seed}:${original}`).slice(0, 12);
  return `S:/syn/${digest}`;
}

function isSecretKeyName(key) {
  const lower = key.toLowerCase();
  if (SECRET_KEY_EXACT.has(lower)) return true;
  if (lower === 'key') return true;
  for (const sub of SECRET_KEY_SUBSTRINGS) {
    if (lower.includes(sub)) return true;
  }
  return false;
}

function isStructuralRoomEntity(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  // StoredRoom (`id`, `version`, `participants`)
  if (typeof obj.id === 'string' && Array.isArray(obj.participants) && typeof obj.title === 'string') return true;
  // StoredTeam (`id`, `roomId`, `participants`)
  if (typeof obj.id === 'string' && typeof obj.roomId === 'string' && Array.isArray(obj.participants)) return true;
  // RoomDelivery (`id`, `roomId`, `messageSeq`, `participantId`)
  if (typeof obj.id === 'string' && typeof obj.roomId === 'string' && typeof obj.messageSeq === 'number' && typeof obj.participantId === 'string') return true;
  // RoomMessage (`roomId`, `seq`, `author`)
  if (typeof obj.roomId === 'string' && typeof obj.seq === 'number' && typeof obj.author === 'string') return true;
  // TeamTask (`id`, `teamId`, `title`)
  if (typeof obj.id === 'string' && typeof obj.teamId === 'string' && typeof obj.title === 'string') return true;
  return false;
}

function isStructuralManagedSession(obj) {
  return (
    obj !== null
    && typeof obj === 'object'
    && !Array.isArray(obj)
    && typeof obj.id === 'string'
    && typeof obj.provider === 'string'
    && ALLOWED_PROVIDERS.has(obj.provider)
  );
}

function sanitizeValue(value, fieldPath, parentObj) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;

  if (typeof value === 'string') {
    if (SECRET_VALUE_RE.test(value) || USER_PATH_VALUE_RE.test(value)) {
      return syntheticText(value, `scrub:${fieldPath}`);
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeValue(item, `${fieldPath}[${idx}]`, undefined));
  }

  if (typeof value === 'object') {
    const out = {};
    const isManagedSessionObj = isStructuralManagedSession(value);

    for (const [k, v] of Object.entries(value)) {
      const lower = k.toLowerCase();

      // Special structural case: ManagedSession.key, Room/Team/Message/Delivery/Task idempotency `key`.
      // Always re-synthesized (never preserving raw values) while stripping any non-structural `key` property.
      if (lower === 'key' && typeof v === 'string') {
        if (isManagedSessionObj) {
          const prefix = v.startsWith('managed:') ? 'managed:' : '';
          out[k] = `${prefix}${value.provider}:${value.id}`;
          continue;
        }
        if (isStructuralRoomEntity(value)) {
          out[k] = `syn-key-${sha256Hex(`${fieldPath}.key:${v}`).slice(0, 16)}`;
          continue;
        }
        continue;
      }

      // Structural session/idempotency keys (not secrets): keep safe IDs unless secret-shaped.
      if (lower === 'idempotencykey' || lower === 'sessionkey' || lower === 'worktreekey' || lower === 'teamkey') {
        if (typeof v === 'string') {
          out[k] = SECRET_VALUE_RE.test(v) ? syntheticText(v, `${fieldPath}.${k}`) : v;
        }
        continue;
      }

      // Drop every secret-like key unconditionally.
      if (isSecretKeyName(k)) {
        continue;
      }

      // Never copy raw context attachments / free-form refs text.
      if (lower === 'attachments' && Array.isArray(v)) {
        out[k] = [];
        continue;
      }

      // Sanitize domain allowlists to reserved `.invalid` synthetic domains.
      if (lower === 'domains' && Array.isArray(v)) {
        out[k] = v.map((d, idx) =>
          typeof d === 'string' ? `syn-${sha256Hex(`${fieldPath}.domains[${idx}]:${d}`).slice(0, 8)}.example.invalid` : d,
        );
        continue;
      }

      // Sanitize MCP server names to valid synthetic identifiers.
      if ((lower === 'mcp' || lower === 'mcpread') && Array.isArray(v)) {
        out[k] = v.map((m, idx) => {
          if (typeof m !== 'string') return m;
          if (m === '*') return '*';
          return `syn-mcp-${sha256Hex(`${fieldPath}.${lower}[${idx}]:${m}`).slice(0, 8)}`;
        });
        continue;
      }

      // Sanitize branch names.
      if (lower === 'branch' && typeof v === 'string') {
        out[k] = `syn-branch-${sha256Hex(`${fieldPath}.branch:${v}`).slice(0, 8)}`;
        continue;
      }

      // Sanitize path fields.
      if (PATH_KEYS.has(lower) && typeof v === 'string') {
        out[k] = syntheticPath(v, `${fieldPath}.${k}`);
        continue;
      }

      // Sanitize free-form text fields (length-preserving deterministic synthetic text).
      if (FREE_TEXT_KEYS.has(lower) && typeof v === 'string') {
        if (lower === 'handle') {
          out[k] = `s-${sha256Hex(`${fieldPath}.handle:${v}`).slice(0, 12)}`;
        } else {
          out[k] = syntheticText(v, `${fieldPath}.${k}`);
        }
        continue;
      }

      // Sanitize string arrays of args/refs if present.
      if (lower === 'args' && Array.isArray(v)) {
        out[k] = v.map((a, idx) => (typeof a === 'string' ? syntheticText(a, `${fieldPath}.args[${idx}]`) : a));
        continue;
      }

      out[k] = sanitizeValue(v, `${fieldPath}.${k}`, value);
    }

    // Preserve parent reference only as structural marker if unused.
    void parentObj;
    return out;
  }

  return value;
}

/**
 * Validates and deeply sanitizes `orchestration/state.json` before rehearsal.
 * Aborts cleanly if invalid JSON, wrong shape, or already fenced for SQLite cutover.
 */
export function sanitizeOrchestrationState(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('orchestration/state.json is invalid JSON; aborting R6 rehearsal.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('orchestration/state.json must be a JSON object; aborting R6 rehearsal.');
  }
  const version = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 0;
  if (version > LEGACY_ORCH_SCHEMA || (parsed.agentsCutover && parsed.agentsCutover.authoritativeStore === 'sqlite')) {
    throw new Error('orchestration/state.json is fenced or newer than supported legacy schema; aborting R6 rehearsal.');
  }
  if (parsed.managed !== undefined && (typeof parsed.managed !== 'object' || parsed.managed === null || Array.isArray(parsed.managed))) {
    throw new Error('orchestration/state.json has malformed managed block; aborting R6 rehearsal.');
  }

  const sanitized = sanitizeValue(parsed, 'orch', undefined);
  // Strip any embedded latticeAgentsExport / cutover blocks so rehearsal tests a clean legacy JSON source.
  delete sanitized.latticeAgentsExport;
  delete sanitized.agentsCutover;

  // Ensure every managed session has a valid cwd and structural fields.
  // Because R6 strictly excludes the private `orchestration/managed-history/` journal & payload blobs,
  // reset event-journal cursors (`nextSeq = 1`, `events = []`) and strip external `contextRef` / `payloadRef` /
  // `dispatchRef` pointers while preserving all sessions, actions, requests, and dispatches.
  if (sanitized.managed && typeof sanitized.managed === 'object') {
    sanitized.managed.nextSeq = 1;
    sanitized.managed.events = [];
    delete sanitized.managed.cursors;
    if (Array.isArray(sanitized.managed.sessions)) {
      for (const s of sanitized.managed.sessions) {
        if (s && typeof s === 'object') {
          delete s.contextRef;
          if (!s.cwd) s.cwd = syntheticPath(String(s.id ?? 'session'), 'orch.fallbackCwd');
          if (s.binding && typeof s.binding === 'object' && typeof s.binding.nativeId === 'string') {
            s.binding.nativeId = `syn-native-${sha256Hex(`native:${s.binding.nativeId}`).slice(0, 12)}`;
          }
        }
      }
    }
    if (Array.isArray(sanitized.managed.actions)) {
      for (const a of sanitized.managed.actions) {
        if (a && typeof a === 'object') {
          delete a.payloadRef;
        }
      }
    }
  }
  if (Array.isArray(sanitized.dispatches)) {
    for (const d of sanitized.dispatches) {
      if (d && typeof d === 'object') {
        delete d.dispatchRef;
      }
    }
  }
  return sanitized;
}

/**
 * Validates and deeply sanitizes `rooms/rooms.json` before rehearsal.
 * Aborts cleanly if invalid JSON, wrong shape, or already a SQLite sentinel.
 */
export function sanitizeRoomsState(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('rooms/rooms.json is invalid JSON; aborting R6 rehearsal.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('rooms/rooms.json must be a JSON object; aborting R6 rehearsal.');
  }
  const version = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 0;
  if (parsed.sqliteAuthoritative === true || version > LEGACY_ROOM_SCHEMA) {
    throw new Error('rooms/rooms.json is a SQLite sentinel or newer than supported legacy schema; aborting R6 rehearsal.');
  }
  if (parsed.rooms !== undefined && !Array.isArray(parsed.rooms)) {
    throw new Error('rooms/rooms.json has malformed rooms array; aborting R6 rehearsal.');
  }
  return sanitizeValue(parsed, 'rooms', undefined);
}

/**
 * Reads ONLY allowlisted `orchestration/state.json` and `rooms/rooms.json` from `sourceDir`.
 * Never opens, reads, stats, descends into, or copies any excluded file or directory.
 */
export function readAllowlistedSourceFiles(sourceDir, env = process.env) {
  const { resolved, topEntries } = assertAllowedSourceDir(sourceDir, env);
  let excludedFileCount = 0;
  let orchestrationRaw;
  let roomsRaw;

  for (const entry of topEntries) {
    if (entry.isSymbolicLink()) {
      excludedFileCount += 1;
      continue;
    }
    if (entry.isDirectory() && entry.name === 'orchestration') {
      const orchDir = path.join(resolved, 'orchestration');
      const orchEntries = fs.readdirSync(orchDir, { withFileTypes: true });
      for (const child of orchEntries) {
        if (child.name === 'state.json' && child.isFile() && !child.isSymbolicLink()) {
          orchestrationRaw = fs.readFileSync(path.join(orchDir, 'state.json'), 'utf8');
        } else {
          excludedFileCount += 1;
        }
      }
      continue;
    }
    if (entry.isDirectory() && entry.name === 'rooms') {
      const roomsDir = path.join(resolved, 'rooms');
      const roomsEntries = fs.readdirSync(roomsDir, { withFileTypes: true });
      for (const child of roomsEntries) {
        if (child.name === 'rooms.json' && child.isFile() && !child.isSymbolicLink()) {
          roomsRaw = fs.readFileSync(path.join(roomsDir, 'rooms.json'), 'utf8');
        } else {
          excludedFileCount += 1;
        }
      }
      continue;
    }
    // Every other top-level file or directory (`page.key`, `SecretStore`, `voice/`, `mcp/`, `attachments/`, `lattice/`, etc.)
    // is excluded by name alone without opening, stat-ing, descending into, or copying it.
    excludedFileCount += 1;
  }

  return {
    excludedFileCount,
    orchestrationRaw,
    roomsRaw,
    sourcePresent: {
      orchestrationState: orchestrationRaw !== undefined,
      roomsState: roomsRaw !== undefined,
    },
  };
}

async function loadTsModule(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  const { tsImport } = await import('tsx/esm/api');
  return await tsImport(pathToFileURL(full).href, import.meta.url);
}

function removeDirWithRetries(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return true;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return true;
    } catch {
      // retry briefly for Windows file-handle release
    }
    const deadline = Date.now() + 80 * (attempt + 1);
    while (Date.now() < deadline) {
      // bounded sync backoff
    }
  }
  return !fs.existsSync(dirPath);
}

function makeRehearsalTempDir(baseDir) {
  const root = baseDir ?? (process.platform === 'win32' ? 'C:\\Temp' : os.tmpdir());
  fs.mkdirSync(root, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const rand = randomBytes(4).toString('hex');
  const dir = path.join(root, `aos-r6-rehearsal-${stamp}-${rand}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function countCandidateDuplicatesFromSessions(sessions) {
  if (!Array.isArray(sessions)) return 0;
  const groups = new Map();
  for (const s of sessions) {
    if (!s || typeof s !== 'object' || s.archivedAt || s.provider === 'cursor') continue;
    const key = `${String(s.provider ?? '')}::${String(s.projectId ?? '')}::${String(s.title ?? '').trim().toLowerCase()}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  let dupGroups = 0;
  for (const count of groups.values()) {
    if (count > 1) dupGroups += 1;
  }
  return dupGroups;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * Executes the full Section 37 R6 isolated sanitized rehearsal for Stage 3B and Stage 4.
 * Always removes its temporary directory in `finally` and returns ONLY aggregate counts.
 */
export async function runR6SanitizedRehearsal(options) {
  const {
    sourceDir,
    tempBaseDir,
    env = process.env,
    onSanitizedPrepared,
  } = options;

  const read = readAllowlistedSourceFiles(sourceDir, env);
  const sanitizedOrch = read.orchestrationRaw !== undefined ? sanitizeOrchestrationState(read.orchestrationRaw) : undefined;
  const sanitizedRooms = read.roomsRaw !== undefined ? sanitizeRoomsState(read.roomsRaw) : undefined;

  if (!sanitizedOrch && !sanitizedRooms) {
    return {
      ok: true,
      sourcePresent: read.sourcePresent,
      excludedFileCount: read.excludedFileCount,
      agentsCount: 0,
      sessionsCount: 0,
      candidateDuplicatesCount: 0,
      roomsCount: 0,
      messagesCount: 0,
      teamsCount: 0,
      tasksCount: 0,
      deliveriesCount: 0,
      stage3bCutoverAndRollbackParityOk: false,
      stage4CutoverAndRollbackParityOk: false,
      sha256Verified: false,
    };
  }

  const tempDir = makeRehearsalTempDir(tempBaseDir);
  let openDb;
  let stage3bCutoverAndRollbackParityOk = false;
  let stage4CutoverAndRollbackParityOk = false;
  let stage3bShaVerified = !sanitizedOrch;
  let stage4ShaVerified = !sanitizedRooms;

  let agentsCount = 0;
  let sessionsCount = 0;
  let candidateDuplicatesCount = 0;
  let roomsCount = 0;
  let messagesCount = 0;
  let teamsCount = 0;
  let tasksCount = 0;
  let deliveriesCount = 0;

  try {
    if (sanitizedOrch) {
      fs.mkdirSync(path.join(tempDir, 'orchestration'), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, 'orchestration', 'state.json'),
        `${JSON.stringify(sanitizedOrch, null, 2)}\n`,
        'utf8',
      );
    }
    if (sanitizedRooms) {
      fs.mkdirSync(path.join(tempDir, 'rooms'), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, 'rooms', 'rooms.json'),
        `${JSON.stringify(sanitizedRooms, null, 2)}\n`,
        'utf8',
      );
    }

    if (typeof onSanitizedPrepared === 'function') {
      onSanitizedPrepared(tempDir);
    }

    const { LatticeDb } = await loadTsModule('server/db/lattice-db.ts');

    // --- Stage 3B Rehearsal (Agents/Sessions SQLite cutover -> save/load -> refused-rollback -> CLI rollback -> parity) ---
    if (sanitizedOrch) {
      const { OrchestrationStore } = await loadTsModule('server/orchestration/store.ts');
      const {
        ensureAgentsSqliteCutover,
        isAgentsSqliteAuthoritativeDb,
        loadOrchestrationStateFromSqlite,
        saveOrchestrationStateToSqlite,
      } = await loadTsModule('server/agents/managed/sqlite-store.ts');
      const { AgentRegistry } = await loadTsModule('server/agents/registry.ts');

      const baselineSessions = Array.isArray(sanitizedOrch.managed?.sessions) ? sanitizedOrch.managed.sessions : [];
      candidateDuplicatesCount = countCandidateDuplicatesFromSessions(baselineSessions);

      // 1. Cutover into isolated SQLite via production helper.
      openDb = LatticeDb.open(tempDir);
      const cutoverRes = ensureAgentsSqliteCutover(tempDir, openDb, sanitizedOrch);
      if (!cutoverRes.cutoverExecuted || !isAgentsSqliteAuthoritativeDb(openDb)) {
        throw new Error('Stage 3B rehearsal: ensureAgentsSqliteCutover did not establish SQLite authority.');
      }

      // 2. Authoritative SQLite save/load round-trip.
      saveOrchestrationStateToSqlite(openDb, sanitizedOrch);
      const reloadedFromSqlite = loadOrchestrationStateFromSqlite(openDb);
      const registry = new AgentRegistry(openDb);
      agentsCount = registry.listAgents().length;
      const execCountRow = openDb.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get();
      sessionsCount = Number(execCountRow?.c ?? 0);

      const expectedNonCursorIds = baselineSessions
        .filter((s) => s && typeof s.id === 'string' && s.provider !== 'cursor')
        .map((s) => s.id)
        .sort();
      const reloadedSessionIds = reloadedFromSqlite.managed.sessions
        .filter((s) => s.provider !== 'cursor')
        .map((s) => s.id)
        .sort();
      if (canonicalJson(expectedNonCursorIds) !== canonicalJson(reloadedSessionIds)) {
        throw new Error('Stage 3B rehearsal: SQLite authoritative reload session IDs diverged from sanitized baseline.');
      }

      openDb.close();
      openDb = undefined;

      // 3. Reopen OFF -> MUST enter refused-rollback read-only mode.
      const refusedStore = new OrchestrationStore(tempDir, undefined, { agentsSqliteEnabled: false });
      const refusedSummary = refusedStore.getAuthoritySummary();
      if (refusedSummary.authoritativeStore !== 'refused-rollback' || !refusedStore.readOnly) {
        throw new Error(`Stage 3B rehearsal: expected refused-rollback when OFF, got ${refusedSummary.authoritativeStore}.`);
      }

      // 4. Execute guarded CLI rollback (`scripts/export-agents-json.mjs --live-rollback --data-dir <tempDir>`).
      const cliStdout = execFileSync(
        process.execPath,
        [EXPORT_AGENTS_SCRIPT, '--live-rollback', '--data-dir', tempDir],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
      );
      const shaMatch = cliStdout.match(/\(sha256:\s*([a-f0-9]{64})\)/i);
      const exportedPath = path.join(tempDir, 'orchestration', 'state.json');
      const diskSha = sha256Hex(fs.readFileSync(exportedPath));
      const markerPath = path.join(tempDir, 'lattice', 'agents-sqlite-authority.json');
      const marker = fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, 'utf8')) : undefined;
      if (!shaMatch || shaMatch[1] !== diskSha || marker?.authoritative !== false || marker?.exportedJsonSha256 !== diskSha) {
        throw new Error('Stage 3B rehearsal: export-agents-json.mjs failed SHA-256 or authorityCleared check.');
      }
      stage3bShaVerified = true;

      // 5. Reopen OFF as writable legacy-json and verify full parity.
      const reopenedJsonStore = new OrchestrationStore(tempDir, undefined, { agentsSqliteEnabled: false });
      if (reopenedJsonStore.getAuthoritySummary().authoritativeStore !== 'legacy-json' || reopenedJsonStore.readOnly) {
        throw new Error(
          `Stage 3B rehearsal: reopened legacy-json store did not return to writable legacy-json authority (${reopenedJsonStore.getAuthoritySummary().authoritativeStore}, readOnly=${String(reopenedJsonStore.readOnly)}, reason=${reopenedJsonStore.readOnlyReason ?? 'none'}).`,
        );
      }
      const reopenedNonCursorIds = reopenedJsonStore.state.managed.sessions
        .filter((s) => s.provider !== 'cursor')
        .map((s) => s.id)
        .sort();
      const baseActions = Array.isArray(sanitizedOrch.managed?.actions) ? sanitizedOrch.managed.actions : [];
      const baseRequests = Array.isArray(sanitizedOrch.managed?.requests) ? sanitizedOrch.managed.requests : [];
      const parityOk =
        canonicalJson(expectedNonCursorIds) === canonicalJson(reopenedNonCursorIds)
        && canonicalJson(baseActions) === canonicalJson(reopenedJsonStore.state.managed.actions)
        && canonicalJson(baseRequests) === canonicalJson(reopenedJsonStore.state.managed.requests);
      if (!parityOk) {
        throw new Error('Stage 3B rehearsal: reopened legacy-json state failed parity check.');
      }
      stage3bCutoverAndRollbackParityOk = true;
    }

    // --- Stage 4 Rehearsal (Rooms SQLite cutover -> reopen -> refused-rollback -> CLI rollback -> delivery-inclusive parity) ---
    if (sanitizedRooms) {
      const {
        JsonRoomStorage,
        SqliteRoomStorage,
        verifyFullRoomsParity,
      } = await loadTsModule('server/orchestration/rooms-storage.ts');

      const baselineJson = new JsonRoomStorage(tempDir).load();
      if (baselineJson.unavailable) {
        throw new Error('Stage 4 rehearsal: baseline sanitized rooms.json could not be loaded.');
      }
      const baselineState = baselineJson.state;
      roomsCount = baselineState.rooms.length;
      messagesCount = baselineState.messages.length;
      teamsCount = baselineState.teams.length;
      tasksCount = baselineState.tasks.length;
      deliveriesCount = baselineState.deliveries.length;

      // 1. Cutover into isolated SQLite via SqliteRoomStorage.
      openDb = LatticeDb.open(tempDir);
      const sqliteRooms = new SqliteRoomStorage({ dataDir: tempDir, db: openDb });
      const loadedCutover = sqliteRooms.load();
      if (loadedCutover.unavailable || sqliteRooms.authoritySummary().authoritativeStore !== 'sqlite') {
        throw new Error(
          `Stage 4 rehearsal: SqliteRoomStorage cutover did not establish SQLite authority (store=${sqliteRooms.authoritySummary().authoritativeStore}, unavailable=${loadedCutover.unavailable ?? 'none'}).`,
        );
      }
      sqliteRooms.save(loadedCutover.state);

      // 2. Reopen SqliteRoomStorage and verify delivery-inclusive parity.
      const sqliteReopen = new SqliteRoomStorage({ dataDir: tempDir, db: openDb });
      const loadedReopen = sqliteReopen.load();
      const sqliteParity = verifyFullRoomsParity(loadedReopen.state, openDb);
      if (!sqliteParity.equivalent) {
        throw new Error('Stage 4 rehearsal: reopened SqliteRoomStorage failed parity check.');
      }

      openDb.close();
      openDb = undefined;

      // 3. Reopen JsonRoomStorage -> MUST enter refused-rollback read-only mode.
      const refusedRooms = new JsonRoomStorage(tempDir);
      const refusedLoad = refusedRooms.load();
      if (refusedRooms.authoritySummary().authoritativeStore !== 'refused-rollback' || !refusedLoad.unavailable) {
        throw new Error(`Stage 4 rehearsal: expected refused-rollback when OFF, got ${refusedRooms.authoritySummary().authoritativeStore}.`);
      }

      // 4. Execute guarded CLI rollback (`scripts/export-sqlite-rooms.mjs --data-dir <tempDir> --json`).
      const roomsCliStdout = execFileSync(
        process.execPath,
        [EXPORT_ROOMS_SCRIPT, '--data-dir', tempDir, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
      );
      const roomsCliReport = JSON.parse(roomsCliStdout);
      const exportedRoomsPath = path.join(tempDir, 'rooms', 'rooms.json');
      const diskRoomsSha = sha256Hex(fs.readFileSync(exportedRoomsPath));
      if (!roomsCliReport.ok || roomsCliReport.sha256 !== diskRoomsSha || roomsCliReport.verifiedEquivalent !== true) {
        throw new Error('Stage 4 rehearsal: export-sqlite-rooms.mjs failed SHA-256 or verifiedEquivalent check.');
      }
      stage4ShaVerified = true;

      // 5. Reopen JsonRoomStorage as writable legacy-json and verify full delivery-inclusive parity against baseline.
      const reopenedJsonRooms = new JsonRoomStorage(tempDir);
      const reopenedRoomsLoad = reopenedJsonRooms.load();
      if (reopenedJsonRooms.authoritySummary().authoritativeStore !== 'legacy-json' || reopenedRoomsLoad.unavailable) {
        throw new Error('Stage 4 rehearsal: reopened legacy-json rooms store did not return to writable legacy-json authority.');
      }
      openDb = LatticeDb.open(tempDir, { readOnly: true });
      const finalParity = verifyFullRoomsParity(reopenedRoomsLoad.state, openDb);
      const baselineParity = verifyFullRoomsParity(baselineState, openDb);
      openDb.close();
      openDb = undefined;

      if (!finalParity.equivalent || !baselineParity.equivalent) {
        throw new Error('Stage 4 rehearsal: reopened legacy-json rooms failed delivery-inclusive parity verification.');
      }
      stage4CutoverAndRollbackParityOk = true;
    }

    return {
      ok: true,
      sourcePresent: read.sourcePresent,
      excludedFileCount: read.excludedFileCount,
      agentsCount,
      sessionsCount,
      candidateDuplicatesCount,
      roomsCount,
      messagesCount,
      teamsCount,
      tasksCount,
      deliveriesCount,
      stage3bCutoverAndRollbackParityOk,
      stage4CutoverAndRollbackParityOk,
      sha256Verified: stage3bShaVerified && stage4ShaVerified,
    };
  } finally {
    if (openDb) {
      try {
        openDb.close();
      } catch {
        // ignore close errors
      }
    }
    removeDirWithRetries(tempDir);
  }
}

export function parseArgs(argv) {
  let sourceDir;
  let json = false;
  let help = false;
  let problem;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      help = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--source-dir') {
      const next = argv[++i];
      if (!next || !next.trim()) problem = '--source-dir requires a folder path.';
      else sourceDir = next;
    } else if (a.startsWith('--')) {
      problem = `Unknown option ${a}.`;
    } else if (!sourceDir) {
      sourceDir = a;
    } else {
      problem = 'Specify at most one source folder.';
    }
  }
  if (!help && !problem && !sourceDir) {
    problem = 'Missing required --source-dir <folder>.';
  }
  return { sourceDir, json, help, problem };
}

export async function runCli(argv, io = { log: console.log, error: console.error }, env = process.env) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    io.log('Usage: node scripts/rehearse-r6-sanitized.mjs --source-dir <v2-data-folder> [--json]');
    return 0;
  }
  if (parsed.problem) {
    io.error(parsed.problem);
    return 2;
  }
  try {
    const report = await runR6SanitizedRehearsal({ sourceDir: parsed.sourceDir, env });
    io.log(JSON.stringify(report, null, parsed.json ? 0 : 2));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.error(JSON.stringify({ ok: false, error: message }));
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

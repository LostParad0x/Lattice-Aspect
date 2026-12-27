import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  clampOrphanGraceMs,
  DEFAULT_HOST_ORPHAN_GRACE_MS,
  protectOwnerOnlyWindowsDir,
  protectOwnerOnlyWindowsFile,
} from './host-descriptor.js';

/**
 * Atomic owner-only completed host-tool receipt store (Checkpoint C1 Item #4).
 *
 * When a host-tool callback completes in the service immediately before a restart or IPC drop,
 * its result is persisted atomically under `<dataDir>/native-hosts/tool-receipts/<sha256>.key`
 * BEFORE calling `respondHostTool`, and deleted ONLY once the host acknowledges delivery.
 * On reattach, pending receipts are replayed to `respondHostTool` before `finalizeReattachedTools`,
 * ensuring a tool that completed before restart is never reported to the agent as failed.
 *
 * Filenames end in `.key` so release snapshots (`CREDENTIAL`) and `FsWatchService`
 * (`FS_WATCH_SECRET_BASENAME_RE`) automatically exclude them.
 */

const RECEIPT_VERSION = 1 as const;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const ToolReceiptPictureSchema = z.object({
  name: z.string().trim().min(1),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}).strict();

export const PersistedHostToolReceiptSchema = z.object({
  version: z.literal(RECEIPT_VERSION),
  callId: z.string().trim().min(1),
  operationId: z.string().trim().min(1),
  sessionId: z.string().trim().min(1),
  success: z.boolean(),
  text: z.string(),
  pictures: z.array(ToolReceiptPictureSchema).optional(),
  completedAt: z.string().trim().min(1),
}).strict();

export type PersistedHostToolReceipt = z.infer<typeof PersistedHostToolReceiptSchema>;

export function hostToolReceiptFilePath(receiptDir: string, operationId: string, callId: string): string {
  const hash = crypto.createHash('sha256').update(`${operationId}\0${callId}`).digest('hex');
  return path.join(path.resolve(receiptDir), `${hash}.key`);
}

export interface WriteToolReceiptInput {
  readonly callId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly success: boolean;
  readonly text: string;
  readonly pictures?: readonly z.infer<typeof ToolReceiptPictureSchema>[];
  readonly completedAt?: string;
}

export function writeToolReceipt(
  receiptDir: string,
  receipt: WriteToolReceiptInput,
): PersistedHostToolReceipt {
  const checked = PersistedHostToolReceiptSchema.parse({
    version: RECEIPT_VERSION,
    callId: receipt.callId,
    operationId: receipt.operationId,
    sessionId: receipt.sessionId,
    success: receipt.success,
    text: receipt.text,
    ...(receipt.pictures ? { pictures: [...receipt.pictures] } : {}),
    completedAt: receipt.completedAt ?? new Date().toISOString(),
  });
  const dir = path.resolve(receiptDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    protectOwnerOnlyWindowsDir(dir);
  } else {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  const finalPath = hostToolReceiptFilePath(dir, checked.operationId, checked.callId);
  const tmpPath = `${finalPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(checked)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform === 'win32') {
      protectOwnerOnlyWindowsFile(tmpPath);
    }
    fs.renameSync(tmpPath, finalPath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(finalPath, 0o600); } catch { /* best effort */ }
    }
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  return checked;
}

export function deleteToolReceipt(receiptDir: string, operationId: string, callId: string): void {
  try {
    fs.rmSync(hostToolReceiptFilePath(receiptDir, operationId, callId), { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function listToolReceipts(receiptDir: string, operationId?: string): PersistedHostToolReceipt[] {
  const dir = path.resolve(receiptDir);
  if (!fs.existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: PersistedHostToolReceipt[] = [];
  for (const name of entries) {
    if (!name.endsWith('.key')) continue;
    const full = path.join(dir, name);
    try {
      const parsed = PersistedHostToolReceiptSchema.safeParse(JSON.parse(fs.readFileSync(full, 'utf8')));
      if (!parsed.success) continue;
      if (operationId !== undefined && parsed.data.operationId !== operationId) continue;
      out.push(parsed.data);
    } catch {
      // Ignore corrupt or partially-removed entries.
    }
  }
  out.sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  return out;
}

export function pruneExpiredToolReceipts(receiptDir: string, maxAgeMs = DEFAULT_MAX_AGE_MS, nowMs = Date.now()): number {
  const dir = path.resolve(receiptDir);
  if (!fs.existsSync(dir)) return 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith('.key')) continue;
    const full = path.join(dir, name);
    try {
      const parsed = PersistedHostToolReceiptSchema.safeParse(JSON.parse(fs.readFileSync(full, 'utf8')));
      const ts = parsed.success ? Date.parse(parsed.data.completedAt) : NaN;
      if (!Number.isFinite(ts) || nowMs - ts > maxAgeMs) {
        fs.rmSync(full, { force: true });
        removed += 1;
      }
    } catch {
      try {
        fs.rmSync(full, { force: true });
        removed += 1;
      } catch { /* ignore */ }
    }
  }
  return removed;
}

/**
 * Ephemeral owner-only tool-bridge token handoff for planned `restartDetach()` (Item #5).
 * Written ONLY during `ManagedSessions.shutdown({ preserveHosted: true })` for active hosted turns,
 * excluded from release snapshots & FsWatch by its `.key` suffix, bounded by `orphanGraceMs`
 * (max 10 minutes), and immediately unlinked when consumed on boot or on Full Quit.
 */
const TURN_BRIDGE_TOKENS_VERSION = 1 as const;
const TURN_BRIDGE_TOKEN_HEX_RE = /^[a-f0-9]{64}$/;

const PersistedTurnBridgeTokenEntrySchema = z.object({
  sessionId: z.string().trim().min(1),
  actionId: z.string().trim().min(1),
  token: z.string().regex(TURN_BRIDGE_TOKEN_HEX_RE),
  forTurn: z.string().trim().min(1).optional(),
}).strict();

const PersistedTurnBridgeTokensSchema = z.object({
  version: z.literal(TURN_BRIDGE_TOKENS_VERSION),
  savedAt: z.string().trim().min(1),
  expiresAt: z.string().trim().min(1),
  entries: z.array(PersistedTurnBridgeTokenEntrySchema),
}).strict();

export type PersistedTurnBridgeTokenEntry = z.infer<typeof PersistedTurnBridgeTokenEntrySchema>;

export function turnBridgeTokensFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'native-hosts', 'turn-bridge-tokens.key');
}

export function removeTurnBridgeTokens(dataDir: string): void {
  try {
    fs.rmSync(turnBridgeTokensFilePath(dataDir), { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function writeTurnBridgeTokens(
  dataDir: string,
  entries: readonly PersistedTurnBridgeTokenEntry[],
  ttlMs = DEFAULT_HOST_ORPHAN_GRACE_MS,
  nowMs = Date.now(),
): void {
  const finalPath = turnBridgeTokensFilePath(dataDir);
  if (entries.length === 0) {
    removeTurnBridgeTokens(dataDir);
    return;
  }
  const boundedTtl = clampOrphanGraceMs(ttlMs);
  const checked = PersistedTurnBridgeTokensSchema.parse({
    version: TURN_BRIDGE_TOKENS_VERSION,
    savedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + boundedTtl).toISOString(),
    entries: [...entries],
  });
  const dir = path.dirname(finalPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    protectOwnerOnlyWindowsDir(dir);
  } else {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  const tmpPath = `${finalPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(checked)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform === 'win32') {
      protectOwnerOnlyWindowsFile(tmpPath);
    }
    fs.renameSync(tmpPath, finalPath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(finalPath, 0o600); } catch { /* best effort */ }
    }
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function consumeTurnBridgeTokens(dataDir: string, nowMs = Date.now()): PersistedTurnBridgeTokenEntry[] {
  const finalPath = turnBridgeTokensFilePath(dataDir);
  if (!fs.existsSync(finalPath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(finalPath, 'utf8');
  } catch {
    removeTurnBridgeTokens(dataDir);
    return [];
  }
  removeTurnBridgeTokens(dataDir);
  try {
    const parsed = PersistedTurnBridgeTokensSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return [];
    const exp = Date.parse(parsed.data.expiresAt);
    if (!Number.isFinite(exp) || nowMs > exp) return [];
    return [...parsed.data.entries];
  } catch {
    return [];
  }
}

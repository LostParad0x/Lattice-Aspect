import { createHash } from 'node:crypto';
import type {
  ConversationShadowHook,
  ConversationShadowSnapshot,
} from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { importLegacyRoomsState, type LegacyRoomsStateLike } from './rooms-sqlite.js';

export interface RoomsShadowAdapterOptions {
  /** Authoritative legacy JSON remains untouched; this DB receives strictly additive shadow writes only. */
  readonly db: LatticeDb | (() => LatticeDb | undefined);
  readonly sourcePath?: string;
  readonly now?: () => Date;
  readonly onError?: (errorMessage: string) => void;
  /** Test-only hook invoked before writing to exercise failure isolation without affecting RoomService. */
  readonly beforeMirror?: (snapshot: ConversationShadowSnapshot) => void;
}

export interface RoomsShadowAdapterStatus {
  readonly authoritativeStore: 'legacy-json';
  readonly mirroredCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly lastMirroredSha256?: string;
  readonly firstCopyBackupPath?: string;
  readonly lastDeletedRooms?: number;
  readonly lastDeletedMessages?: number;
  readonly lastSkippedUnchangedRooms?: number;
  readonly lastError?: string;
}

export interface RoomsShadowStats {
  readonly mirrorCount: number;
  readonly skipCount: number;
  readonly errorCount: number;
  readonly lastSourceSha256?: string;
  readonly lastMirroredAt?: string;
  readonly lastRoomsCount: number;
  readonly lastMessagesCount: number;
  readonly lastError?: string;
}

export function buildRoomShadowSnapshot(state: LegacyRoomsStateLike): ConversationShadowSnapshot {
  const canonical = JSON.stringify({
    rooms: state.rooms,
    messages: state.messages,
    deliveries: state.deliveries,
    nextSeq: state.nextSeq,
  });
  const sourceSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    sourceSha256,
    rooms: state.rooms,
    messages: state.messages,
    deliveries: state.deliveries,
    nextSeq: state.nextSeq,
  };
}

/**
 * Strictly additive, best-effort shadow mirror implementing `ConversationShadowHook` (`CP-3.3`).
 *
 * Guarantees:
 * - NEVER throws into `RoomService` (every failure is caught, redacted, logged, and returned as `{ mirrored: false, error }`).
 * - NEVER modifies `rooms.json` (`legacy-json` remains authoritative).
 * - NEVER calls `markSqliteOnlyFeature` (`ignoredByOlder` remains `true` in `data/lattice/schema.json`).
 */
export class RoomsShadowAdapter implements ConversationShadowHook {
  private readonly getDb: () => LatticeDb | undefined;
  private readonly sourcePath: string;
  private readonly now: () => Date;
  private readonly onError?: (errorMessage: string) => void;
  private readonly beforeMirror?: (snapshot: ConversationShadowSnapshot) => void;

  private mirroredCount = 0;
  private skippedCount = 0;
  private failedCount = 0;
  private lastMirroredSha256?: string;
  private lastMirroredAt?: string;
  private lastRoomsCount = 0;
  private lastMessagesCount = 0;
  private _firstCopyBackupPath?: string;
  private lastDeletedRooms?: number;
  private lastDeletedMessages?: number;
  private lastSkippedUnchangedRooms?: number;
  private lastError?: string;

  constructor(options: RoomsShadowAdapterOptions) {
    this.getDb = typeof options.db === 'function' ? options.db : () => options.db as LatticeDb;
    this.sourcePath = options.sourcePath ?? 'rooms/rooms.json';
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError;
    this.beforeMirror = options.beforeMirror;
  }

  get firstCopyBackupPath(): string | undefined {
    return this._firstCopyBackupPath;
  }

  mirrorState(snapshot: ConversationShadowSnapshot): { readonly mirrored: boolean; readonly error?: string } {
    try {
      if (
        !snapshot
        || typeof snapshot !== 'object'
        || typeof snapshot.sourceSha256 !== 'string'
        || !snapshot.sourceSha256.trim()
        || !Array.isArray(snapshot.rooms)
        || !Array.isArray(snapshot.messages)
        || !Array.isArray(snapshot.deliveries)
        || !snapshot.nextSeq
        || typeof snapshot.nextSeq !== 'object'
      ) {
        return this.recordFailure('Invalid conversation shadow snapshot payload');
      }

      this.beforeMirror?.(snapshot);

      if (this.lastMirroredSha256 === snapshot.sourceSha256) {
        this.skippedCount += 1;
        this.lastRoomsCount = snapshot.rooms.length;
        this.lastMessagesCount = snapshot.messages.length;
        return { mirrored: true };
      }

      const db = this.getDb();
      if (!db) {
        return this.recordFailure('Shadow LatticeDb instance is unavailable');
      }
      if (db.readOnly) {
        return this.recordFailure('Shadow LatticeDb instance is read-only');
      }

      const summary = importLegacyRoomsState(db, snapshot, {
        sourcePath: this.sourcePath,
        sourceSha256: snapshot.sourceSha256,
        incremental: true,
        takeFirstCopyBackup: true,
        now: this.now,
      });

      this.lastMirroredSha256 = summary.sourceSha256;
      this.lastRoomsCount = snapshot.rooms.length;
      this.lastMessagesCount = snapshot.messages.length;
      if (summary.backupPath && !this._firstCopyBackupPath) {
        this._firstCopyBackupPath = summary.backupPath;
      }
      this.lastDeletedRooms = summary.deletedRooms;
      this.lastDeletedMessages = summary.deletedMessages;
      this.lastSkippedUnchangedRooms = summary.skippedUnchangedRooms;
      this.lastError = undefined;
      if (summary.status === 'skipped') {
        this.skippedCount += 1;
      } else {
        this.mirroredCount += 1;
        this.lastMirroredAt = this.now().toISOString();
      }
      return { mirrored: true };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return this.recordFailure(rawMessage);
    }
  }

  status(): RoomsShadowAdapterStatus {
    return {
      authoritativeStore: 'legacy-json',
      mirroredCount: this.mirroredCount,
      skippedCount: this.skippedCount,
      failedCount: this.failedCount,
      ...(this.lastMirroredSha256 ? { lastMirroredSha256: this.lastMirroredSha256 } : {}),
      ...(this._firstCopyBackupPath ? { firstCopyBackupPath: this._firstCopyBackupPath } : {}),
      ...(this.lastDeletedRooms !== undefined ? { lastDeletedRooms: this.lastDeletedRooms } : {}),
      ...(this.lastDeletedMessages !== undefined ? { lastDeletedMessages: this.lastDeletedMessages } : {}),
      ...(this.lastSkippedUnchangedRooms !== undefined ? { lastSkippedUnchangedRooms: this.lastSkippedUnchangedRooms } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Returns sanitized shadow sync telemetry (zero message bodies, zero secrets).
   */
  getStats(): RoomsShadowStats {
    return {
      mirrorCount: this.mirroredCount,
      skipCount: this.skippedCount,
      errorCount: this.failedCount,
      ...(this.lastMirroredSha256 ? { lastSourceSha256: this.lastMirroredSha256 } : {}),
      ...(this.lastMirroredAt ? { lastMirroredAt: this.lastMirroredAt } : {}),
      lastRoomsCount: this.lastRoomsCount,
      lastMessagesCount: this.lastMessagesCount,
      ...(this.lastError ? { lastError: redactSecrets(this.lastError).slice(0, 500) } : {}),
    };
  }

  private recordFailure(rawMessage: string): { readonly mirrored: false; readonly error: string } {
    const safeError = redactSecrets(rawMessage).slice(0, 500);
    this.failedCount += 1;
    this.lastError = safeError;
    if (this.onError) {
      try {
        this.onError(safeError);
      } catch {
        // Logger failures must never escape into RoomService.
      }
    }
    return { mirrored: false, error: safeError };
  }
}

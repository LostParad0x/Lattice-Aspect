import type { DatabaseSync } from 'node:sqlite';

type Write = (file: string, data: string | Uint8Array) => void;
type Backup = { readonly backupPath: string; readonly backupSha256: string };
export function validAuthorityMarker(value: unknown): boolean;
export function rollbackJournalPath(dataDir: string): string;
export function checkExportDestination(dataDir: string, output: string, live: boolean, intent?: boolean): void;
export function prepareRollback(dataDir: string, db: DatabaseSync, backup: Backup | undefined, targetSha: string, write: Write): void;
export function recoverRollback<T extends { latticeAgentsExport: unknown }>(dataDir: string, db: DatabaseSync, write: Write):
  ({ legacyState: T; document: T['latticeAgentsExport']; sha256: string } & Partial<Backup>) | undefined;
export function commitRollback(dataDir: string, db: DatabaseSync, exportedAt: string, sha256: string, floor: number,
  write: Write, checkpoint?: (phase: string) => void): void;

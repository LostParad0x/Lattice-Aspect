import type { RoomsExportResult, RoomsExportSummary, RoomsStorageStatus } from './rooms-api';

/** True only when rooms are in guarded refused-rollback mode and the service reports export is permitted. */
export function canOfferRoomsSqliteExport(storage?: RoomsStorageStatus): boolean {
  return storage?.authoritativeStore === 'refused-rollback' && storage.canExport === true;
}

/** Concise verified export summary shown after SQLite -> JSON export and reload succeed. */
export function formatRoomsExportSummary(info: RoomsExportSummary): string {
  const rooms = `${info.roomsCount} room${info.roomsCount === 1 ? '' : 's'}`;
  const messages = `${info.messagesCount} message${info.messagesCount === 1 ? '' : 's'}`;
  const deliveries = `${info.deliveriesCount} deliver${info.deliveriesCount === 1 ? 'y' : 'ies'}`;
  return `Exported from SQLite to JSON: ${rooms}, ${messages}, ${deliveries} (SHA-256 ${info.sha256.slice(0, 12)}).`;
}

export type RoomsSqliteExportOutcome =
  | { readonly ok: true; readonly result: RoomsExportResult; readonly summary: string }
  | { readonly ok: false; readonly error: string };

/**
 * Executes an explicit verified SQLite -> JSON export via the approval-guarded endpoint.
 * Never clears read-only state unless the server confirms both `ok: true` and `reloaded: true`.
 */
export async function performRoomsSqliteExport(
  exportSqlite: () => Promise<RoomsExportResult>,
): Promise<RoomsSqliteExportOutcome> {
  try {
    const result = await exportSqlite();
    if (!result.ok || !result.reloaded) {
      return {
        ok: false,
        error: 'Shared conversations couldn’t be reloaded after the export, so they stay read-only.',
      };
    }
    return {
      ok: true,
      result,
      summary: formatRoomsExportSummary(result.export),
    };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error && e.message ? e.message : 'Export from SQLite to JSON failed.',
    };
  }
}

export interface RoomsReadOnlyAlertProps {
  readOnly: string | null;
  storage?: RoomsStorageStatus;
  exporting: boolean;
  exportError: string;
  exportSummary: string;
  onExport: () => void;
}

/**
 * Minimal recovery affordance rendered strictly inside the existing read-only warning surface.
 * In normal JSON-authority mode (`readOnly` is null and no recovery summary), renders nothing.
 */
export function RoomsReadOnlyAlert({
  readOnly,
  storage,
  exporting,
  exportError,
  exportSummary,
  onExport,
}: RoomsReadOnlyAlertProps) {
  if (!readOnly) {
    return exportSummary ? <div className="faint" role="status">{exportSummary}</div> : null;
  }
  const canExport = canOfferRoomsSqliteExport(storage);
  return (
    <div className="sw-warn-note" role="alert">
      {readOnly}
      {canExport ? (
        <div className="managed-actions">
          <button type="button" className="btn sm" disabled={exporting} onClick={onExport}>
            {exporting ? 'Exporting…' : 'Export from SQLite to JSON'}
          </button>
        </div>
      ) : null}
      {exportError ? <div className="err" role="alert">{exportError}</div> : null}
    </div>
  );
}

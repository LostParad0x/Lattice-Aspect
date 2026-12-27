import { create } from 'zustand';
import type { ExportTarget } from './api';

/**
 * Which share dialog is open (upgrade plan, addition D): the Export dialog for one team, workspace or set of skills (skills
 * without ids: it asks which first), and the one Import place. Kept apart from the dialogs so a panel can open one without
 * importing them. Opening either changes nothing.
 */
export type Exporting = ExportTarget | { kind: 'skills'; ids?: undefined };
export const useShare = create<{ exporting?: Exporting; importing: boolean }>(() => ({ importing: false }));
export const openExport = (target: Exporting): void => useShare.setState({ exporting: target });
export const openImport = (): void => useShare.setState({ importing: true });
/** Said on the window when an import changed Connections (skills added), so an open Connections panel reads again. */
export const CONNECTIONS_CHANGED = 'aos:connections-changed';

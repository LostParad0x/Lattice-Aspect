import { SYNC_LIMITS } from '../../../shared/collab/sync.js';

/** The session layer's bounds as numbers a caller may narrow (tests use small ones); the defaults are `SYNC_LIMITS`. */
export type SyncLimits = { [K in keyof typeof SYNC_LIMITS]: number };

export const syncLimits = (over: Partial<SyncLimits> = {}): SyncLimits => ({ ...SYNC_LIMITS, ...over });

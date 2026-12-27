import type { AttentionMark } from '@shared/orchestration';
import { api } from '../api';
import { sharedQuery } from './shared';

/** The stored Seen, Snooze and Resolve marks, shared by the Needs-you list and the project pages (2026-10-13). */
export const needMarksQuery = sharedQuery<Record<string, AttentionMark>>(() => api.attentionMarks().then((r) => r.marks), () => 30_000);

import { createHash } from 'node:crypto';
import type { DraftStore } from './store.js';

export function managedDraft(store: DraftStore, sessionKey: string) {
  const value = store.get(`conversation:${sessionKey}`), text = value?.text ?? '';
  const handoffDispatchId = typeof value?.meta?.handoffDispatchId === 'string' ? value.meta.handoffDispatchId : undefined;
  return { text, handoffDispatchId, version: createHash('sha256').update(JSON.stringify([value?.updatedAt ?? 'empty', value?.meta?.managedAttempt ?? '', text, handoffDispatchId ?? null])).digest('hex') };
}

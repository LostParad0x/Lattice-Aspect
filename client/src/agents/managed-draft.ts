import { onQuitSave } from '../workspaces/save-on-quit';
import { useEffect, useRef, useState } from 'react';
import { useShared } from '../queries/shared';
import { draftQuery, managedApi, type ManagedDraft } from './managed-api';
import type { ApiError } from '../api';
import { withPutBack } from './outbox';

/** One save pipeline per editor. CAS remains authoritative across editors; local typing is never replaced on conflict. */
export function useManagedDraft(id: string, visible: boolean, busy: boolean) {
  const query = draftQuery(id), { data: saved } = useShared(query, visible);
  const [view, setView] = useState<ManagedDraft & { dirty: boolean }>({ text: '', version: '', dirty: false });
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const current = useRef(view), inFlight = useRef<Promise<ManagedDraft> | undefined>(undefined);
  const failedSave = useRef<ManagedDraft | undefined>(undefined);
  const update = (next: typeof view) => { current.current = next; setView(next); };
  const adopt = (draft: ManagedDraft, local?: Pick<ManagedDraft, 'text' | 'handoffDispatchId'>) => {
    const next = local ?? draft;
    update({ ...next, version: draft.version, dirty: next.text !== draft.text || next.handoffDispatchId !== draft.handoffDispatchId }); query.set(draft);
  };
  useEffect(() => {
    if (!saved || inFlight.current || busy) return;
    const local = current.current;
    if (!local.version) {
      current.current = { ...saved, ...(local.dirty ? { text: local.text, handoffDispatchId: local.handoffDispatchId } : {}), dirty: local.dirty }; setView(current.current);
      if (local.dirty && saved.text && (local.text !== saved.text || local.handoffDispatchId !== saved.handoffDispatchId)) { setConflict(true); setError('The shared draft loaded after you started typing and contains different text. Choose which text to keep.'); }
    }
    else if (!local.dirty) { current.current = { ...saved, dirty: false }; setView(current.current); }
    else if (local.version && local.version !== saved.version) { setConflict(true); setError('The shared draft changed in another window. Your text is retained below.'); }
  }, [saved, busy]);
  const save = (): Promise<ManagedDraft> => {
    if (error) return Promise.reject(new Error(error));
    if (inFlight.current) return inFlight.current.then(() => save());
    const sent = { text: current.current.text, version: current.current.version, handoffDispatchId: current.current.handoffDispatchId };
    if (!sent.version) return Promise.reject(new Error('The shared draft has not loaded.'));
    const operation = managedApi.putDraft(id, sent).then(draft => {
      const unchanged = current.current.text === sent.text && current.current.handoffDispatchId === sent.handoffDispatchId;
      failedSave.current = undefined; adopt(draft, unchanged ? undefined : current.current); setError(''); setConflict(false); return draft;
    }).catch((e: ApiError) => { failedSave.current = sent; setConflict(e.code === 'CONFLICT' || e.code === 'STALE'); setError(e.message); throw e; }).finally(() => { if (inFlight.current === operation) inFlight.current = undefined; });
    inFlight.current = operation; return operation;
  };
  useEffect(() => {
    const timer = visible && !busy && !error && view.dirty && view.version
      ? window.setTimeout(() => { void save().catch(() => undefined); }, 650)
      : undefined;
    const off = onQuitSave(async () => {
      window.clearTimeout(timer);
      if (inFlight.current) await inFlight.current;
      // Never resolve a conflict, begin a send or replace a handoff as a side effect of closing.
      if (!busy && !error && !failedSave.current && current.current.dirty && current.current.version) await save();
    });
    return () => { off(); window.clearTimeout(timer); };
    // save reads current refs so the timer always saves the newest local text/version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, visible, busy, error, view.text, view.version, view.dirty]);
  const recover = async (keepLocal: boolean) => {
    if (inFlight.current) await inFlight.current.catch(() => undefined);
    const latest = await managedApi.draft(id);
    if (keepLocal && latest.handoffDispatchId !== current.current.handoffDispatchId) { adopt(latest, current.current); setConflict(true); setError('The drafts have different origins. Load the shared handoff, or explicitly save your text as a new user intent.'); return; }
    failedSave.current = undefined; adopt(latest, keepLocal ? current.current : undefined); setError(''); setConflict(false);
  };
  const newUserIntent = async () => { if (inFlight.current) await inFlight.current.catch(() => undefined); const text = current.current.text; const result = await managedApi.putDraft(id, { text, version: current.current.version, newUserIntent: true }); adopt(result, current.current.text === text ? undefined : { text: current.current.text }); setError(''); setConflict(false); };
  const retry = async () => {
    if (inFlight.current) await inFlight.current.catch(() => undefined);
    const sent = failedSave.current, latest = await managedApi.draft(id), local = current.current;
    const same = (a: Pick<ManagedDraft, 'text' | 'handoffDispatchId'>, b: Pick<ManagedDraft, 'text' | 'handoffDispatchId'>) => a.text === b.text && a.handoffDispatchId === b.handoffDispatchId;
    if (same(latest, local) || sent && same(latest, sent)) {
      failedSave.current = undefined; adopt(latest, same(latest, local) ? undefined : local); setError(''); setConflict(false);
    } else if (sent && latest.version === sent.version && latest.handoffDispatchId === local.handoffDispatchId) {
      // The failed request never changed the base. CAS will still protect the next save.
      failedSave.current = undefined; adopt(latest, local); setError(''); setConflict(false);
    } else {
      query.set(latest); setConflict(true); setError('The shared draft changed in another window. Your text is retained below. Choose which text to keep.');
    }
  };
  /**
   * A send's own save (package A, 2026-11-12): exactly `text`, against the version this editor holds (the compare-and-swap
   * that refuses a save over another window's), whatever the editor shows by then, since Send empties it at once and the
   * person may already be typing the next message. The editor keeps its text; it takes the new version. A draft that holds
   * this text already is not saved again.
   */
  const commit = async (text: string): Promise<ManagedDraft> => {
    if (inFlight.current) await inFlight.current.catch(() => undefined);
    // (a draft in conflict is refused at the keypress; the service's compare-and-swap refuses a stale base here too)
    const base = current.current.version, shared = query.get().data;
    if (!base) throw new Error('The shared draft has not loaded.');
    if (shared && shared.version === base && shared.text === text && !shared.handoffDispatchId) return shared;
    const operation = managedApi.putDraft(id, { text, version: base }).then(draft => {
      current.current = { ...current.current, version: draft.version }; setView(current.current); query.set(draft); setError(''); setConflict(false);
      return draft;
    }).catch((e: ApiError) => { setConflict(e.code === 'CONFLICT' || e.code === 'STALE'); setError(e.message); throw e; }).finally(() => { if (inFlight.current === operation) inFlight.current = undefined; });
    inFlight.current = operation; return operation;
  };
  /** The draft a send's answer carries, under what the person typed since (the editor's text stays); with nothing typed,
   * all of it, so a send that failed at once has its text back in the editor, as before package A. */
  const afterSend = (draft: ManagedDraft) => { const local = current.current; adopt(draft, local.text ? local : undefined); };
  return { ...view, error, conflict, save, adopt, recover, newUserIntent, retry, commit, afterSend,
    /** What the editor holds now, for work that outlives the render it began in (a send on its way). */
    currentText: () => current.current.text,
    restore: (text: string, handoffDispatchId?: string) => { if (!current.current.text) update({ ...current.current, text, handoffDispatchId, dirty: true }); },
    /** Send was pressed: the editor is empty at once (its text is on its way, and kept by the echo until it is confirmed). */
    clear: () => update({ ...current.current, text: '', handoffDispatchId: undefined, dirty: true }),
    /** A message that was not sent goes back: on its own in an empty editor, after the text otherwise. Never over restored
     * agent text, whose provenance it would change; false then. */
    putBack: (text: string): boolean => { if (current.current.handoffDispatchId && current.current.text) return false; update({ ...current.current, text: withPutBack(current.current.text, text), handoffDispatchId: undefined, dirty: true }); return true; },
    edit: (text: string) => update({ ...current.current, text, handoffDispatchId: text ? current.current.handoffDispatchId : undefined, dirty: true }) };
}

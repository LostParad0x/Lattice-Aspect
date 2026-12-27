import type { DatabaseSync } from 'node:sqlite';
import type { CustodyRecord, ManagedSession, ManagedState } from '../../../shared/unified.js';

/**
 * While a managed turn is live, its SQL history row fences other writers as uncertain.
 * A routine history refresh cannot distinguish that from a separate registry hold. Record
 * whose hold we are creating in the same transaction. Never adopt an existing uncertainty.
 */
export type ManagedCustodyReader = (session: ManagedSession, actions: ManagedState['actions']) => CustodyRecord | undefined;

const prefix = 'managed_turn_fence:';
export function forgetManagedFence(db: DatabaseSync, execId: string) {
  db.prepare('DELETE FROM metadata WHERE key=?').run(prefix + execId);
}

export function managedFenceUpdates(db: DatabaseSync, state: ManagedState, custody: ManagedCustodyReader) {
  const pending = new Map((db.prepare("SELECT key,value FROM metadata WHERE key GLOB 'managed_turn_fence:*'").all() as Array<{ key: string; value: string }>).map(r => [r.key, r.value]));
  const row = db.prepare(`SELECT provider_session_id, custody_state, state, access FROM execution_sessions
    WHERE id=? AND agent_id=? AND mode='history_import' AND fencing_epoch=0 AND provider=? AND cwd=?`);
  const mark = db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)');
  const replace = db.prepare('UPDATE metadata SET value=? WHERE key=? AND value=?');
  return (session: ManagedSession, execId: string, agentId: string) => {
    const key = prefix + execId;
    const held = pending.get(key);
    // An ended turn can still be waiting for its dispatch or allocation. Only that case
    // needs a handoff at the next reservation. Skip ordinary streaming updates.
    if (held === undefined ? !session.activeAction : session.activeAction && !held.startsWith('ended:')) return;
    const record = custody(session, state.actions);
    if (!record || record.sessionId !== session.id || record.provider !== session.provider || record.cwd !== session.cwd
      || !record.generation || record.generation !== session.binding.generation || record.origin || record.openCodeProbe) return;
    const before = row.get(execId, agentId, session.provider, session.cwd);
    if (!before || (before.provider_session_id && before.provider_session_id !== session.binding.nativeId)) return;
    const claim = JSON.stringify([session.id, session.createdAt, record.actionId, record.generation, record.createdAt]);
    // The history row follows the current role. The completed turn's access is
    // immutable, even when a different role is chosen before the dispatch settles.
    const access = session.config.policy === 'workspace' ? 'write' : 'read';
    const ended = (proof: CustodyRecord) => 'ended:' + JSON.stringify([
      session.id, session.createdAt, agentId, session.binding.nativeId, proof.access,
      proof.sessionId, proof.actionId, proof.generation, proof.createdAt, proof.provider, proof.cwd, proof.nativeId, proof.access, proof.turn?.state,
    ]);
    if (session.activeAction) {
      // For a prestarted process this save is immediately before adoptWarm. It must be
      // adopted, submitted and released with the right access before it can clear anything.
      if (session.activeAction !== record.actionId || session.binding.writer !== 'os' || !['starting', 'running'].includes(session.execution)
        || (record.state !== 'reserved' && record.state !== 'owned')) return;
      if (held === undefined) {
        if ((before.custody_state === 'idle' || before.custody_state === 'released') && (before.state === 'idle' || before.state === 'stopped' || before.state === 'failed')) mark.run(key, claim);
        return;
      }
      // Keep the SQL hold continuously in place. Only a verified predecessor on the same
      // binding may transfer it. Independent registry transitions invalidate the marker.
      const prior = state.actions.find(a => a.sessionId === session.id && a.kind === 'send' && a.id === session.exitConfirmedFor);
      if (before.custody_state === 'uncertain' && prior?.generation && prior.id !== record.actionId && prior.generation !== record.generation
        && prior.custody?.state === 'released' && (before.access === prior.custody.access || before.access === access)
        && prior.custody.actionId === prior.id && prior.custody.generation === prior.generation
        && prior.terminalResult && prior.terminalResult.state === prior.custody.turn?.state && held === ended(prior.custody)) replace.run(claim, key, held);
      return;
    }

    const confirmed = ended(record);
    const matches = held === claim ? before.access === record.access
      : held === confirmed && (before.access === record.access || before.access === access);
    if (!matches || before.custody_state !== 'uncertain' || session.exitConfirmedFor !== record.actionId
      || record.state !== 'released' || !record.submitted || record.warm || record.descendants !== 'runtime-cleanup'
      || record.processes.some(p => p.observed !== 'gone' && p.observed !== 'reused')
      || record.nativeId !== session.binding.nativeId || record.turn?.state !== session.execution || session.execution === 'unknown') return;
    const action = state.actions.find(a => a.sessionId === session.id && a.kind === 'send' && a.id === record.actionId);
    if (!action || action.generation !== record.generation || action.terminalResult?.state !== session.execution) return;
    const result = db.prepare(`UPDATE execution_sessions SET custody_state='released' WHERE id=? AND custody_state='uncertain'
      AND NOT EXISTS (SELECT 1 FROM dispatches WHERE execution_session_id=? AND (execution_state!='execution_ended' OR resource_state!='resources_released'))
      AND NOT EXISTS (SELECT 1 FROM compute_allocations WHERE requested_by_session_id=? AND state!='cleaned')`).run(execId, execId, execId);
    if (result.changes) forgetManagedFence(db, execId);
    else if (held === claim) replace.run(confirmed, key, claim);
  };
}

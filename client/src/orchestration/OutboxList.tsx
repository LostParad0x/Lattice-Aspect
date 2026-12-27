import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Ban, CheckCircle2, Clock, RefreshCw, Search, SendHorizontal, ShieldQuestion, XCircle } from 'lucide-react';
import type { DispatchView } from '@shared/orchestration';
import { api, type ApiError } from '../api';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { OUTCOME_LABEL, confirmCancelPending, confirmDispatch, entryName, isReviewRequest } from './confirm';

/**
 * Review requests, handoffs and follow-ups as the owner tracks them: offered, delivered or awaiting a response, response ready, resolved or
 * blocked. Each shows what the provider confirmed and what the receiving session has visibly done, kept apart, and
 * only the actions that fit its state. Nothing here resends anything by itself.
 */

const STATE_TEXT: Record<DispatchView['state'], string> = {
  'pending-approval': 'waiting for your confirmation',
  approved: 'confirmed, about to be sent',
  dispatching: 'being sent',
  acknowledged: 'delivered',
  failed: 'not delivered',
  'delivery-unknown': 'delivery unknown',
  held: 'on hold',
  cancelled: 'cancelled',
};

const WORK_TEXT: Record<DispatchView['work']['state'], string> = {
  'not-observed': '',
  received: 'arrived in its transcript',
  working: 'it is working on it',
  replied: 'it replied',
  stopped: 'it stopped',
  unknown: 'its transcript could not be read',
};

export function OutboxList({ projectId, session, compact, empty }: { projectId?: string; session?: string; compact?: boolean; empty?: string }) {
  const orch = useApp((s) => s.orch);
  const orchRev = useApp((s) => s.orchRev);
  const bumpOrch = useApp((s) => s.bumpOrch);
  const openAgents = useApp((s) => s.openAgents);
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const [items, setItems] = useState<DispatchView[] | undefined>();
  const [err, setErr] = useState<string | undefined>();

  const load = useCallback(async () => {
    try {
      const next = await api.dispatches({ projectId, session });
      setItems(next);
      setErr(undefined);
      return next;
    } catch (e) {
      setErr((e as Error).message);
      return undefined;
    }
  }, [projectId, session]);

  useEffect(() => {
    if (!orch) return;
    let alive = true;
    let timer = 0;
    const tick = async () => {
      if (!alive) return;
      const next = await load();
      // quicker while something is on its way, so "being sent" turns into what happened without a wait
      const moving = next?.some((d) => d.state === 'approved' || d.state === 'dispatching' || (d.state === 'acknowledged' && d.work.state !== 'replied' && !d.resolution && Date.now() - Date.parse(d.updatedAt) < 120_000));
      if (alive) timer = window.setTimeout(tick, moving ? 1500 : 6000);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [load, orch, orchRev]);

  if (!orch) return null;

  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      bumpOrch();
      await load();
    } catch (e) {
      toast(`${label} failed: ${(e as ApiError).message}`, (e as ApiError).status === 409 ? 'warn' : 'danger');
    }
  };
  const resolve = async (d: DispatchView, state: 'resolved' | 'blocked') => {
    const r = await ask({ title: state === 'resolved' ? 'Mark resolved?' : 'Mark blocked?', message: 'Your verdict is recorded as yours. It does not change what was delivered.', confirmLabel: state === 'resolved' ? 'Resolved' : 'Blocked', input: { label: 'Note (optional)', placeholder: state === 'blocked' ? 'What is in the way' : 'What came of it' } });
    if (r.ok) await act('Saving the verdict', () => api.dispatchResolve(d.id, state, r.value?.trim() || undefined));
  };

  const shown = (items ?? []).slice(0, compact ? 6 : 20);
  return (
    <div className="ob-list">
      {err && !items ? <div className="pj-none">{err}</div> : null}
      {items && !items.length ? <div className="pj-none">{empty ?? 'No review requests or handoffs yet.'}</div> : null}
      {shown.map((d) => (
        <div key={d.id} className={`ob-item o-${d.outcome}`} data-dispatch={d.id}>
          <div className="ob-top">
            <span className={`ob-chip o-${d.outcome}`}>{OUTCOME_LABEL[d.outcome]}</span>
            <span className="ob-what">
              {entryName(d)} to{' '}
              <button className="pj-link" onClick={() => openAgents(projectId ? { projectId } : null, d.target.key)} title="Open the receiving session">
                {d.target.title}
              </button>
              {d.source.key ? (
                <>
                  {' '}
                  from{' '}
                  <button className="pj-link" onClick={() => openAgents(projectId ? { projectId } : null, d.source.key)} title="Open the source session">
                    {d.source.label}
                  </button>
                </>
              ) : null}
            </span>
            <span className="grow" />
            <time className="faint tiny" title={d.createdAt}>
              {relTime(d.updatedAt)}
            </time>
          </div>
          <div className="ob-detail tiny">
            <span className={`ob-state s-${d.state}`}>{STATE_TEXT[d.state]}</span>
            {WORK_TEXT[d.work.state] ? <span> · {WORK_TEXT[d.work.state]}</span> : null}
            {d.queue && d.state === 'approved' ? <span> · {d.queue.detail}</span> : null}
            {d.stateReason && (d.state === 'held' || d.state === 'failed' || d.state === 'delivery-unknown') ? <div className="ob-reason">{d.stateReason}</div> : null}
            {d.work.replyExcerpt && !compact ? <div className="ob-reply">“{d.work.replyExcerpt}”</div> : null}
            {d.refs?.strength === 'qualified' ? <div className="sw-warn-note">Some repository details only name files whose contents weren’t read. {d.refs.omittedFiles ? `${d.refs.omittedFiles} files were too large to read. ` : ''}Check the details before you approve.</div> : null}
            {d.refs?.staleAt ? <div className="sw-warn-note">These details are out of date. {d.refs.staleReason}</div> : null}
            {d.refs ? <details className="managed-evidence"><summary>Repository details · {d.refs.strength ?? 'qualified'} · {d.refs.files?.length ?? 0} entries</summary><div>{d.refs.root} · {d.refs.branch ?? 'branch unknown'} · {d.refs.head ?? 'HEAD unavailable'}</div><small>Captured {d.refs.observedAt}. Fingerprint {d.refs.tree ?? 'unavailable'}.</small><ul>{d.refs.files?.map(f => <li key={f.path}><code>{f.path}</code> · {f.status} · {f.strength ?? 'content'}{f.omission ? ` · ${f.omission}` : ''}</li>)}</ul>{d.refs.omittedFiles ? <p>{d.refs.omittedFiles} additional entries were outside the bounded manifest.</p> : null}</details> : null}
            {d.resolution ? <div className="faint">Your verdict: {d.resolution.state}{d.resolution.note ? ` — ${d.resolution.note}` : ''}</div> : null}
            {!compact ? <div className="faint">Runs with {d.permissions}. {d.receipts.at(-1) ? `Last evidence: ${d.receipts.at(-1)!.detail} (${d.receipts.at(-1)!.source})` : ''}</div> : null}
          </div>
          <div className="ob-actions">
            {d.state === 'pending-approval' ? (
              <button className="btn sm primary" onClick={() => void confirmDispatch(d).then(() => (bumpOrch(), load()))}>
                <SendHorizontal size={12} /> Review and send
              </button>
            ) : null}
            {d.state === 'held' ? (
              <button className="btn sm" onClick={() => void act('Reviewing again', async () => {
                if (d.kind === 'handoff' || d.origin === 'agent-assisted') { useApp.getState().setModal({ kind: 'handoff', projectId: d.projectId, sourceKey: d.source.key, targetKey: d.target.key, mode: 'handoff', text: d.text }); return; }
                const r = await api.dispatchRefresh(d.id);
                if (r.state === 'pending-approval') await confirmDispatch(r);
              })}>
                <RefreshCw size={12} /> {d.kind === 'handoff' || d.origin === 'agent-assisted' ? (isReviewRequest(d) ? 'Open a fresh review request' : 'Open a fresh handoff') : 'Review again'}
              </button>
            ) : null}
            {d.state === 'delivery-unknown' ? (
              <>
                <button className="btn sm" onClick={() => void act('Checking', () => api.dispatchReconcile(d.id))} title="Look for it in the other conversation. Nothing is sent.">
                  <Search size={12} /> Check again
                </button>
                <button className="btn sm ghost" onClick={() => void act('Saving', () => api.dispatchVerdict(d.id, true))} title="You saw it arrive">
                  <CheckCircle2 size={12} /> It arrived
                </button>
                <button className="btn sm ghost" onClick={() => void act('Saving', () => api.dispatchVerdict(d.id, false))} title="You checked and it did not arrive">
                  <XCircle size={12} /> It did not
                </button>
              </>
            ) : null}
            {(d.state === 'acknowledged' || d.state === 'failed' || d.state === 'delivery-unknown') && !d.resolution ? (
              <>
                <button className="btn sm ghost" onClick={() => void resolve(d, 'resolved')}>
                  <CheckCircle2 size={12} /> Resolved
                </button>
                <button className="btn sm ghost" onClick={() => void resolve(d, 'blocked')}>
                  <ShieldQuestion size={12} /> Blocked
                </button>
              </>
            ) : null}
            {d.canCancel ? (
              <button className="btn sm ghost" onClick={() => void confirmCancelPending().then((ok) => (ok ? act('Cancelling', () => api.dispatchCancel(d.id)) : undefined))}>
                <Ban size={12} /> Cancel
              </button>
            ) : null}
            {d.state === 'approved' && d.queue ? (
              <span className="tiny faint">
                <Clock size={11} /> queued
              </span>
            ) : null}
            <button className="btn sm ghost icon" onClick={() => openAgents(projectId ? { projectId } : null, d.target.key)} aria-label="Open the receiving session" title="Open the receiving session">
              <ArrowUpRight size={12} />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

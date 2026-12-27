import { useCallback, useEffect, useState } from 'react';
import { AlertOctagon, BellOff, Check, CheckCheck, CircleHelp, Eye, KeyRound, MessageSquareReply, PauseCircle, Radio, RotateCcw, SendHorizontal, ShieldCheck, Unplug } from 'lucide-react';
import type { AttentionItem, AttentionKind, AttentionReport } from '@shared/orchestration';
import { api, type ApiError } from '../api';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { confirmDispatch } from './confirm';
import { needMarksQuery } from '../queries/needMarks';

/**
 * What needs the owner, from recorded evidence: what happened, why he is needed, the evidence (its source and time) and
 * whether it was observed or inferred, with the actions that fit. Handled items stay listed under "Handled" and come
 * back only with new evidence. Nothing here sends anything without the usual confirmation.
 */

export const KIND_LABEL: Record<AttentionKind, string> = {
  'approval-needed': 'needs your confirmation',
  question: 'may be asking you',
  'review-ready': 'review ready',
  'unexpected-stop': 'stopped unexpectedly',
  'provider-limit': 'usage limit',
  'auth-failure': 'sign-in failed',
  disconnected: 'lost contact',
  'suspected-stall': 'may be stuck',
  'delivery-unknown': 'delivery unknown',
};

export function kindIcon(kind: AttentionKind, size = 13) {
  switch (kind) {
    case 'approval-needed':
      return <ShieldCheck size={size} />;
    case 'question':
      return <CircleHelp size={size} />;
    case 'review-ready':
      return <MessageSquareReply size={size} />;
    case 'provider-limit':
      return <PauseCircle size={size} />;
    case 'auth-failure':
      return <KeyRound size={size} />;
    case 'disconnected':
      return <Unplug size={size} />;
    case 'suspected-stall':
      return <Radio size={size} />;
    default:
      return <AlertOctagon size={size} />;
  }
}

export function kindTone(kind: AttentionKind): 'danger' | 'warn' | 'accent' {
  if (kind === 'auth-failure' || kind === 'provider-limit' || kind === 'unexpected-stop') return 'danger';
  if (kind === 'review-ready') return 'accent';
  return 'warn';
}

/** Polls the attention report for one project or all of them. Shared by the project page and Command. */
export function useAttention(projectId?: string): { report?: AttentionReport; reload: () => Promise<void> } {
  const orch = useApp((s) => s.orch);
  const orchRev = useApp((s) => s.orchRev);
  const [report, setReport] = useState<AttentionReport | undefined>();
  const reload = useCallback(async () => {
    try {
      setReport(await api.attention(projectId));
    } catch {
      // the panel keeps its last reading
    }
  }, [projectId]);
  useEffect(() => {
    if (!orch?.enabled) return;
    let alive = true;
    let timer = 0;
    const tick = async () => {
      if (!alive) return;
      await reload();
      if (alive) timer = window.setTimeout(tick, 15_000);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [reload, orch?.enabled, orchRev]);
  return { report, reload };
}

/**
 * What an attention item's own actions do, shared by the project page and the Needs-you bell (2026-11-03): Review and
 * send opens the usual confirmation (nothing is sent without it), Check again looks in the receiving transcript
 * (read-only), Follow up opens the handoff dialog.
 */
export function useAttentionActions(reload: () => Promise<void>) {
  const setModal = useApp((s) => s.setModal);
  const bumpOrch = useApp((s) => s.bumpOrch);
  const toast = useApp((s) => s.toast);
  const approve = async (item: AttentionItem) => {
    if (!item.dispatchId) return;
    try {
      const d = await api.dispatches({ projectId: item.projectId }).then((all) => all.find((x) => x.id === item.dispatchId));
      if (d) await confirmDispatch(d);
      bumpOrch();
      await reload();
    } catch (e) {
      toast((e as ApiError).message, 'danger');
    }
  };
  const reconcile = async (item: AttentionItem) => {
    if (!item.dispatchId) return;
    try {
      const d = await api.dispatchReconcile(item.dispatchId);
      toast(d.state === 'acknowledged' ? 'It arrived. It’s in the other conversation.' : d.stateReason ?? 'Still not known.', d.state === 'acknowledged' ? 'ok' : 'warn');
      bumpOrch();
      await reload();
    } catch (e) {
      toast((e as ApiError).message, 'danger');
    }
  };
  const followUp = (item: AttentionItem) => item.agentKey && setModal({ kind: 'handoff', mode: 'nudge', targetKey: item.agentKey, projectId: item.projectId });
  // a managed conversation that stopped at a limit (upgrade plan addition A): the dialog only; nothing is sent from here
  const carryOn = (item: AttentionItem) => { const id = item.agentKey?.split(':')[1]; if (id) setModal({ kind: 'carry-on', sessionId: id }); };
  return { approve, reconcile, followUp, carryOn };
}

export function AttentionList({ projectId, report, reload, max = 6 }: { projectId?: string; report?: AttentionReport; reload: () => Promise<void>; max?: number }) {
  const openAgents = useApp((s) => s.openAgents);
  const toast = useApp((s) => s.toast);
  const [showHandled, setShowHandled] = useState(false);
  const [all, setAll] = useState(false);
  const { approve, reconcile, followUp, carryOn } = useAttentionActions(reload);
  if (!report) return null;
  const open = report.items.filter((i) => !i.mark);
  const handled = report.items.filter((i) => i.mark);

  const mark = async (item: AttentionItem, state: 'acknowledged' | 'snoozed' | 'resolved' | 'open') => {
    try {
      await api.attentionMark(item.key, state);
      needMarksQuery.refresh();
      await reload();
    } catch (e) {
      toast((e as ApiError).message, 'danger');
    }
  };
  const openConversation = (item: AttentionItem) => item.agentKey && openAgents(projectId ? { projectId } : null, item.agentKey);

  const row = (item: AttentionItem) => (
    <li key={item.key} className={`at-item t-${kindTone(item.kind)} ${item.mark ? 'handled' : ''}`}>
      <span className="at-icon" aria-hidden>
        {kindIcon(item.kind)}
      </span>
      <span className="at-body">
        <span className="at-title">{item.title}</span>
        <span className="at-why">{item.why}</span>
        <span className="at-ev">
          {item.evidence.map((e, i) => (
            <span key={i}>
              {e.source}
              {e.at ? ` · ${relTime(e.at)}` : ''}
              {e.detail ? ` · ${e.detail}` : ''}
            </span>
          ))}
          <i className={`at-conf c-${item.confidence}`}>{item.confidence === 'inferred' ? 'a guess' : 'seen'}</i>
        </span>
        <span className="at-actions">
          {item.actions.includes('approve') ? (
            <button className="btn sm primary" onClick={() => void approve(item)}>
              <SendHorizontal size={12} /> Review and send
            </button>
          ) : null}
          {item.actions.includes('reconcile') ? (
            <button className="btn sm" onClick={() => void reconcile(item)} title="Look for it in the other conversation. This changes nothing.">
              Check again
            </button>
          ) : null}
          {item.agentKey && (item.actions.includes('open-conversation') || item.actions.includes('inspect') || item.actions.includes('open-native') || item.actions.includes('stop')) ? (
            <button className="btn sm ghost" onClick={() => openConversation(item)} title={item.actions.includes('stop') ? 'Open the conversation. Stop is there for a reply Lattice Aspect started.' : item.actions.includes('open-native') ? 'Open the conversation. Its app link is there.' : 'Open the conversation'}>
              <Eye size={12} /> Open
            </button>
          ) : null}
          {item.actions.includes('follow-up') && item.agentKey ? (
            <button className="btn sm ghost" onClick={() => followUp(item)}>
              Follow up…
            </button>
          ) : null}
          {item.actions.includes('carry-on') && item.agentKey ? (
            <button className="btn sm" onClick={() => carryOn(item)} title="Choose another AI tool to take the task. Nothing is sent until you confirm.">
              Carry on elsewhere…
            </button>
          ) : null}
          {item.mark ? (
            <button className="btn sm ghost" onClick={() => void mark(item, 'open')} title="Show it as needing you again">
              <RotateCcw size={12} /> Reopen
            </button>
          ) : (
            <>
              <button className="btn sm ghost" onClick={() => void mark(item, 'acknowledged')} title="Stop counting it until something new happens">
                <Check size={12} /> Seen
              </button>
              <button className="btn sm ghost" onClick={() => void mark(item, 'snoozed')} title="Hide it for four hours">
                <BellOff size={12} /> Snooze
              </button>
              <button className="btn sm ghost" onClick={() => void mark(item, 'resolved')} title="Mark it as dealt with">
                <CheckCheck size={12} /> Resolve
              </button>
            </>
          )}
        </span>
      </span>
    </li>
  );

  return (
    <div className="at-list">
      {report.unread.length ? <div className="at-unread tiny">Couldn’t read {report.unread.join(', ')} just now, so this list may be missing something.</div> : null}
      {open.length ? <ul className="at-items">{(all ? open : open.slice(0, max)).map(row)}</ul> : null}
      {open.length > max ? (
        <button className="pj-link tiny" onClick={() => setAll((v) => !v)} aria-expanded={all}>
          {all ? 'Show fewer' : `and ${open.length - max} more`}
        </button>
      ) : null}
      {handled.length ? (
        <button className="pj-link tiny" onClick={() => setShowHandled((v) => !v)} aria-expanded={showHandled}>
          Handled ({handled.length})
        </button>
      ) : null}
      {showHandled ? <ul className="at-items">{handled.slice(0, 12).map(row)}</ul> : null}
    </div>
  );
}

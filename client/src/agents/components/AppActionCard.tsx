import { useEffect, useRef, useState } from 'react';
import { appActionBody, appActionClosed, describeAppAction } from '@shared/components-app-action';
import type { ComponentView } from '@shared/components';
import { BrowsePath } from '../../setup/BrowsePath';
import { approved } from '../../setup/api';
import { api } from '../../api';
import type { AgentSummary } from '@shared/types';
import { managedApi } from '../managed-api';
import { EntityChip } from '../../ui/EntityChip';
import type { RendererProps } from './registry';

/**
 * An app action an agent proposed (approve or decline). Since 2026-12-01 (slice 2, Beautiful UI's RecommendationCard
 * anatomy; docs/UI-STANDARD.md "Decisions and questions"): "Approve this app action?" as the heading, the action's own
 * sentence with the thing it acts on as an entity chip, who proposed it and the target's id, the detail and the exact value
 * it would write in a recessed block, and Approve (primary) and Decline at the foot's right. No meter: it holds no
 * judgement. The presses, their ids and when each is offered are as before.
 */
export function AppActionCard({ view, sessionId, agentName, onView, blocked }: RendererProps) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [editingFolder, setEditingFolder] = useState(false);
  const [choices, setChoices] = useState<AgentSummary[]>(), [filter, setFilter] = useState(''), [selected, setSelected] = useState('');
  const pending = useRef(false);
  const request = useRef<{ rev: number; action: 'approve' | 'decline'; interactionId: string } | undefined>(undefined);
  // No secret in the component view, React state or conversation history. Remove
  // the temporary text when the card is hidden, switched, closed or unmounted.
  const receipt = useRef<HTMLDivElement>(null), output = useRef<HTMLElement>(null), feedback = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const panel = receipt.current;
    if (!panel) return;
    const hide = () => clearWebhookReceipt(panel);
    const visibility = () => { if (panel.ownerDocument.hidden) hide(); };
    panel.ownerDocument.addEventListener('visibilitychange', visibility);
    return () => { hide(); panel.ownerDocument.removeEventListener('visibilitychange', visibility); };
  }, [sessionId, view.id]);
  const parsed = appActionBody.safeParse(view.body);
  if (!parsed.success) return <p role="status">This app action could not be read.</p>;
  const body = parsed.data;
  const outside = body.watcher && 'outside' in body.watcher ? body.watcher.outside : undefined;
  const armingWebhook = outside?.source === 'webhook' && outside.action === 'arm';
  const last = view.interactions.filter(i => i.kind === 'action').at(-1);
  async function decide(action: 'approve' | 'decline') {
    if (pending.current || blocked || appActionClosed(view)) return;
    pending.current = true; setBusy(true); setError('');
    const prior = request.current;
    const input = prior?.rev === view.rev && prior.action === action ? prior : { rev: view.rev, action, interactionId: crypto.randomUUID() };
    request.current = input;
    try {
      if (armingWebhook && action === 'approve') {
        const panel = receipt.current;
        const { view: approvedView, webhookSecret } = await managedApi.approveWebhook(sessionId, view.id, input);
        onView(approvedView);
        if (webhookSecret && panel?.isConnected && receipt.current === panel && output.current && !panel.ownerDocument.hidden) {
          output.current.textContent = webhookSecret;
          panel.hidden = false;
          panel.querySelector('button')?.focus();
        }
      } else onView(await managedApi.actComponent(sessionId, view.id, input));
    }
    catch (e) {
      setError((e as Error).message);
      try { onView(await managedApi.component(sessionId, view.id)); } catch { /* The next press reuses its ID. */ }
    } finally { pending.current = false; setBusy(false); }
  }
  async function copySecret() {
    const target = output.current, status = feedback.current;
    if (!target?.textContent || !status) return;
    try {
      await target.ownerDocument.defaultView!.navigator.clipboard.writeText(target.textContent);
      if (target.textContent) status.textContent = 'Copied.';
    } catch { if (target.textContent) status.textContent = 'Select and copy the secret manually.'; }
  }
  async function reviseFolder(folder: string, newFolder?: string) {
    if (pending.current) throw new Error('The current review is still saving.');
    pending.current = true; setBusy(true); setError('');
    try { onView(await approved<ComponentView>('/api/setup/project-proposal-folder', { sessionId, componentId: view.id, rev: view.rev, folder, newFolder })); }
    finally { pending.current = false; setBusy(false); }
  }
  async function chooseConversation() {
    setError(''); setBusy(true);
    try {
      const list = (await api.agents()).agents.filter(a => !a.managedId && ['claude', 'codex', 'grok', 'antigravity'].includes(a.provider));
      setChoices(list); setFilter(body.value); setSelected('');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function reviewConversation() {
    setBusy(true); setError('');
    try {
      const next = await approved<ComponentView>('/api/conversation-access/select', { sessionId, componentId: view.id, rev: view.rev, target: selected });
      onView(next); setChoices(undefined);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const matches = choices?.filter(a => (a.title + ' ' + a.provider + ' ' + a.key).toLowerCase().includes(filter.toLowerCase()));
  const closed = appActionClosed(view);
  return <section className={`cmp-card aa dq${closed ? ' s-acted' : ' s-open'}`} aria-label="Review app action">
    <div className="cmp-body">
      <p className="dq-title">Approve this app action?</p>
      <p className="dq-line"><SentenceWithTarget text={describeAppAction(body)} target={body.targetName} /></p>
      <p className="cmp-note">Proposed by {agentName} · Target ID · {body.targetId}</p>
    </div>
    <div className="cmp-body aa-detail">
    {body.detail ? <p>{body.detail}</p> : null}
    {body.operation === 'new_project' && !appActionClosed(view) && <BrowsePath disabled={busy || !!blocked} initialPath={body.value || undefined} onEditing={setEditingFolder} onNewFolder={reviseFolder}
      onPick={folder => { void reviseFolder(folder).catch(e => setError((e as Error).message)); }} />}
    {body.operation === 'conversation_access' && !appActionClosed(view) && (matches ? <fieldset disabled={busy || !!blocked}>
      <legend>Choose one native conversation</legend>
      <label>Filter by title, tool or session ID<input value={filter} onChange={e => { setFilter(e.target.value); setSelected(''); }} /></label>
      <label>Conversation<select value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">Select a conversation</option>{matches.map(a => <option key={a.key} value={a.key}>{a.title} · {a.send.some(s => s.mode === 'queue' || s.mode === 'continue') ? 'Can receive a reply' : 'Read only'} · {a.key}</option>)}
      </select></label>
      {!matches.length && <p role="status">No matches. Try a shorter part of the title.</p>}
      <button type="button" className="btn sm" disabled={!selected} onClick={() => void reviewConversation()}>Review this conversation</button>
      <button type="button" className="btn ghost sm" onClick={() => setChoices(undefined)}>Cancel selection</button>
    </fieldset> : <button type="button" className="btn sm" disabled={busy || !!blocked} onClick={() => void chooseConversation()}>Choose conversation</button>)}
    {body.label && <p>{body.label}</p>}
    {body.value ? <pre className="rq-detail aa-value">{body.value}</pre> : null}
    {last ? <p role="status">{last.status === 'recorded' ? 'Click recorded. Check the target before you do anything else.' : last.reason || last.outcome?.result || last.text}</p> : null}
    {armingWebhook && <div key={view.id} ref={receipt} hidden className="watch-outside-fields">
      <p>Copy this webhook secret now. Once hidden, it cannot be shown again.</p>
      <code className="watch-hook-path" ref={output} />
      <div className="watch-outside-buttons">
        <button type="button" className="btn sm" onClick={() => void copySecret()}>Copy webhook secret</button>
        <button type="button" className="btn sm" onClick={() => clearWebhookReceipt(receipt.current)}>Hide webhook secret</button>
      </div>
      <span ref={feedback} role="status" />
    </div>}
    {blocked || error ? <p role="alert">{blocked || error}</p> : null}
    </div>
    {/* the foot: no meter (this card holds no judgement of its own); Decline beside Approve, Approve at the right */}
    {closed ? null : <div className="cmp-foot dq-foot"><span className="dq-foot-meter" /><div className="dq-actions dq-from-right"><button className="btn sm primary" disabled={busy || !!blocked || editingFolder || body.folderSource === 'choose' || !!choices || (body.operation === 'conversation_access' && body.targetId === 'choose')} onClick={() => void decide('approve')}>Approve</button>
      <button className="btn sm ghost" disabled={busy || !!blocked} onClick={() => void decide('decline')}>Decline</button></div></div>}
  </section>;
}

function clearWebhookReceipt(panel: HTMLDivElement | null) {
  if (!panel) return;
  panel.hidden = true;
  for (const element of panel.querySelectorAll('code, [role="status"]')) element.textContent = '';
}

/** The action's sentence (describeAppAction, its words unchanged) with the thing it acts on drawn as an entity chip where
 * its name appears; the plain sentence when the name is not in it. */
function SentenceWithTarget({ text, target }: { text: string; target: string }) {
  const at = target ? text.indexOf(target) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<EntityChip name={target} />{text.slice(at + target.length)}</>;
}

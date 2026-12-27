import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRightLeft, BookOpen, Eye, GitBranch, PauseCircle, RefreshCw, SendHorizontal } from 'lucide-react';
import type { ManagedAction, ManagedConfig, ManagedSession, RuntimeCatalog } from '@shared/unified';
import { effortChoice } from '@shared/unified';
import { defaultEffortChoice, modelChoice, startingModel } from '@shared/cli-defaults';
import type { DispatchView } from '@shared/orchestration';
import { HANDOFF_HEADER } from '@shared/orchestration';
import { describeAccess } from '@shared/access';
import { LOCAL_RUNTIME_LABEL, localRuntimeOf, localRuntimeOfModel } from '@shared/local-runtimes';
import { limitEvidence, limitWords, providerOfRuntime, runtimeName, type CarryOnOffer, type LimitFinding } from '@shared/limits';
import type { RuntimeKey } from '@shared/runtimes';
import { api, type ApiError } from '../api';
import { useApp } from '../store';
import { Modal } from '../components/ui';
import { dock } from '../workspaces/dock';
import { confirmDispatch } from '../orchestration/confirm';
import { configFrom, draftOf, newDraft, PermissionsChips, PermissionsEditor, stampedFrom, type PermissionDraft } from '../teams/permissions';
import { managedApi, sessionQuery } from './managed-api';
import { providerName } from './capability';
import { ProviderMark } from './AgentsView';

/**
 * Carry on when a limit is hit (upgrade plan addition A, 2026-11-11), in the conversation where the turn stopped and as a
 * dialog. The notice says which limit, whose, and when it resets when that is known: a time, never a countdown. The
 * dialog names the runtimes that can take the task on this PC now, one sentence each, and the owner sets up the agent
 * that takes it (model and permissions in the cards' words) and edits the handoff. Its button creates that agent and
 * prepares the handoff in the outbox; nothing is sent until the owner confirms it there, as every handoff.
 */

/** The newest send of a conversation and the limit it stopped at, as the service reads it (limitOf). */
export function currentLimit(actions: readonly ManagedAction[]): { action: ManagedAction; limit: LimitFinding } | undefined {
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]!;
    if (a.kind !== 'send') continue;
    return a.limit ? { action: a, limit: a.limit } : undefined;
  }
  return undefined;
}

/** "Claude", or "Local · Hermes": the runtime as the conversation names it. */
export function sessionRuntimeName(s: Pick<ManagedSession, 'provider' | 'config'>): string {
  return s.provider === 'local' ? `${providerName('local')} · ${LOCAL_RUNTIME_LABEL[localRuntimeOf(s.config)]}` : providerName(s.provider);
}

const DISPATCH_WORDS: Record<string, string> = { 'pending-approval': 'waiting for your confirmation', approved: 'confirmed, waiting for a free slot', dispatching: 'being sent', acknowledged: 'sent', held: 'on hold', cancelled: 'cancelled', failed: 'not delivered', 'delivery-unknown': 'delivery unknown' };

function HandedTo({ dispatchId, title, label, sessionKey }: { dispatchId: string; title: string; label: string; sessionKey: string }) {
  const [entry, setEntry] = useState<DispatchView>();
  useEffect(() => { let live = true; void api.dispatch(dispatchId).then((d) => { if (live) setEntry(d); }).catch(() => undefined); return () => { live = false; }; }, [dispatchId]);
  return <div className="co-handed"><ArrowRightLeft size={12} aria-hidden /> <span>Handed to {label} · {title}{entry ? ` (${DISPATCH_WORDS[entry.state] ?? entry.state})` : ''}</span><button className="btn ghost sm" onClick={() => dock.open('conversation', { sessionKey, title })}><Eye size={12} /> Open</button></div>;
}

/** The notice under the conversation's messages; shown while its newest send is the one that stopped at the limit. */
export function LimitNotice({ session, actions }: { session: ManagedSession; actions: readonly ManagedAction[] }) {
  const setModal = useApp((s) => s.setModal);
  const found = currentLimit(actions);
  if (!found) return null;
  const f = found.limit, said = limitWords(f, { name: sessionRuntimeName(session) });
  return <section className="sw-warn-note co-note" role="status" aria-label="Limit reached">
    <div className="co-note-head"><PauseCircle size={14} aria-hidden /><strong>{said.title}.</strong></div>
    <p>{said.detail}{said.reset ? <> <span className="co-reset">{said.reset}</span></> : null}</p>
    <details><summary>Where this comes from</summary><p className="faint">{limitEvidence(f)}</p>{f.words ? <blockquote className="co-words">{f.words}</blockquote> : null}</details>
    {f.handedTo?.map((h) => <HandedTo key={h.dispatchId} dispatchId={h.dispatchId} title={h.title} label={runtimeName(h.runtime)} sessionKey={h.key} />)}
    {session.archivedAt ? null : <div className="managed-actions"><button className="btn sm" onClick={() => setModal({ kind: 'carry-on', sessionId: session.id })}><ArrowRightLeft size={13} /> {f.handedTo?.length ? 'Carry on elsewhere again…' : 'Carry on elsewhere…'}</button><span className="faint">{f.kind === 'context' ? 'Opens the choices; nothing is sent until you confirm.' : 'Shows the choices. Nothing is sent until you confirm, and this conversation stays as it is.'}</span></div>}
  </section>;
}

export function CarryOnDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  const bumpOrch = useApp((s) => s.bumpOrch);
  const [offer, setOffer] = useState<CarryOnOffer>();
  const [runtime, setRuntime] = useState<RuntimeKey>();
  const [text, setText] = useState(''), generated = useRef('');
  const [fresh, setFresh] = useState<string>();
  const [catalog, setCatalog] = useState<RuntimeCatalog>();
  const [model, setModel] = useState(''), [effort, setEffort] = useState('');
  const [perm, setPerm] = useState<PermissionDraft>();
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [err, setErr] = useState<string>();
  const key = useRef(crypto.randomUUID());
  const choice = offer?.choices.find((c) => c.runtime === runtime && c.available);
  const provider = runtime ? providerOfRuntime(runtime) : undefined;
  const localRuntime = choice?.localRuntime;

  // the offer, and a draft for the chosen runtime (its budget and name are in the draft); an edited text is kept
  const load = async (want?: RuntimeKey) => {
    setLoading(true); setErr(undefined);
    try {
      const o = await managedApi.carryOnOffer(sessionId, want);
      setOffer(o);
      const pick = o.draft?.runtime ?? o.choices.find((c) => c.available)?.runtime;
      setRuntime(pick);
      if (o.draft) {
        const edited = text !== '' && text !== generated.current;
        if (edited) setFresh(o.draft.text); else { setText(o.draft.text); setFresh(undefined); }
        generated.current = o.draft.text;
      }
    } catch (e) { setErr((e as Error).message); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // the chosen runtime's models and its new-agent permissions (the owner's starting point from Settings, as New agent)
  useEffect(() => {
    if (!provider) return;
    let live = true;
    key.current = crypto.randomUUID();
    setCatalog(undefined); setModel(''); setEffort('');
    setPerm(newDraft(provider, localRuntime === 'hermes' ? { localRuntime: 'hermes', network: 'on' } : undefined));
    void managedApi.catalog(provider).then((c) => { if (!live) return; setCatalog(c); setModel(startingModel(c, { offered: c.models.filter((m) => provider !== 'local' || localRuntimeOfModel(m.id) === (localRuntime ?? 'strata')) })); }).catch((e) => { if (live) setErr((e as Error).message); });
    return () => { live = false; };
  }, [provider, localRuntime]);

  const models = provider === 'local' ? catalog?.models.filter((m) => localRuntimeOfModel(m.id) === (localRuntime ?? 'strata')) : catalog?.models;
  const config: ManagedConfig | undefined = provider && perm && model ? { ...configFrom(provider, { model, ...(effort ? { effort } : {}) }, perm), ...(provider === 'local' && localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) } : undefined;
  const summary = useMemo(() => (provider && perm ? describeAccess({ provider, config: stampedFrom(provider, { model: model || 'model' }, perm), cwd: 'its work folder' }) : undefined), [provider, perm, model]);
  const tooLong = !!(choice && text.trim().length > choice.budget);
  const canSend = !!(offer && !offer.outboxOff && choice && config && text.trim() && !tooLong && !busy && !loading && fresh === undefined);

  const choose = (r: RuntimeKey) => { if (r === runtime) return; setRuntime(r); void load(r); };
  const samePermissions = () => { if (provider && offer) setPerm(draftOf(provider, { ...offer.sourcePermissions, ...(provider === 'local' && localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) })); };

  const send = async () => {
    if (!canSend || !runtime || !config || !offer) return;
    setBusy(true); setErr(undefined);
    try {
      const { session, dispatch } = await managedApi.carryOn(sessionId, { idempotencyKey: key.current, runtime, config, text: text.trim(), ...(offer.draft?.objective ? { objective: offer.draft.objective } : {}), ...(offer.draft?.tree ? { tree: offer.draft.tree } : {}) });
      sessionQuery(sessionId).refresh();
      const done = await confirmDispatch(dispatch);
      bumpOrch();
      if (!done) { toast(`${choice!.label} agent created. The handoff is saved in the outbox, not sent. Review and send it there when you’re ready.`, 'info'); onClose(); return; }
      toast(done.state === 'held' ? `On hold: ${done.stateReason ?? 'needs reviewing again'}` : done.queue ? 'Confirmed, waiting for a free slot' : 'Confirmed, sending', done.state === 'held' ? 'warn' : 'ok');
      dock.open('conversation', { sessionKey: session.key, title: session.title });
      onClose();
    } catch (e) {
      // a refused hand-over takes back the agent it made (the server's withdraw), so a retry with the same key makes one
      // again and never a second (review of addition A: a new key on every refusal added an agent each time). Only a key
      // that already names another request (CONFLICT: an entry or an agent an earlier try left) needs a new one
      const ae = e as ApiError;
      if (ae.code === 'CONFLICT') key.current = crypto.randomUUID();
      setErr(ae.message);
    } finally { setBusy(false); }
  };

  const f = offer?.finding;
  const said = f && offer ? limitWords(f, { name: offer.provider === 'local' ? `Local · ${LOCAL_RUNTIME_LABEL[f.runtime === 'local-hermes' ? 'hermes' : 'strata']}` : providerName(offer.provider) }) : undefined;
  const available = offer?.choices.filter((c) => c.available) ?? [];
  const unavailable = offer?.choices.filter((c) => !c.available) ?? [];
  const verified = offer?.draft?.facts.filter((x) => x.basis === 'verified') ?? [];
  const claimed = offer?.draft?.facts.filter((x) => x.basis === 'transcript') ?? [];

  return <Modal title="Carry on elsewhere" size="wide" onClose={onClose} footer={<>
    <span className="tiny faint">Creates the agent you set up here and puts the handoff in the outbox. Nothing is sent until you confirm it, and the conversation that stopped stays as it is.</span>
    <span className="grow" />
    <button className="btn ghost" onClick={onClose}>Cancel</button>
    <button className="btn primary" disabled={!canSend} onClick={() => void send()} data-testid="carry-on-send"><SendHorizontal size={13} /> Create and review…</button>
  </>}>
    <div className="ho-grid co-grid">
      <div className="ho-side">
        {said ? <div className="co-limit"><strong>{said.title}.</strong> <span>{said.detail}</span>{said.reset ? <span className="co-reset"> {said.reset}</span> : null}</div> : <div className="faint">{loading ? 'Reading what can take it…' : null}</div>}
        {f ? <details className="co-from"><summary>Where this comes from</summary><p className="faint">{limitEvidence(f)}</p>{f.words ? <blockquote className="co-words">{f.words}</blockquote> : null}</details> : null}
        {offer?.outboxOff ? <div className="sw-warn-note" role="status">{offer.outboxOff}</div> : null}
        {offer?.none ? <div className="sw-warn-note" role="status">{offer.none}</div> : null}
        {available.length ? <div className="field"><span className="label">Who takes it</span>
          <div className="co-choices" role="radiogroup" aria-label="Who takes it">{available.map((c) => <button key={c.runtime} type="button" role="radio" aria-checked={runtime === c.runtime} className={`co-choice${runtime === c.runtime ? ' on' : ''}`} disabled={busy} onClick={() => choose(c.runtime)}>
            <span className="co-choice-h"><ProviderMark p={c.provider} size={12} /> <b>{c.label}</b>{c.signedIn === 'unknown' ? <span className="faint"> · sign-in not known</span> : null}</span>
            <span className="co-choice-s">{c.sentence}</span>
          </button>)}</div></div> : null}
        {unavailable.length ? <details className="co-unavailable"><summary>Not available now ({unavailable.length})</summary>{unavailable.map((c) => <div key={c.runtime} className="tiny"><b>{c.label}</b>: {c.why}</div>)}</details> : null}
        {choice && provider ? <>
          <div className="new-agent-tuning">
            {models?.length ? <label>Model<select value={model} onChange={(e) => { setModel(e.target.value); setEffort(''); }}>{models.map((m) => <option key={m.id} value={m.id}>{modelChoice(catalog, m)}</option>)}</select></label> : <label>Model<input value={model} onChange={(e) => setModel(e.target.value)} placeholder={catalog ? 'Type a model this AI tool accepts' : 'Loading models…'} /></label>}
            <label>Reasoning<select value={effort} onChange={(e) => setEffort(e.target.value)}><option value="">{provider ? defaultEffortChoice(provider, catalog, model) : 'AI tool’s default'}</option>{(() => { const m = catalog?.models.find((x) => x.id === model); return m?.efforts.map((v) => <option key={v} value={v}>{effortChoice(m, v)}</option>); })()}</select></label>
          </div>
          <div className="field"><span className="label">Its permissions</span>
            {summary ? <PermissionsChips summary={summary} /> : null}
            <button className="pj-link tiny co-same" type="button" onClick={samePermissions} title="Uses the role, files, network and approvals of the conversation that stopped, as far as this AI tool can keep to them here. Only applied when you click it.">Use the same permissions as the conversation that stopped</button>
            {perm ? <details className="co-perm"><summary>Change its permissions</summary><PermissionsEditor key={runtime} provider={provider} value={perm} onChange={setPerm} compact /></details> : null}
          </div>
        </> : null}
        {offer?.draft ? <div className="ho-facts">
          <div className="ho-facts-h"><GitBranch size={12} aria-hidden /> Checked by Lattice Aspect</div>
          {verified.length ? verified.map((x, i) => <div key={i} className="tiny">{x.text}</div>) : <div className="tiny faint">No repository facts (not a git folder Lattice Aspect could read).</div>}
          <div className="ho-facts-h"><BookOpen size={12} aria-hidden /> From the conversation's own record (claims, not verified)</div>
          {claimed.length ? claimed.map((x, i) => <div key={i} className="tiny">{x.text}</div>) : <div className="tiny faint">Nothing to quote yet.</div>}
          {offer.draft.warnings.map((w, i) => <div key={i} className="tiny ho-warn">{w}</div>)}
        </div> : null}
      </div>
      <div className="ho-main">
        <div className="ho-header" title="Every handoff starts with this line. You can’t remove it.">{HANDOFF_HEADER}</div>
        {fresh !== undefined ? <div className="ho-warn" role="alert"><p>The draft for {choice?.label ?? 'this runtime'} changed. Your edited text is kept; choose which to send.</p><button className="btn sm" onClick={() => { setText(fresh); generated.current = fresh; setFresh(undefined); }}>Use the new draft</button><button className="btn sm ghost" onClick={() => setFresh(undefined)}>Keep my edited text</button></div> : null}
        <textarea className="textarea mono ho-text" value={text} onChange={(e) => setText(e.target.value)} placeholder={loading ? 'Drafting…' : offer?.none ? 'Nothing can take it now.' : 'The draft appears here.'} aria-label="Handoff" rows={18} disabled={!choice} />
        <div className="row tiny faint"><span className={tooLong ? 'ho-warn' : undefined}>{text.length.toLocaleString()} / {(choice?.budget ?? offer?.draft?.budget ?? 8000).toLocaleString()} characters{choice && choice.budget < 8000 ? `, what ${choice.label} is given at most` : ''}{tooLong ? '. Shorten it to send.' : ''}</span><span className="grow" />
          <button className="btn sm ghost" onClick={() => void load(runtime)} disabled={loading || busy} title="Read the repository and the conversation again, keeping an edited text"><RefreshCw size={12} className={loading ? 'spin' : undefined} /> Refresh facts</button>
        </div>
        {err ? <div className="ho-err">{err}</div> : null}
      </div>
    </div>
  </Modal>;
}

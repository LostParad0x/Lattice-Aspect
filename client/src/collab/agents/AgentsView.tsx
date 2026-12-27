import { useId } from 'react';
import { ChevronDown, ChevronRight, Pause, Play, RotateCcw, Send, Square } from 'lucide-react';
import { AGENT_LIMITS, WORK_CATEGORIES, WORK_CATEGORY_LABEL, type OfferView, type PlanEntry, type ReceiptView, type RunView, type UsageView, type WorkCategory } from '@shared/collab/agents';
import { agentKey } from '@shared/collab/ids';
import type { CollabPersonView } from '@shared/collab/api';
import { AgentMark } from '../../teams/identity';
import { StateTag } from '../ProjectsView';
import { idSlot, shortId } from '../words';
import type { Refusal } from '../flows';
import { Device, RefusalBanner, Who } from '../tabkit/ui';
import { agoWords } from '../tabkit/words';
import type { TermsInput } from './api';
import { USAGE_CHOICES, termsEditable, type WorkForm } from './flows';
import { CANCELLABLE, PLAN_WORDS, RUN_TONE, USAGE_SHARE_WORDS, offerState, reasonWords, retryOffered, runMeaning, scopeWords, sourceWords, stateLabel, unknownOutcome, usageLines } from './words';

/**
 * The agents tab's screens (package P3), pure: everything comes in as props and every action goes out as a callback, so
 * they render the same in the tab and in the tests. An agent carries its identity mark (its hue on the mark only, with its
 * name in text beside it); a person is the name they chose beside their short id; every state is said in words.
 */

type People = Map<string, CollabPersonView>;

/** An agent: its mark and its name (text, never markup), the same mark wherever the same agent appears. */
export function AgentName({ agent, label }: { agent: OfferView['ref']; label: string }) {
  return <span className="p3-agent"><AgentMark slot={idSlot(agentKey(agent))} size={11} label={`Agent ${label}`} /><b>{label}</b></span>;
}

const deviceWord = (deviceId: string, thisDevice: string | null) => (deviceId === thisDevice ? 'this PC' : `device ${shortId(deviceId)}`);

export interface OfferCardProps {
  offer: OfferView;
  people: People;
  me: string | null;
  thisDevice: string | null;
  busy?: boolean;
  onEdit: () => void;
  onPause: (paused: boolean) => void;
  onAsk: () => void;
  /** Package W1: withdraw it from the project (only for an agent of this PC's person on this PC). */
  onWithdraw?: () => void;
}

/** One offered agent: who owns it, where it runs, its runtime, capacity, what it may do, and paused or available. */
export function OfferCard({ offer, people, me, thisDevice, busy, onEdit, onPause, onAsk, onWithdraw }: OfferCardProps) {
  const st = offerState(offer);
  const editable = termsEditable(offer);
  return <li className="p3-offer">
    <div className="p3-row-head">
      <AgentName agent={offer.ref} label={offer.label} />
      <StateTag tone={st.tone} label={st.label} />
      <span className="grow" />
      {offer.termsSet && !offer.paused ? <button className="btn sm" onClick={onAsk} aria-label={`Ask ${offer.label} for work`}><Send size={12} aria-hidden /> Ask for work</button> : null}
    </div>
    <dl className="p3-facts">
      <dt>Owner</dt><dd><Who personId={offer.ref.personId} people={people} me={me} /></dd>
      <dt>Runs on</dt><dd><Device deviceId={offer.ref.deviceId} here={offer.ref.deviceId === thisDevice || offer.here} /></dd>
      <dt>Runtime</dt><dd>{offer.runtime}{offer.provider ? <span className="faint"> · provider {offer.provider}</span> : null}</dd>
      <dt>Capacity</dt><dd>{offer.termsSet ? `${offer.capacity} at once · ${offer.active} running${offer.queued ? `, ${offer.queued} queued` : ''}` : '–'}</dd>
      <dt>May do</dt><dd>{offer.termsSet ? offer.categories.map((c) => WORK_CATEGORY_LABEL[c]).join(', ') : 'Nothing yet'}</dd>
      <dt>Where</dt><dd>{offer.termsSet ? offer.scopes.map(scopeWords).join(', ') : '–'}</dd>
      {offer.termsSet ? <><dt>Per run</dt><dd>at most {offer.maxTurns} turns, {offer.maxHops === 0 ? 'no hand-ons' : `${offer.maxHops} hand-on${offer.maxHops === 1 ? '' : 's'}`}</dd></> : null}
      {offer.termsSet ? <><dt>Usage</dt><dd>{USAGE_SHARE_WORDS[offer.usageShare]}</dd></> : null}
    </dl>
    {!offer.termsSet ? <p className="p3-note">{st.detail}</p> : null}
    {editable ? <div className="tl-row p3-owner-actions">
      <button className="btn sm" onClick={onEdit} disabled={busy}>{offer.termsSet ? 'Change what it may do…' : 'Set what it may do…'}</button>
      {offer.termsSet ? <button className="btn sm ghost" onClick={() => onPause(!offer.paused)} disabled={busy} aria-label={offer.paused ? `Resume ${offer.label}` : `Pause ${offer.label}`}>{offer.paused ? <><Play size={12} aria-hidden /> Resume</> : <><Pause size={12} aria-hidden /> Pause</>}</button> : null}
      {onWithdraw ? <button className="btn sm ghost" onClick={onWithdraw} disabled={busy} aria-label={`Withdraw ${offer.label} from this project`}>Withdraw…</button> : null}
    </div> : <p className="p3-readonly">{offer.mine ? 'This is your agent on another device: change its terms on the PC that runs it.' : 'Only its owner can change what it may do.'}</p>}
  </li>;
}

export interface TermsFormProps {
  offer: OfferView;
  terms: TermsInput;
  problems: readonly string[];
  refusal: Refusal | null;
  onTerms: (t: TermsInput) => void;
}

/** The owner's terms for one of their agents: provider, capacity, kinds of work, where, limits, pause and usage sharing. */
export function TermsForm({ offer, terms, problems, refusal, onTerms }: TermsFormProps) {
  const id = useId();
  const set = (p: Partial<TermsInput>) => onTerms({ ...terms, ...p });
  const toggle = (c: WorkCategory) => set({ categories: terms.categories.includes(c) ? terms.categories.filter((x) => x !== c) : [...terms.categories, c] });
  return <div className="shp-form p3-terms">
    <p>What <b>{offer.label}</b> may do in this project when another member asks. Its sign-in and its provider stay on this PC. A member’s request never widens these terms.</p>
    <div className="p3-grid2">
      <div className="field"><label className="label" htmlFor={`${id}-prov`}>Provider</label><input id={`${id}-prov`} className="input" value={terms.provider} onChange={(e) => set({ provider: e.target.value.trim() })} spellCheck={false} /></div>
      <div className="field"><label className="label" htmlFor={`${id}-cap`}>Runs at once</label><input id={`${id}-cap`} className="input" type="number" min={1} max={AGENT_LIMITS.capacityMax} value={terms.capacity} onChange={(e) => set({ capacity: Number(e.target.value) })} /></div>
      <div className="field"><label className="label" htmlFor={`${id}-turns`}>Replies per run, at most</label><input id={`${id}-turns`} className="input" type="number" min={1} max={AGENT_LIMITS.turnsMax} value={terms.maxTurns} onChange={(e) => set({ maxTurns: Number(e.target.value) })} /></div>
      <div className="field"><label className="label" htmlFor={`${id}-hops`}>Hand-ons, at most</label><input id={`${id}-hops`} className="input" type="number" min={0} max={AGENT_LIMITS.hopsMax} value={terms.maxHops} onChange={(e) => set({ maxHops: Number(e.target.value) })} /></div>
    </div>
    <fieldset className="shp-fieldset"><legend className="label">Kinds of work</legend>
      <div className="p3-checks">{WORK_CATEGORIES.map((c) => <label key={c} className="shp-choice"><input type="checkbox" checked={terms.categories.includes(c)} onChange={() => toggle(c)} /><span><b>{WORK_CATEGORY_LABEL[c]}</b>{c === 'publish' || c === 'deploy' ? <span className="faint"> · also needs your grant each time</span> : null}</span></label>)}</div>
    </fieldset>
    <fieldset className="shp-fieldset"><legend className="label">Where in the project</legend>
      {terms.scopes.map((s) => <label key={s} className="shp-choice"><input type="checkbox" checked disabled={terms.scopes.length === 1} onChange={() => set({ scopes: terms.scopes.filter((x) => x !== s) })} /><span>{scopeWords(s)}{terms.scopes.length === 1 ? <span className="faint"> · at least one place is needed</span> : null}</span></label>)}
    </fieldset>
    <fieldset className="shp-fieldset"><legend className="label">Usage others see</legend>
      {USAGE_CHOICES.map((u) => <label key={u.value} className="shp-choice"><input type="radio" name={`${id}-usage`} checked={terms.usageShare === u.value} onChange={() => set({ usageShare: u.value })} /><span>{u.label}</span></label>)}
    </fieldset>
    <label className="shp-choice"><input type="checkbox" checked={terms.paused} onChange={(e) => set({ paused: e.target.checked })} /><span><b>Paused</b>: requests wait until you resume it</span></label>
    {problems.length ? <ul className="shp-checks p3-problems" aria-live="polite">{problems.map((p) => <li key={p} className="shp-error">{p}</li>)}</ul> : null}
    <RefusalBanner refusal={refusal} />
  </div>;
}

export interface WorkFormProps {
  offers: readonly OfferView[];
  form: WorkForm;
  problems: readonly string[];
  plan: { entries: PlanEntry[]; sends: boolean } | null;
  planBusy: boolean;
  refusal: Refusal | null;
  onForm: (f: WorkForm) => void;
}

/** Asking an offered agent for work: which agent, what kind, where, the brief, and who will answer before sending. */
export function WorkFormView({ offers, form, problems, plan, planBusy, refusal, onForm }: WorkFormProps) {
  const id = useId();
  const set = (p: Partial<WorkForm>) => onForm({ ...form, ...p });
  const usable = offers.filter((o) => o.termsSet);
  const chosen = usable.find((o) => form.agent && agentKey(o.ref) === agentKey(form.agent));
  return <div className="shp-form p3-work">
    <div className="field"><label className="label" htmlFor={`${id}-agent`}>Agent</label>
      <select id={`${id}-agent`} className="select" value={form.agent ? agentKey(form.agent) : ''} onChange={(e) => { const o = usable.find((x) => agentKey(x.ref) === e.target.value); set({ agent: o?.ref ?? null, ...(o && !o.categories.includes(form.category) ? { category: o.categories[0]! } : {}), ...(o && !o.scopes.includes(form.scopeId) ? { scopeId: o.scopes[0]! } : {}) }); }}>
        <option value="">Choose an agent…</option>
        {usable.map((o) => <option key={agentKey(o.ref)} value={agentKey(o.ref)}>{o.label}{o.paused ? ' (paused)' : ''}</option>)}
      </select>
    </div>
    <div className="p3-grid2">
      <div className="field"><label className="label" htmlFor={`${id}-kind`}>Kind of work</label>
        <select id={`${id}-kind`} className="select" value={form.category} onChange={(e) => set({ category: e.target.value as WorkCategory })}>
          {(chosen?.categories ?? WORK_CATEGORIES).map((c) => <option key={c} value={c}>{WORK_CATEGORY_LABEL[c]}</option>)}
        </select>
      </div>
      <div className="field"><label className="label" htmlFor={`${id}-scope`}>Where</label>
        <select id={`${id}-scope`} className="select" value={form.scopeId} onChange={(e) => set({ scopeId: e.target.value })}>
          {(chosen?.scopes ?? [form.scopeId]).map((s) => <option key={s} value={s}>{scopeWords(s)}</option>)}
        </select>
      </div>
      <div className="field"><label className="label" htmlFor={`${id}-turns`}>Turns, at most</label><input id={`${id}-turns`} className="input" type="number" min={1} max={chosen?.maxTurns ?? AGENT_LIMITS.turnsMax} value={form.turns} onChange={(e) => set({ turns: Number(e.target.value) })} /></div>
    </div>
    <div className="field"><label className="label" htmlFor={`${id}-brief`}>What the work is</label><textarea id={`${id}-brief`} className="textarea" rows={4} value={form.brief} maxLength={AGENT_LIMITS.briefChars} onChange={(e) => set({ brief: e.target.value })} /></div>
    <label className="shp-choice"><input type="checkbox" checked={form.discussionOnly || form.category === 'discussion'} disabled={form.category === 'discussion'} onChange={(e) => set({ discussionOnly: e.target.checked })} /><span><b>Discussion only</b>: it may answer and may not change anything</span></label>
    {problems.length ? <ul className="shp-checks p3-problems" aria-live="polite">{problems.map((p) => <li key={p} className="shp-error">{p}</li>)}</ul> : null}
    <div className="shp-preview p3-plan" aria-live="polite">
      <h4>Who will answer</h4>
      {planBusy ? <p>Asking the project…</p> : plan ? <ul className="p3-plan-list">{plan.entries.map((e) => <li key={agentKey(e.ref)}><AgentName agent={e.ref} label={e.label} /> <StateTag tone={PLAN_WORDS[e.answer].tone} label={PLAN_WORDS[e.answer].label} /><span className="p3-detail">{e.detail}</span></li>)}</ul> : <p className="faint">Choose an agent and say what the work is. Who will answer shows here before anything is sent.</p>}
      {plan && !plan.sends ? <p className="shp-error">Nothing will be sent: the agent would not take this work as it is.</p> : null}
      {plan?.sends ? <p className="faint">It runs on its owner’s device under its owner’s terms, in a new conversation with none of their private history. If it becomes unavailable, it waits: no one else’s agent or provider takes it over.</p> : null}
    </div>
    <RefusalBanner refusal={refusal} />
  </div>;
}

export interface RunRowProps {
  run: RunView;
  people: People;
  me: string | null;
  thisDevice: string | null;
  open: boolean;
  receipts: { data?: ReceiptView[]; error?: string; loading?: boolean } | null;
  busy?: boolean;
  canCancel: boolean;
  onToggle: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onReceipts: () => void;
}

/** One run: agent, state in words with what it means, the device it runs on, the source snapshot, and on demand its receipts. */
export function RunRow({ run, people, me, thisDevice, open, receipts, busy, canCancel, onToggle, onCancel, onRetry, onReceipts }: RunRowProps) {
  const device = deviceWord(run.agent.deviceId, thisDevice);
  const unknown = run.state === 'outcome-unknown' ? unknownOutcome(run, device) : null;
  const detailId = useId();
  return <li className={`p3-run s-${run.state}`}>
    <div className="p3-row-head">
      <button className="p3-disclose" aria-expanded={open} aria-controls={detailId} onClick={onToggle} aria-label={`${open ? 'Hide' : 'Show'} details of ${run.agentLabel}’s run`}>{open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}</button>
      <AgentName agent={run.agent} label={run.agentLabel} />
      <StateTag tone={RUN_TONE[run.state]} label={stateLabel(run.state)} />
      <span className="p3-brief" title={run.brief}>{run.brief}</span>
      <span className="grow" />
      <span className="faint p3-when">{agoWords(run.updatedAt)}</span>
    </div>
    <p className="p3-meaning">{runMeaning(run, device)}</p>
    <div className="shp-row-meta">
      <span>Runs on <Device deviceId={run.agent.deviceId} here={run.agent.deviceId === thisDevice} /></span>
      <span>Source: {sourceWords(run.source)}</span>
      <span>Asked by <Who personId={run.requester} people={people} me={me} compact /></span>
      <span>{WORK_CATEGORY_LABEL[run.category]} · {scopeWords(run.scopeId)}</span>
      {run.attempt > 1 ? <span>Attempt {run.attempt}</span> : null}
      {run.link !== 'connected' && run.state !== 'disconnected' && !['completed', 'failed', 'stopped'].includes(run.state) ? <span className="p3-link">Link: {run.link === 'unknown' ? 'not known from here' : 'device out of reach'}</span> : null}
    </div>
    <div id={detailId} hidden={!open} className="p3-run-detail">
      {unknown ? <div className="shp-banner p3-unknown" role="note">
        <div>
          <p><b>Outcome unknown.</b> {unknown.what}</p>
          <p>Before trying again, check:</p>
          <ul>{unknown.check.map((c) => <li key={c}>{c}</li>)}</ul>
          <p>{unknown.retry}</p>
        </div>
      </div> : null}
      {run.result ? <><h4>Result</h4><pre className="p3-result">{run.result}</pre></> : null}
      <dl className="p3-facts">
        <dt>Brief</dt><dd className="p3-pre">{run.brief}</dd>
        <dt>Operation</dt><dd><code>{shortId(run.operationId)}</code> <span className="faint">(kept across retries)</span></dd>
        <dt>Budget</dt><dd>{run.budget.turns} turns{run.discussionOnly ? ', discussion only' : ''}</dd>
        {run.reason ? <><dt>Reason</dt><dd>{reasonWords(run.reason)}</dd></> : null}
        {run.waiting ? <><dt>Waiting for</dt><dd>{run.waiting}</dd></> : null}
        {run.usage ? <><dt>Usage</dt><dd>{run.usage.kind === 'unavailable' ? 'Not reported by its provider' : `${run.usage.kind === 'measured' ? 'Measured' : 'Estimated'}: ${run.usage.durationMs !== null ? `${Math.round(run.usage.durationMs / 1000)} s` : 'time not reported'}${run.usage.tokensIn !== null ? `, ${run.usage.tokensIn} tokens in, ${run.usage.tokensOut ?? 0} out` : ''}`}</dd></> : null}
      </dl>
      <div className="tl-row">
        {CANCELLABLE.has(run.state) && canCancel ? <button className="btn sm" onClick={onCancel} disabled={busy}><Square size={11} aria-hidden /> Ask to stop</button> : null}
        {run.state === 'cancel-requested' ? <span className="faint">Waiting for {device} to confirm the stop.</span> : null}
        {retryOffered(run) && canCancel ? <button className="btn sm" onClick={onRetry} disabled={busy}><RotateCcw size={11} aria-hidden /> Retry</button> : null}
        <button className="btn sm ghost" onClick={onReceipts} disabled={receipts?.loading}>{receipts?.data ? 'Read the records again' : `Show records (${run.receipts})`}</button>
      </div>
      {receipts ? <Receipts receipts={receipts} thisDevice={thisDevice} /> : null}
    </div>
  </li>;
}

/** The receipts a run's device kept: stage, status, when (its own clock, shown only), what it saw, hashes. */
export function Receipts({ receipts, thisDevice }: { receipts: { data?: ReceiptView[]; error?: string; loading?: boolean }; thisDevice: string | null }) {
  if (receipts.loading && !receipts.data) return <p className="shp-quiet" role="status">Reading receipts…</p>;
  if (receipts.error && !receipts.data) return <p className="shp-error" role="alert">Couldn’t read the records: {receipts.error}</p>;
  const list = receipts.data ?? [];
  if (!list.length) return <p className="faint">No records yet. The device keeps one before and after each step and sends it once it’s connected.</p>;
  return <ol className="p3-receipts" aria-label="Receipts">
    {list.map((r, i) => <li key={`${r.attempt}-${i}`}>
      <div className="p3-row-head"><b>{r.stage}</b><span className="faint">{r.status}{r.reason ? ` · ${reasonWords(r.reason)}` : ''}</span>{r.late ? <span className="shp-hint">late result from attempt {r.attempt}, kept and not used</span> : null}<span className="grow" /><span className="faint">{new Date(r.at).toLocaleString()}</span></div>
      {r.observation ? <p className="p3-pre">{r.observation}</p> : null}
      <div className="shp-row-meta"><span>On {deviceWord(r.deviceId, thisDevice)}</span><span>Attempt {r.attempt}</span><span>Input {r.inputHash.slice(0, 10)}</span>{r.outputHash ? <span>Output {r.outputHash.slice(0, 10)}</span> : null}{r.externalId ? <span>Destination’s id {r.externalId}</span> : null}{r.cancellation ? <span>Stop: {r.cancellation === 'confirmed' ? 'confirmed' : r.cancellation === 'before-start' ? 'before it started' : 'not confirmed'}</span> : null}</div>
    </li>)}
  </ol>;
}

/** Each person's usage, as they share it: measured, estimated and unavailable apart, never one total across people. */
export function UsageList({ people: list, names, me }: { people: readonly UsageView[]; names: People; me: string | null }) {
  return <ul className="p3-usage">
    {list.map((u) => <li key={u.personId}>
      <div className="p3-row-head"><Who personId={u.personId} people={names} me={me} /><span className="grow" /><span className="faint">{USAGE_SHARE_WORDS[u.shared]}</span></div>
      <ul className="shp-pending">{usageLines(u).map((l) => <li key={l}>{l}</li>)}</ul>
    </li>)}
  </ul>;
}

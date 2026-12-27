import { useEffect, useMemo, useState } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import type { OfferView, PlanEntry, ReceiptView, RunView } from '@shared/collab/agents';
import { agentKey } from '@shared/collab/ids';
import { Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { detailQuery } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { ReadState, RefusalBanner, Standing, peopleOf } from '../tabkit/ui';
import { useProjectRead } from '../tabkit/reads';
import { managedApi } from '../../agents/managed-api';
import { agentsApi, offersRead, runsRead, usageRead, type TermsInput } from './api';
import { askPlan, assignBody, emptyWork, offerAgent, offerable, pauseTerms, saveTerms, termsEditable, termsFrom, termsProblems, withdrawAgent, workProblems, type LocalAgent, type WorkForm } from './flows';
import { OfferCard, RunRow, TermsForm, UsageList, WorkFormView } from './AgentsView';

/**
 * The shared project's Agents tab (package P3, feature F08): the agents each person offered, an owner's terms for their
 * own, asking for work with who will answer shown before sending, the runs with their real states and receipts, and each
 * person's usage as they share it. Mounted by the shared project's workspace with `{ projectId }`.
 *
 * Package W1: offering one of my own agents on this PC to the project (from the app's own agents listing) and withdrawing
 * one. Offering starts nothing and sends nothing: an offered agent takes no work until its owner sets what it may do.
 */
export function AgentsTab({ projectId }: { projectId: string }) {
  const offers = useProjectRead(offersRead, projectId);
  const runs = useProjectRead(runsRead, projectId);
  const usage = useProjectRead(usageRead, projectId);
  const { data: detail } = useShared(detailQuery(projectId));
  const { people, me } = peopleOf(detail?.people ?? null);
  const thisDevice = useMemo(() => detail?.people?.find((p) => p.you)?.devices.find((d) => d.thisDevice)?.deviceId ?? offers.data?.offers.find((o) => o.here)?.ref.deviceId ?? null, [detail, offers.data]);
  const owner = detail?.memberRole === 'owner';

  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [standing, setStanding] = useState<{ durability: string; what: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = () => { offersRead.refresh(projectId); runsRead.refresh(projectId); usageRead.refresh(projectId); };
  const act = async (key: string, what: string, fn: () => Promise<{ durability: string }>) => {
    setBusy(key); setRefusal(null);
    try { const r = await fn(); setStanding({ durability: r.durability, what }); refresh(); }
    catch (error) { setRefusal(refusalOf(error)); }
    finally { setBusy(null); }
  };

  // ---- an owner's terms
  const [editing, setEditing] = useState<{ offer: OfferView; terms: TermsInput; key: string; refusal: Refusal | null } | null>(null);
  const saveEdit = async () => {
    if (!editing || termsProblems(editing.terms).length) return;
    setBusy('terms');
    try { const r = await saveTerms(agentsApi, projectId, editing.offer, editing.terms, editing.key); setStanding({ durability: r.durability, what: `${editing.offer.label}’s terms` }); setEditing(null); refresh(); }
    catch (error) { setEditing({ ...editing, refusal: refusalOf(error) }); }
    finally { setBusy(null); }
  };

  // ---- package W1: offering one of my agents on this PC, and withdrawing one
  const [local, setLocal] = useState<{ agents?: LocalAgent[]; error?: string }>({});
  const [offerPick, setOfferPick] = useState('');
  const [withdrawing, setWithdrawing] = useState<OfferView | null>(null);
  const readLocal = () => { managedApi.status().then((s) => setLocal({ agents: s.sessions })).catch((error) => setLocal({ error: refusalOf(error).message })); };
  useEffect(readLocal, []);
  const canOffer = offerable(local.agents ?? [], offers.data?.offers ?? []);
  const offerNow = async () => {
    const agent = canOffer.find((a) => a.id === offerPick);
    if (!agent) return;
    await act('offer', `Offering ${agent.title || agent.provider}`, () => offerAgent(agentsApi, projectId, agent, newRequestKey()));
    setOfferPick('');
  };
  const withdrawNow = async () => {
    if (!withdrawing) return;
    const o = withdrawing;
    setWithdrawing(null);
    await act(`withdraw-${agentKey(o.ref)}`, `Withdrawing ${o.label}`, () => withdrawAgent(agentsApi, projectId, o, newRequestKey()));
  };

  // ---- asking for work
  const [work, setWork] = useState<WorkForm>(emptyWork);
  const [plan, setPlan] = useState<{ entries: PlanEntry[]; sends: boolean } | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [workRefusal, setWorkRefusal] = useState<Refusal | null>(null);
  const [workKey, setWorkKey] = useState(newRequestKey);
  const offerList = offers.data?.offers ?? [];
  const chosen = offerList.find((o) => work.agent && agentKey(o.ref) === agentKey(work.agent));
  const problems = work.agent || work.brief ? workProblems(work, chosen) : [];
  const editWork = (f: WorkForm) => { setWork(f); setPlan(null); setWorkRefusal(null); };
  const checkPlan = async () => {
    if (workProblems(work, chosen).length) return;
    setPlanBusy(true); setWorkRefusal(null);
    try { setPlan(await askPlan(agentsApi, projectId, work)); } catch (error) { setWorkRefusal(refusalOf(error)); } finally { setPlanBusy(false); }
  };
  const send = async () => {
    if (!plan?.sends) return;
    setBusy('send'); setWorkRefusal(null);
    try {
      const r = await agentsApi.assign(projectId, assignBody(work, `req-${workKey}`.slice(0, 160)), workKey);
      setStanding({ durability: r.durability, what: `The request to ${chosen?.label ?? 'the agent'}` });
      setWork(emptyWork()); setPlan(null); setWorkKey(newRequestKey()); refresh();
    } catch (error) { setWorkRefusal(refusalOf(error)); }
    finally { setBusy(null); }
  };

  // ---- runs: open rows, receipts on demand, older pages
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [receipts, setReceipts] = useState<Record<string, { data?: ReceiptView[]; error?: string; loading?: boolean }>>({});
  const [older, setOlder] = useState<{ runs: RunView[]; next: string | null } | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  useEffect(() => { setOlder(null); setOpen(new Set()); setReceipts({}); }, [projectId]);
  const loadReceipts = async (runId: string) => {
    setReceipts((r) => ({ ...r, [runId]: { ...r[runId], loading: true } }));
    try { const a = await agentsApi.run(projectId, runId); setReceipts((r) => ({ ...r, [runId]: { data: a.receipts } })); }
    catch (error) { setReceipts((r) => ({ ...r, [runId]: { ...r[runId], loading: false, error: refusalOf(error).message } })); }
  };
  const moreRuns = async () => {
    const after = older?.next ?? runs.data?.next;
    if (!after) return;
    setOlderBusy(true);
    try { const a = await agentsApi.runs(projectId, after); setOlder({ runs: [...(older?.runs ?? []), ...a.runs], next: a.next }); }
    catch (error) { setRefusal(refusalOf(error)); }
    finally { setOlderBusy(false); }
  };
  const allRuns = [...(runs.data?.runs ?? []), ...(older?.runs ?? []).filter((r) => !runs.data?.runs.some((x) => x.runId === r.runId))];
  const nextPage = older ? older.next : runs.data?.next ?? null;

  return <div className="shp p3-tab" aria-label="Agents in this shared project">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><Bot size={15} aria-hidden /> Agents</h3><span className="grow" /><button className="btn sm ghost" onClick={refresh} aria-label="Read agents and runs again"><RefreshCw size={12} aria-hidden /> Refresh</button></div>
        {standing ? <Standing durability={standing.durability} what={standing.what} /> : null}
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        <div className="shp-cols p3-cols">
          <div className="shp-col">
            <section className="shp-card" aria-labelledby="p3-offers-h">
              <h4 id="p3-offers-h">Offered agents</h4>
              <ReadState read={offers} what="the offered agents" onRetry={() => offersRead.refresh(projectId)} isEmpty={(d) => !d.offers.length}
                empty={<p className="faint">No agent is offered to this project yet. Each member offers their own agents from their own PC. An agent offered here works on its owner’s device, with its owner’s sign-in and terms.</p>}>
                {(d) => <ul className="p3-offers">{d.offers.map((o) => <OfferCard key={agentKey(o.ref)} offer={o} people={people} me={me} thisDevice={thisDevice} busy={busy === `pause-${agentKey(o.ref)}` || busy === `withdraw-${agentKey(o.ref)}`}
                  onWithdraw={termsEditable(o) ? () => setWithdrawing(o) : undefined}
                  onEdit={() => setEditing({ offer: o, terms: termsFrom(o), key: newRequestKey(), refusal: null })}
                  onPause={(paused) => void act(`pause-${agentKey(o.ref)}`, `${paused ? 'Pausing' : 'Resuming'} ${o.label}`, () => pauseTerms(agentsApi, projectId, o, paused, newRequestKey()))}
                  onAsk={() => editWork({ ...work, agent: o.ref, category: o.categories.includes(work.category) ? work.category : o.categories[0]!, scopeId: o.scopes.includes(work.scopeId) ? work.scopeId : o.scopes[0]! })} />)}</ul>}
              </ReadState>
            </section>
            <section className="shp-card" aria-labelledby="p3-offer-h">
              <h4 id="p3-offer-h">Offer one of your agents</h4>
              <p className="faint">It works on this PC, with your sign-in, and takes no work here until you set what it may do. Offering starts nothing and sends it nothing.</p>
              {local.error ? <p className="p3-note">Your agents could not be read: {local.error} <button className="btn sm ghost" onClick={readLocal}>Try again</button></p>
                : !local.agents ? <p className="faint">Reading your agents…</p>
                : !canOffer.length ? <p className="faint">{local.agents.length ? 'Every one of your agents on this PC is already offered here, or archived.' : 'You have no agents on this PC yet. Make one in Agents, then offer it here.'}</p>
                : <div className="tl-row">
                  <select aria-label="Agent to offer" value={offerPick} onChange={(e) => setOfferPick(e.target.value)}>
                    <option value="">Choose one of your agents…</option>
                    {canOffer.map((a) => <option key={a.id} value={a.id}>{a.title || a.provider} · {a.provider}</option>)}
                  </select>
                  <button className="btn sm primary" onClick={() => void offerNow()} disabled={!offerPick || busy === 'offer'}>{busy === 'offer' ? 'Offering…' : 'Offer to this project'}</button>
                </div>}
            </section>
            <section className="shp-card" aria-labelledby="p3-usage-h">
              <h4 id="p3-usage-h">Usage by person</h4>
              <p className="faint">As each owner shares it. Measured and estimated figures are kept apart, and figures from different providers are never added into one allowance.</p>
              <ReadState read={usage} what="usage" onRetry={() => usageRead.refresh(projectId)} isEmpty={(d) => !d.people.length} empty={<p className="faint">No one has offered an agent yet, so there is no usage.</p>}>
                {(d) => <UsageList people={d.people} names={people} me={me} />}
              </ReadState>
            </section>
          </div>
          <div className="shp-col">
            <section className="shp-card" aria-labelledby="p3-work-h">
              <h4 id="p3-work-h">Ask for work</h4>
              {offerList.some((o) => o.termsSet) ? <>
                <WorkFormView offers={offerList} form={work} problems={problems} plan={plan} planBusy={planBusy} refusal={workRefusal} onForm={editWork} />
                <div className="tl-row">
                  <button className="btn sm" onClick={() => void checkPlan()} disabled={planBusy || !!workProblems(work, chosen).length}>Check who will answer</button>
                  <button className="btn sm primary" onClick={() => void send()} disabled={!plan?.sends || busy === 'send'}>{busy === 'send' ? 'Sending…' : 'Send the request'}</button>
                </div>
              </> : <p className="faint">Once an agent here has been set up by its owner, you can ask it for work.</p>}
            </section>
            <section className="shp-card" aria-labelledby="p3-runs-h">
              <h4 id="p3-runs-h">Runs</h4>
              <ReadState read={runs} what="the runs" onRetry={() => runsRead.refresh(projectId)} isEmpty={(d) => !d.runs.length} empty={<p className="faint">No runs yet. A request for work becomes a run, shown here with the device it runs on.</p>}>
                {() => <>
                  <ul className="p3-runs">{allRuns.map((r) => <RunRow key={r.runId} run={r} people={people} me={me} thisDevice={thisDevice} open={open.has(r.runId)} receipts={receipts[r.runId] ?? null} busy={busy === `run-${r.runId}`}
                    canCancel={r.requester === me || r.agent.personId === me || owner}
                    onToggle={() => setOpen((s) => { const n = new Set(s); if (n.has(r.runId)) n.delete(r.runId); else n.add(r.runId); return n; })}
                    onCancel={() => void act(`run-${r.runId}`, `Stopping ${r.agentLabel}’s run`, () => agentsApi.cancel(projectId, r.runId, newRequestKey()))}
                    onRetry={() => void act(`run-${r.runId}`, `Retrying ${r.agentLabel}’s run`, () => agentsApi.retry(projectId, r.runId, newRequestKey()))}
                    onReceipts={() => void loadReceipts(r.runId)} />)}</ul>
                  {nextPage ? <button className="btn sm ghost" onClick={() => void moreRuns()} disabled={olderBusy}>{olderBusy ? 'Reading…' : 'Show older runs'}</button> : null}
                </>}
              </ReadState>
            </section>
          </div>
        </div>
      </div>
    </div>
    {withdrawing ? <Modal title={`Withdraw ${withdrawing.label} from this project?`} onClose={() => setWithdrawing(null)} footer={<>
      <span className="grow" />
      <button className="btn ghost" onClick={() => setWithdrawing(null)}>Keep it offered</button>
      <button className="btn primary" onClick={() => void withdrawNow()}>Withdraw</button>
    </>}>
      <p>Nobody here can ask {withdrawing.label} for new work once it is withdrawn. To end a run that is going now, stop it in Runs. You can offer it again later.</p>
    </Modal> : null}
    {editing ? <Modal title={`${editing.offer.termsSet ? 'Change' : 'Set'} what ${editing.offer.label} may do`} onClose={() => setEditing(null)} footer={<>
      <span className="grow" />
      <button className="btn ghost" onClick={() => setEditing(null)}>Cancel</button>
      <button className="btn primary" disabled={!!termsProblems(editing.terms).length || busy === 'terms'} onClick={() => void saveEdit()}>{busy === 'terms' ? 'Saving…' : 'Save terms'}</button>
    </>}>
      <TermsForm offer={editing.offer} terms={editing.terms} problems={termsProblems(editing.terms)} refusal={editing.refusal} onTerms={(t) => setEditing({ ...editing, terms: t })} />
    </Modal> : null}
  </div>;
}

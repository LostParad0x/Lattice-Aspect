import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, SquareTerminal } from 'lucide-react';
import type { TerminalAccess } from '@shared/collab/share';
import type { TerminalRecord } from '../../workspaces/api';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { detailQuery } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { useProjectRead } from '../tabkit/reads';
import { ReadState, RefusalBanner, Standing, peopleOf } from '../tabkit/ui';
import { shareApi, terminalsRead } from './api';
import { isOwner } from './flows';
import { OfferTerminalForm, TerminalCard } from './ShareViews';
import { SharedTerminal } from './SharedTerminal';
import { labelProblem } from './words';

/**
 * The shared project's Terminals tab (package P3, feature F11): offering one of this PC's Terminal sessions, giving each
 * member watch or watch-and-type access, who holds input now, taking it back at once, and watching a terminal offered to
 * you through the app's own terminal renderer. Mounted by the shared project's workspace with `{ projectId }`.
 */
export function TerminalsTab({ projectId }: { projectId: string }) {
  const read = useProjectRead(terminalsRead, projectId);
  const { data: detail } = useShared(detailQuery(projectId));
  const { people, me } = peopleOf(detail?.people ?? null);
  const thisDevice = useMemo(() => detail?.people?.find((p) => p.you)?.devices.find((d) => d.thisDevice)?.deviceId ?? null, [detail]);
  const [watching, setWatching] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [standing, setStanding] = useState<{ durability: string; what: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [offering, setOffering] = useState(false);
  const [sessions, setSessions] = useState<TerminalRecord[] | undefined>();
  const [pick, setPick] = useState(''), [label, setLabel] = useState(''), [offerKey, setOfferKey] = useState(newRequestKey);
  useEffect(() => { setWatching(null); }, [projectId]);
  useEffect(() => {
    if (!offering) return;
    let live = true;
    shareApi.localSessions().then((s) => live && setSessions(s)).catch((error) => { if (live) { setSessions([]); setRefusal(refusalOf(error)); } });
    return () => { live = false; };
  }, [offering]);

  const act = async (key: string, what: string, fn: () => Promise<{ durability: string; immediate?: boolean }>) => {
    setBusy(key); setRefusal(null);
    try { const r = await fn(); setStanding({ durability: r.immediate ? 'accepted' : r.durability, what: r.immediate ? `${what} (in effect on your PC at once)` : what }); terminalsRead.refresh(projectId); }
    catch (error) { setRefusal(refusalOf(error)); }
    finally { setBusy(null); }
  };
  const offer = async () => {
    if (!pick || labelProblem(label)) return;
    await act('offer', `Offering “${label.trim()}”`, () => shareApi.offerTerminal(projectId, pick, label.trim(), offerKey));
    setOffering(false); setPick(''); setLabel(''); setOfferKey(newRequestKey());
  };

  const items = read.data?.terminals ?? [];
  const watched = items.find((t) => t.terminalId === watching && !isOwner(t));
  return <div className="shp p3-tab" aria-label="Shared terminals">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><SquareTerminal size={15} aria-hidden /> Terminals</h3><span className="grow" />
          <button className="btn sm ghost" onClick={() => terminalsRead.refresh(projectId)} aria-label="Read the terminals again"><RefreshCw size={12} aria-hidden /> Refresh</button>
          <button className="btn sm primary" onClick={() => setOffering((v) => !v)} aria-expanded={offering}>Offer a terminal…</button>
        </div>
        {standing ? <Standing durability={standing.durability} what={standing.what} /> : null}
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        {offering ? <section className="shp-card p3-offer-card" aria-labelledby="p3-offer-term-h">
          <h4 id="p3-offer-term-h">Offer one of your terminal sessions</h4>
          <OfferTerminalForm sessions={sessions} terminalId={pick} label={label} onPick={(id) => { setPick(id); if (!label) setLabel(sessions?.find((s) => s.id === id)?.title?.slice(0, 120) ?? ''); }} onLabel={setLabel} />
          <div className="tl-row"><button className="btn sm ghost" onClick={() => setOffering(false)}>Cancel</button><button className="btn sm primary" onClick={() => void offer()} disabled={!pick || !!labelProblem(label) || busy === 'offer'}>{busy === 'offer' ? 'Offering…' : 'Offer it'}</button></div>
        </section> : null}
        <div className={`shp-cols p3-cols${watched ? ' p3-with-view' : ''}`}>
          <div className="shp-col">
            <section className="shp-card" aria-labelledby="p3-terms-h">
              <h4 id="p3-terms-h">Offered terminals</h4>
              <ReadState read={read} what="the offered terminals" onRetry={() => terminalsRead.refresh(projectId)} isEmpty={(d) => !d.terminals.length}
                empty={<p className="faint">No terminal is offered to you in this project. A member offers one particular session and gives each person access. A role alone shows none.</p>}>
                {() => <ul className="p3-shares">{items.map((t) => <TerminalCard key={t.terminalId} item={t} people={people} me={me} thisDevice={thisDevice} selected={watching === t.terminalId} busy={busy === t.terminalId}
                  onSelect={() => setWatching((w) => (w === t.terminalId ? null : t.terminalId))}
                  onGrant={(personId, access: TerminalAccess) => void act(t.terminalId, `Access for ${people.get(personId)?.label ?? 'that person'} to “${t.label}”`, () => shareApi.grantTerminal(projectId, t.terminalId, personId, access, newRequestKey()))}
                  onReclaim={() => void act(t.terminalId, `Taking input back on “${t.label}”`, () => shareApi.reclaim(projectId, t.terminalId, newRequestKey()))}
                  onStop={() => void act(t.terminalId, `Stopping sharing “${t.label}”`, () => shareApi.stopTerminal(projectId, t.terminalId, newRequestKey()))}
                  onControl={(take) => void act(t.terminalId, take ? `Taking input control of “${t.label}”` : `Giving input back on “${t.label}”`, () => shareApi.control(projectId, t.terminalId, take, newRequestKey()))} />)}</ul>}
              </ReadState>
            </section>
          </div>
          <div className="shp-col">
            <section className="shp-card p3-view-card" aria-labelledby="p3-term-view-h">
              <h4 id="p3-term-view-h">Watching</h4>
              {watched ? <SharedTerminal key={watched.terminalId} projectId={projectId} item={watched} me={me} /> : <p className="faint">Choose Watch on a terminal offered to you to see it here. Your keys reach it only while you hold input control.</p>}
            </section>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

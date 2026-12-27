import { useState } from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import type { ComputeJob } from '@shared/collab/share';
import { useShared } from '../../queries/shared';
import { detailQuery } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { useProjectRead } from '../tabkit/reads';
import { ReadState, RefusalBanner, peopleOf } from '../tabkit/ui';
import { computersRead, shareApi } from './api';
import { PersonRow, SharedCard, WorkList } from './ComputersViews';

/**
 * The shared project's Computers tab (2026-12-22, docs/SHARED-COMPUTE.md): who may use this person's computers and for what,
 * what runs on them for others now, and what others let this person use. What is shared here is used elsewhere: under Run on
 * in Creative Studio, and as a model server for an agent. Mounted by the shared project's workspace with `{ projectId }`.
 */
export function ComputersTab({ projectId }: { projectId: string }) {
  const read = useProjectRead(computersRead, projectId);
  const { data: detail } = useShared(detailQuery(projectId));
  const { people, me } = peopleOf(detail?.people ?? null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const others = [...people.values()].filter((p) => p.status === 'active' && !p.you);
  const again = () => computersRead.refresh(projectId);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setRefusal(null);
    try { await fn(); } catch (error) { setRefusal(refusalOf(error)); } finally { setBusy(null); again(); }
  };
  return <div className="shp p3-tab" aria-label="Shared computers">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><Cpu size={15} aria-hidden /> Computers</h3><span className="grow" />
          <button className="btn sm ghost" onClick={again} aria-label="Read the shared computers again"><RefreshCw size={12} aria-hidden /> Refresh</button>
        </div>
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        <ReadState read={read} what="the shared computers" onRetry={again}>
          {(d) => <div className="shp-cols p3-cols">
            <div className="shp-col">
              <section className="shp-card" aria-labelledby="cmp-mine-h">
                <h4 id="cmp-mine-h">Who may use your computers</h4>
                <p className="faint">Nobody can until you share them with that person. Being in the project is not enough.</p>
                {others.length ? <ul className="p3-shares">{others.map((p) => <PersonRow key={p.personId} person={p} people={people} me={me} own={d.computers} held={d.people.find((x) => x.personId === p.personId)} busy={busy === p.personId}
                  onLet={(jobs: ComputeJob[], computers) => void act(p.personId, () => shareApi.letUse(projectId, p.personId, jobs, computers))} />)}</ul>
                  : <p>You are the only one in this project. Invite someone on the People and connection tab, then share your computers with them here.</p>}
              </section>
              {d.people.length || d.work.length ? <section className="shp-card" aria-labelledby="cmp-work-h">
                <h4 id="cmp-work-h">Running for others now</h4>
                <WorkList work={d.work} people={people} me={me} busy={busy} onStop={(id) => void act(id, () => shareApi.stopWork(projectId, id))} />
              </section> : null}
            </div>
            <div className="shp-col">
              <section className="shp-card" aria-labelledby="cmp-theirs-h">
                <h4 id="cmp-theirs-h">Shared with you</h4>
                {d.shared.length ? <><p className="faint">In Creative Studio, choose the computer under Run on. For an agent, choose its model server.</p><ul className="p3-shares">{d.shared.map((s) => <SharedCard key={s.computeId} item={s} people={people} me={me} />)}</ul></>
                  : <p className="faint">Nobody has shared a computer with you in this project.</p>}
              </section>
            </div>
          </div>}
        </ReadState>
      </div>
    </div>
  </div>;
}

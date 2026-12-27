import { useEffect, useMemo, useState } from 'react';
import { MonitorPlay, RefreshCw } from 'lucide-react';
import { useShared } from '../../queries/shared';
import { desktop } from '../../workspaces/desktop';
import { newRequestKey } from '../api';
import { detailQuery } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { shortId } from '../words';
import { useProjectRead } from '../tabkit/reads';
import { ReadState, RefusalBanner, Standing, peopleOf } from '../tabkit/ui';
import { previewsRead, shareApi } from './api';
import { isOwner, shareDown } from './flows';
import { OfferPreviewForm, PreviewCard } from './ShareViews';
import { PreviewSurface } from './PreviewSurface';
import { PREVIEW_DESKTOP_ONLY, labelProblem, linkReasonWords, portProblem } from './words';

/**
 * The shared project's Previews tab (package P3, feature F11): offering a local port, giving each member the right to use
 * it, and opening a preview offered to you. It opens only in the desktop app, in the shell's sandboxed view with its own
 * in-memory session (desktop/preview.ts); in a browser tab the tab says so and opens nothing. An interactive preview is
 * never called read-only. Mounted by the shared project's workspace with `{ projectId }`.
 */
export function PreviewsTab({ projectId }: { projectId: string }) {
  const read = useProjectRead(previewsRead, projectId);
  const { data: detail } = useShared(detailQuery(projectId));
  const { people, me } = peopleOf(detail?.people ?? null);
  const thisDevice = useMemo(() => detail?.people?.find((p) => p.you)?.devices.find((d) => d.thisDevice)?.deviceId ?? null, [detail]);
  const shell = !!desktop.bridge?.collab?.preview;
  const [open, setOpen] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [standing, setStanding] = useState<{ durability: string; what: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [offering, setOffering] = useState(false);
  const [port, setPort] = useState(''), [label, setLabel] = useState(''), [offerKey, setOfferKey] = useState(newRequestKey);

  const items = read.data?.previews ?? [];
  const shown = items.find((p) => p.previewId === open && !isOwner(p));
  // closing the tab, or the preview going away, closes the shell's view and this PC's tunnel
  useEffect(() => () => { if (open) closeBoth(projectId, open); }, [projectId, open]);

  const act = async (key: string, what: string, fn: () => Promise<{ durability: string; immediate?: boolean }>) => {
    setBusy(key); setRefusal(null);
    try { const r = await fn(); setStanding({ durability: r.immediate ? 'accepted' : r.durability, what: r.immediate ? `${what} (in effect on your PC at once)` : what }); previewsRead.refresh(projectId); }
    catch (error) { setRefusal(refusalOf(error)); }
    finally { setBusy(null); }
  };
  const offer = async () => {
    if (portProblem(port) || labelProblem(label)) return;
    await act('offer', `Offering “${label.trim()}”`, () => shareApi.offerPreview(projectId, Number(port.trim()), label.trim(), offerKey));
    setOffering(false); setPort(''); setLabel(''); setOfferKey(newRequestKey());
  };
  const openPreview = async (previewId: string) => {
    const bridge = desktop.bridge?.collab?.preview;
    if (!bridge) { setRefusal({ message: PREVIEW_DESKTOP_ONLY }); return; }
    setBusy(previewId); setRefusal(null);
    try {
      const tunnel = await shareApi.openPreview(projectId, previewId);
      await bridge.open({ projectId, previewId, url: tunnel.url });
      setOpen(previewId);
      previewsRead.refresh(projectId);
    } catch (error) { setRefusal(refusalOf(error)); }
    finally { setBusy(null); }
  };
  // the effect above closes the view and the tunnel of the preview that was open
  const close = () => { setOpen(null); previewsRead.refresh(projectId); };

  const ownerName = (personId: string) => people.get(personId)?.label ?? `person ${shortId(personId)}`;
  const disconnected = shown ? (shareDown(shown) ?? (shown.tunnel?.status === 'disconnected' ? `${linkReasonWords(shown.tunnel.reason)} The preview is closed. Open it again once it is back.` : null)) : null;
  return <div className="shp p3-tab" aria-label="Shared app previews">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><MonitorPlay size={15} aria-hidden /> Previews</h3><span className="grow" />
          <button className="btn sm ghost" onClick={() => previewsRead.refresh(projectId)} aria-label="Read the previews again"><RefreshCw size={12} aria-hidden /> Refresh</button>
          <button className="btn sm primary" onClick={() => setOffering((v) => !v)} aria-expanded={offering}>Offer a preview…</button>
        </div>
        {!shell ? <p className="shp-banner p3-desktop-only" role="note">{PREVIEW_DESKTOP_ONLY}</p> : null}
        {standing ? <Standing durability={standing.durability} what={standing.what} /> : null}
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        {offering ? <section className="shp-card p3-offer-card" aria-labelledby="p3-offer-prev-h">
          <h4 id="p3-offer-prev-h">Offer an app running on this PC</h4>
          <OfferPreviewForm port={port} label={label} onPort={setPort} onLabel={setLabel} />
          <div className="tl-row"><button className="btn sm ghost" onClick={() => setOffering(false)}>Cancel</button><button className="btn sm primary" onClick={() => void offer()} disabled={!!portProblem(port) || !!labelProblem(label) || busy === 'offer'}>{busy === 'offer' ? 'Offering…' : 'Offer it'}</button></div>
        </section> : null}
        <div className="shp-cols p3-cols">
          <div className="shp-col">
            <section className="shp-card" aria-labelledby="p3-prevs-h">
              <h4 id="p3-prevs-h">Offered previews</h4>
              <ReadState read={read} what="the offered previews" onRetry={() => previewsRead.refresh(projectId)} isEmpty={(d) => !d.previews.length}
                empty={<p className="faint">No app preview is offered to you in this project. A member offers one running app by its port and chooses who may use it.</p>}>
                {() => <ul className="p3-shares">{items.map((p) => <PreviewCard key={p.previewId} item={p} people={people} me={me} thisDevice={thisDevice} open={open === p.previewId} busy={busy === p.previewId}
                  onOpen={() => void openPreview(p.previewId)} onClose={close}
                  onGrant={(personId, interact) => void act(p.previewId, `${interact ? 'Letting' : 'No longer letting'} ${ownerName(personId)} use “${p.label}”`, () => shareApi.grantPreview(projectId, p.previewId, personId, interact, newRequestKey()))}
                  onStop={() => void act(p.previewId, `Stopping sharing “${p.label}”`, () => shareApi.stopPreview(projectId, p.previewId, newRequestKey()))} />)}</ul>}
              </ReadState>
            </section>
          </div>
          <div className="shp-col">
            <section className="shp-card p3-view-card" aria-labelledby="p3-prev-view-h">
              <h4 id="p3-prev-view-h">Open preview</h4>
              {shown ? <PreviewSurface projectId={projectId} previewId={shown.previewId} label={shown.label} owner={ownerName(shown.owner)} onDisconnected={disconnected} />
                : <p className="faint">{shell ? 'Choose Open preview on an app offered to you. What you do in it acts on its owner’s app.' : PREVIEW_DESKTOP_ONLY}</p>}
              {shown && disconnected ? <div className="tl-row"><button className="btn sm" onClick={() => void openPreview(shown.previewId)} disabled={!!shareDown(shown)}>Open again</button><button className="btn sm ghost" onClick={close}>Close</button></div> : null}
            </section>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

function closeBoth(projectId: string, previewId: string): void {
  desktop.bridge?.collab?.preview?.close({ projectId, previewId });
  void shareApi.closePreview(projectId, previewId).catch(() => undefined);
}

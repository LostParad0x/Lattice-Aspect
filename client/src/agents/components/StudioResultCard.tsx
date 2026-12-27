import { useEffect, useRef, useState } from 'react';
import type { StudioAction } from '@shared/components-studio';
import { managedApi, sessionQuery } from '../managed-api';
import { studioApi } from '../../panels/studio-api';
import { studioDrafts } from '../../panels/media-modes';
import { dock } from '../../workspaces/dock';
import { newInteractionId } from './model';
import type { RendererProps } from './registry';
import { StudioResultFace } from './StudioResultFace';
import { STATE_WORD, actCall, cardState, drawnItem, filePath, heldPress, keptReadDue, liveReadDue, pressAnswered, pressOutcome, variationsCall, type KeptRead, type LiveRead, type StudioView } from './studio-model';
import '../../panels/creative-studio.css';

/**
 * A Creative Studio result in a conversation (Phase 2, component 2, WP5, 2026-11-25; docs/COMPONENTS.md "Phase 2"), loaded
 * lazily (registry.ts). It reads the run's live view (GET /api/local-media/studio/results/:id) once when the card comes into
 * view and again when its record has a newer revision, never on a timer; its kept record only when the live view says
 * Creative Studio no longer has the run, or the module is off. Its presses go through the act route as the person's own,
 * one id per press; Ask for variations through the reply route. Use these settings again, Start from this picture and Open
 * in Creative Studio open the Studio with its form filled in, and start nothing. StudioResultFace draws it.
 */
export default function StudioResultCard({ view: raw, sessionId, agentName, onView, blocked }: RendererProps) {
  const view = raw as StudioView, body = view.body;
  const [live, setLive] = useState<LiveRead>({ kind: 'unread' });
  const [kept, setKept] = useState<KeptRead>(view.evidence?.length ? { kind: 'unread' } : { kind: 'none' });
  const [visible, setVisible] = useState(false), [busy, setBusy] = useState<string>(), [problem, setProblem] = useState(''), [note, setNote] = useState(''), [copied, setCopied] = useState(false), [said, setSaid] = useState('');
  const box = useRef<HTMLElement>(null), readRev = useRef(-1), keptN = useRef(view.evidence?.length ?? 0), mounted = useRef(true), held = useRef<Record<string, string>>({}), inFlight = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // shown or not: the live view is read only while the card is in view
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return undefined; }
    // off-screen again: the next time it is shown it reads the live view again (what Make again's arming rests on)
    const seen = new IntersectionObserver((entries) => { const on = entries.some((e) => e.isIntersecting); if (!on) readRev.current = -1; setVisible(on); });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  useEffect(() => {
    if (!liveReadDue(visible, readRev.current, view.rev)) return;
    readRev.current = view.rev;
    setLive((l) => (l.kind === 'read' ? l : { kind: 'reading' }));
    void studioApi.result(body.runId, body.recipe, sessionId).then(
      (v) => { if (mounted.current) setLive({ kind: 'read', live: v }); },
      (e: Error & { status?: number; code?: string }) => { if (mounted.current) setLive(e.code === 'MODULE_OFF' ? { kind: 'off' } : { kind: 'failed', message: e.message }); },
    );
  }, [visible, view.rev, body.runId, body.recipe, sessionId]);
  // a newer kept record (a press that found the run changed) is read again when needed
  useEffect(() => { const n = view.evidence?.length ?? 0; if (n > keptN.current) { keptN.current = n; setKept({ kind: 'unread' }); } }, [view.evidence?.length]);
  useEffect(() => {
    if (!keptReadDue(view, live, kept)) return;
    setKept({ kind: 'reading' });
    void managedApi.componentEvidence(sessionId, view.id, view.evidence!.length).then(
      (r) => { if (mounted.current) setKept({ kind: 'read', value: r.value }); },
      () => { if (mounted.current) setKept({ kind: 'failed' }); },
    );
  }, [view, live, kept, sessionId]);
  // a change of state is said once it happens (the first draw is read with the card)
  const word = STATE_WORD[cardState(body, live)], heard = useRef(word);
  useEffect(() => { if (word !== heard.current) { heard.current = word; setSaid(`Creative Studio result ${word.toLowerCase()}.`); } }, [word]);

  // one id per action until the service answered that press, whatever the record's revision does meanwhile (review M1)
  const send = async (action: string, work: (id: string) => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(action); setProblem('');
    const press = heldPress(held.current, action, newInteractionId);
    held.current = press.held;
    try { onView(await work(press.id) as never); held.current = pressAnswered(held.current, action); sessionQuery(sessionId).refresh(); }
    catch (error) { const out = pressOutcome(error); if (!out.keepPress) held.current = pressAnswered(held.current, action); if (out.view) onView(out.view); setProblem(out.message); }
    finally { inFlight.current = false; setBusy(undefined); }
  };
  const act = (action: StudioAction) => void send(action, (id) => managedApi.actComponent(sessionId, view.id, actCall(view, action, id)));
  const variations = () => void send('variations', (id) => managedApi.replyComponent(sessionId, view.id, variationsCall(view, note, id)).then((v) => { setNote(''); return v; }));
  // layout only: the Studio opens with its form filled in; Create there is what makes anything
  const item = drawnItem(body, live, kept), liveItem = live.kind === 'read' ? live.live.item : undefined;
  const openStudio = (fill: boolean) => {
    if (fill && liveItem) studioDrafts.ask({ recipe: liveItem.recipe, values: liveItem.values, ...(liveItem.picture ? { picture: { reuse: liveItem.id, url: liveItem.picture.url, strength: liveItem.picture.strength } } : {}) });
    else if (fill && kept.kind === 'read') studioDrafts.ask({ recipe: kept.value.recipe, values: kept.value.values });
    dock.open('local-media', { mediaMode: 'studio' });
  };
  const start = () => {
    const index = liveItem?.files.findIndex((f) => f.kind === 'image' && !!f.url) ?? -1;
    if (!liveItem || index < 0) return;
    studioDrafts.ask({ start: { result: liveItem.id, index, url: liveItem.files[index]!.url! } });
    dock.open('local-media', { mediaMode: 'studio' });
  };
  const copyPath = () => { const p = filePath(body, live, kept); if (p) void navigator.clipboard?.writeText(p).then(() => setCopied(true), () => undefined); };
  return <StudioResultFace view={{ ...view, body }} agentName={agentName} live={live} kept={kept} busy={busy} problem={problem} blocked={blocked} note={note} copied={copied} said={said} boxRef={box}
    onAct={act} onVariations={variations} onNote={setNote} onReuse={() => openStudio(true)} onStart={start} onOpenStudio={() => openStudio(item.values && Object.keys(item.values).length > 0)} onCopyPath={copyPath} />;
}

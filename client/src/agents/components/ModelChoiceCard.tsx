import { useCallback, useEffect, useRef, useState } from 'react';
import { managedApi, sessionQuery, type ModelCardAction } from '../managed-api';
import { wsApi } from '../../workspaces/api';
import { dock } from '../../workspaces/dock';
import { newInteractionId } from './model';
import { heldPress, pressAnswered } from './studio-model';
import type { RendererProps } from './registry';
import { ModelChoiceFace, needsBeforePrimary } from './ModelChoiceFace';
import {
  actModelCall, cardStatus, chosenReplyCall, evidenceReadDue, initWindowSelection, lastModelPress,
  modelPressOutcome, pickWindow, problemCandidateIndex, resyncWindowSelection, shownCandidate, transferPollDue, windowValues,
  type EvidenceRead, type ModelCardView, type ModelEvidenceView, type TransferRead, type WindowSelection,
} from './model-card-model';

/**
 * Interactive model comparison and model choice card in a managed conversation (Milestone 2, 2026-11-28;
 * docs/COMPONENTS.md "Model comparison card"), loaded lazily from registry.ts for both `model-choice` and `model-compare`.
 *
 * - Reads its kept evidence snapshot once when visible (and again if a press writes a second snapshot `e2`), zero network.
 * - Reads live download/setup progress ONLY when this card's own press started a job that has not yet reached a terminal
 *   state, polling every 1.5 s while visible and active, stopping immediately once terminal or off-screen.
 * - Pressing Download or Download and set up calls the guarded act route with `{ rev, interactionId, action, option? }`.
 * - Pressing Cancel calls the guarded owner cancel route for the active download set or one-click setup run, whose end hook
 *   records `cancelled` durably on this card.
 */
export default function ModelChoiceCard({ view: raw, sessionId, agentName, onView, blocked }: RendererProps) {
  const view = raw as ModelCardView, body = view.body;
  const [evidence, setEvidence] = useState<EvidenceRead>(view.evidence?.length ? { kind: 'unread' } : { kind: 'none' });
  const [transfer, setTransfer] = useState<TransferRead>({ kind: 'idle' });
  const [selection, setSelection] = useState<WindowSelection>(() => initWindowSelection(body));
  const [working, setWorking] = useState(false);
  // the candidate shown as the recommendation (undefined: the best ranked) and whether its alternatives are open (slice 2)
  const [focus, setFocus] = useState<number>();
  const [alts, setAlts] = useState(false);
  // Details and options: closed at rest; opened by itself (never closed by itself) when the candidate shown needs a choice
  // there before its Download and set up can be pressed
  const needs = !!needsBeforePrimary(body.candidates[shownCandidate(body, focus)]!, windowValues(selection)[shownCandidate(body, focus)]);
  const [more, setMore] = useState(needs);
  useEffect(() => { if (needs) setMore(true); }, [needs]);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<{ message: string; candidate?: number }>();
  const [said, setSaid] = useState('');

  const box = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  const readEvidenceCount = useRef(0);
  const held = useRef<Record<string, string>>({});
  const inFlight = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // Re-sync windows on revision: never carry an app default or formerly-plain pick into a tight window
  useEffect(() => {
    setSelection((prev) => resyncWindowSelection(prev, body));
  }, [body]);

  // Track viewport visibility so no requests or polls happen off-screen
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return undefined; }
    const observer = new IntersectionObserver((entries) => { setVisible(entries.some((e) => e.isIntersecting)); });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Load kept evidence snapshot (e1 or e2) once when visible
  useEffect(() => {
    if (!evidenceReadDue(visible, view, readEvidenceCount.current)) return;
    const n = view.evidence!.length;
    readEvidenceCount.current = n;
    setEvidence((prev) => (prev.kind === 'read' ? prev : { kind: 'reading' }));
    void managedApi.componentEvidence<ModelEvidenceView>(sessionId, view.id, n).then(
      (r) => { if (mounted.current) setEvidence({ kind: 'read', value: r.value }); },
      () => { if (mounted.current) setEvidence({ kind: 'failed' }); },
    );
  }, [visible, view, sessionId]);

  const last = lastModelPress(view);
  const jobId = last?.job, jobKind = last?.jobKind, hasEnded = !!last?.ended;

  const readTransfer = useCallback(async (kind: 'set' | 'run') => {
    try {
      if (kind === 'set') {
        const r = await wsApi.localModelDownload();
        if (!mounted.current) return;
        setTransfer({ kind: 'read', set: r.set ?? null, download: r.download });
        if (r.set && r.set.id === jobId && r.set.state !== 'running') sessionQuery(sessionId).refresh();
      } else {
        const r = await wsApi.localOneClick();
        if (!mounted.current) return;
        setTransfer({ kind: 'read', run: r.run ?? null });
        if (r.run && r.run.id === jobId && r.run.state !== 'running') sessionQuery(sessionId).refresh();
      }
    } catch (error) {
      if (!mounted.current) return;
      const e = error as Error & { code?: string };
      setTransfer(e.code === 'MODULE_OFF' ? { kind: 'off' } : { kind: 'failed', message: e.message });
    }
  }, [jobId, sessionId]);

  // Initial live read when a job was started and has not ended yet
  useEffect(() => {
    if (!visible || !jobId || !jobKind || hasEnded) return;
    setTransfer((prev) => (prev.kind === 'read' ? prev : { kind: 'reading' }));
    void readTransfer(jobKind);
  }, [visible, jobId, jobKind, hasEnded, view.rev, readTransfer]);

  // Poll live transfer ONLY while visible and this card's own started job is actively running
  const shouldPoll = transferPollDue(visible, view, transfer);
  useEffect(() => {
    if (!shouldPoll || !jobKind) return undefined;
    const t = window.setInterval(() => { void readTransfer(jobKind); }, 1500);
    return () => window.clearInterval(t);
  }, [shouldPoll, jobKind, readTransfer]);

  // Announce status transitions once to screen readers
  const status = cardStatus(view, transfer);
  const heard = useRef(status.chip);
  useEffect(() => {
    if (status.chip !== heard.current) {
      heard.current = status.chip;
      setSaid(`Model card ${status.chip.toLowerCase()}.`);
    }
  }, [status.chip]);

  const mintPressId = () => {
    try { return newInteractionId(); }
    catch { return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`; }
  };

  const send = async (key: string, work: (id: string) => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(key); setProblem(undefined); setVisible(true);
    try {
      const press = heldPress(held.current, key, mintPressId);
      held.current = press.held;
      const next = await work(press.id);
      if (mounted.current) onView(next as never);
      held.current = pressAnswered(held.current, key);
      sessionQuery(sessionId).refresh();
    } catch (error) {
      const out = modelPressOutcome(error);
      if (!out.keepPress) held.current = pressAnswered(held.current, key);
      if (out.view && mounted.current) onView(out.view);
      if (mounted.current) {
        setProblem({ message: out.message, candidate: problemCandidateIndex(key) });
        setSaid(out.message);
      }
      if (!out.view && out.refresh) {
        const fresh = await managedApi.component(sessionId, view.id).catch(() => undefined);
        if (fresh && mounted.current) onView(fresh);
        sessionQuery(sessionId).refresh();
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(undefined);
    }
  };

  const onAct = (action: ModelCardAction, option?: number) =>
    void send(action, (id) => managedApi.actComponent(sessionId, view.id, actModelCall(view, action, id, option)));

  const onTell = (rank: number, win: number | undefined) =>
    void send(`chosen-${rank}`, (id) => managedApi.replyComponent(sessionId, view.id, chosenReplyCall(view, rank, win, id)));

  const onCancel = async (kind: 'set' | 'run') => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy('cancel'); setProblem(undefined);
    try {
      if (kind === 'set') {
        const s = await wsApi.cancelModelSet();
        if (mounted.current) setTransfer((prev) => ({ kind: 'read', ...(prev.kind === 'read' ? prev : {}), set: s }));
      } else {
        const r = await wsApi.cancelOneClick();
        if (mounted.current) setTransfer((prev) => ({ kind: 'read', ...(prev.kind === 'read' ? prev : {}), run: r }));
      }
      // Refresh the conversation snapshot so the durable `ended: cancelled` revision lands immediately
      const fresh = await managedApi.component(sessionId, view.id).catch(() => undefined);
      if (fresh && mounted.current) onView(fresh);
      sessionQuery(sessionId).refresh();
    } catch (error) {
      const message = (error as Error)?.message || 'Could not cancel.';
      if (mounted.current) {
        setProblem({ message });
        setSaid(message);
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(undefined);
    }
  };

  const onOpenLocal = (repo?: string) => {
    // Layout only: opens Local models on Find a model (for Hugging Face) or Recommended (for catalog/pick); starts nothing
    dock.open('local-models', { localPlace: repo ? 'find' : 'recommended' });
  };

  return (
    <ModelChoiceFace
      view={view}
      agentName={agentName}
      evidence={evidence}
      transfer={transfer}
      windows={windowValues(selection)}
      working={working}
      busy={busy}
      problem={problem?.message}
      problemCandidate={problem?.candidate}
      blocked={blocked}
      said={said}
      boxRef={box}
      onWindow={(index, win) => setSelection((prev) => pickWindow(prev, body, index, win))}
      onAct={onAct}
      onTell={onTell}
      onOpenLocal={onOpenLocal}
      onCancel={(kind) => void onCancel(kind)}
      onWorking={setWorking}
      focus={focus}
      alts={alts}
      onFocus={(index) => { setFocus(index); setAlts(false); }}
      onAlts={setAlts}
      more={more}
      onMore={setMore}
    />
  );
}

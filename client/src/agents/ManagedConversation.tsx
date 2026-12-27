import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { listenCompose } from '../workspaces/compose';
import { AppWindow, ArrowUp, Check, History, CircleStop, Ellipsis, ListChecks, Settings2, Activity, PanelsTopLeft, Share2, Eye, EyeOff, Reply } from 'lucide-react';
import { retryableHold, type Backend, type ManagedAction, type ManagedEvent } from '@shared/unified';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { managedApi, sessionQuery, useManaged, warmApproval, type LiveSnapshot } from './managed-api';
import { CAP } from './session-cache';
import { useManagedDraft } from './managed-draft';
import './managed.css';
import './components/components.css';
import './turn.css';
import { api } from '../api';
import type { AgentProvider, AgentTranscriptPage } from '@shared/types';
import { Modal } from '../components/ui';
import { markedRequestText } from './components/RequestText';
import { canOpenInClaudeApp, DesktopCustody, KeptProcessesList, openInClaudeApp, recoveryDiagnostic, RuntimeCustody } from './RuntimeCustody';
import { allRows, continueRows, isComponentRow, rowState, turnHeads, type MessageRow, type Row } from './steps';
import { AgentHead, StepCard, turnPill, useMeasuredHeight, useTurnIdentity } from './TurnParts';
import { agentProse, chatRows, deliveredMessage } from './chat-view';
import { ModelPicker } from './ModelPicker';
import { ChatUpdate } from './updates';
import { Folded } from '../components/Folded';
import { foldRuns } from './work';
import { restInView, restNeeded, type RestState } from './thread-scroll';
import { pointerRunKey, useSideWork } from './side-context';
import { appliedFiles, changesRunKey } from '../panels/changes-work';
import { transcriptSources } from '../panels/side-work';
import { runtimeLabel } from '@shared/identity';
import { ComponentRow, ComponentsList } from './components/ComponentRow';
import { RequestCard, WaitingDecision } from './components/RequestCard';
import { componentPointerOf, type ComponentView } from '@shared/components';
import { pointerRevs, replyBody, replyNote, replyRefOf, sendBlockOf } from './components/model';
import { ACTIVE_EXECUTION, latestTurn, sendRecords, sessionWarning } from './send-records';
import { providerName } from './capability';
import { LocalServerBlock, pickServer, useLocalServers } from './LocalServer';
import { localServerView } from './local-server';
import { attachmentImageNote, attachmentsUnsupported, type AttachmentInfo, type MessageAttachments as SentAttachments } from '@shared/attachments';
import { AttachButton, AttachmentChips, MessageAttachments, useAttachments, useDropZone } from '../attachments/Attachments';
import { LimitNotice } from './CarryOn';
import { outbox, queuedBehind, reconcile, sendNote, type Echo } from './outbox';
import { deliverSend, enqueueSend, lostRequest, type SendDeps } from './send-flow';
import { useWarmStart, warmable } from './warm';
import { FileIssueButton } from '../issues/MessageIssue';
import { CopyReply, ReplyMarkdown } from '../components/ReplyMarkdown';
import { scrollSaver } from './scroll-save';
import { mediaFileUrl, mediaNoteOf } from '@shared/local-media-note';
import { pictureNoteOf } from '@shared/picture-note';

/** How many rows a chat shows at first, and adds each time earlier ones are asked for. */
const ROWS = 100;

// Loading an older page should not move the conversation or take focus from a draft.
// A closed or replaced dialog cannot display a late reply for another conversation.
function SavedMessages({ id, provider, close }: { id: string; provider: AgentProvider; close: () => void }) {
  const [page, setPage] = useState<AgentTranscriptPage>();
  const [error, setError] = useState('');
  const [before, setBefore] = useState<number>();
  useEffect(() => {
    let current = true;
    setPage(undefined);
    setError('');
    void api.agentTranscript(provider, id, { before }).then(
      (result) => { if (current) setPage(result); },
      (e: Error) => { if (current) setError(e.message); },
    );
    return () => { current = false; };
  }, [id, provider, before]);
  return <Modal title="Saved messages" onClose={close} footer={<>
    {page?.hasEarlier && <button className="btn" onClick={() => setBefore(page.start)}>Earlier messages</button>}
    {before !== undefined && <button className="btn" onClick={() => setBefore(undefined)}>Latest messages</button>}
    <button className="btn" onClick={close}>Close history</button>
  </>}>
    {error ? <p role="alert">{error}</p> : !page ? <p role="status">Loading messages…</p>
      : !page.events.length ? <p>No saved messages found.</p>
      : <div className="managed-record">{page.events.map((event) => <div key={event.id}><strong>{event.role}</strong><pre>{event.text}</pre></div>)}</div>}
  </Modal>;
}

export function openWorkbench(id: string, sessionKey: string) {
  const conversation = dock.open('conversation', { sessionKey });
  const requests = dock.open('managed-requests', { sessionId: id }, { position: { referencePanel: conversation, direction: 'right' }, share: 0.36 });
  const activity = dock.open('managed-activity', { sessionId: id }, { position: { referencePanel: requests, direction: 'below' }, share: 0.5 });
  dock.open('managed-context', { sessionId: id }, { position: { referencePanel: activity, direction: 'within' }, inactive: true });
  dock.open('managed-changes', { sessionId: id }, { position: { referencePanel: activity, direction: 'within' }, inactive: true });
}

export function ManagedConversation({ id, visible = true, scrollTop = 0, followTail = true, saveScroll }: { id: string; visible?: boolean; scrollTop?: number; followTail?: boolean; saveScroll?: (state: { scrollTop: number; followTail: boolean }) => void }) {
  const { data, error } = useManaged(id, visible);
  const [historyFor, setHistoryFor] = useState<string>();
  const [busy, setBusy] = useState(false), [issue, setIssue] = useState(''), [showUnsent, setShowUnsent] = useState(false);
  // the user's messages on their way (outbox.ts): shown at once, replaced by the journal's record when it arrives
  const echoes = useSyncExternalStore(outbox.subscribe, () => outbox.list(id));
  const putBackDone = useSyncExternalStore(outbox.subscribe, outbox.putBack);
  // a send on its way (or one whose answer was lost) holds the draft's autosave, which would move the version it needs
  const sending = echoes.some((e) => e.state === 'sending' || e.state === 'lost');
  const draft = useManagedDraft(id, visible, busy || sending), { text, version } = draft;
  // Attachments (2026-11-07): the paperclip, a drop on the composer or a pasted image; unsent ones stay with the conversation
  const att = useAttachments('managed', id, visible);
  const drop = useDropZone(att.add, busy);
  const recoveredUnknown = useRef(new Set<string>());
  useEffect(() => { warmApproval(); }, []);
  // Start agents before you send (package C, warm.ts): a keystroke here (never a focus or a panel opening) asks the service
  // to start this conversation's runtime ahead of the send; the service decides whether it may
  const warmOn = useApp((st) => st.ws?.preferences.warmStart) !== false, typedAt = useRef(0), ws = data?.session;
  const warmEligible = !!data && !!ws && warmable(ws, warmOn) && !ACTIVE_EXECUTION.includes(ws.execution) && ws.execution !== 'unknown' && !ws.archivedAt && !ws.heldBy?.blocksSend && !data.actions.some((a) => a.delivery === 'pending') && !data.availability && !data.shuttingDown && !att.items.length && !draft.handoffDispatchId;
  const warm = useWarmStart(id, warmEligible, text, typedAt.current);
  useEffect(() => {
    const unresolved = data?.session.execution === 'unknown' ? data.actions.find(a => a.id === data.session.activeAction && a.delivery === 'unknown') : undefined;
    if (!unresolved?.text || busy || sending || !draft.version || draft.dirty || draft.text || recoveredUnknown.current.has(unresolved.id)) return;
    // A transport can fail after the HTTP enqueue receipt. Retain the uncertain intent in an empty editor,
    // never replace newer typing, and never send it automatically. The durable action remains the authority.
    recoveredUnknown.current.add(unresolved.id); void managedApi.restoreText(unresolved.id).then(value => draft.restore(value.text, value.handoffDispatchId)).catch(e => setIssue(e.message));
  }, [data, busy, sending, draft]);
  // the Build workspace's contextual actions (Explain, Review, Request changes) put their text here as a draft; never sent
  const box = useRef<HTMLTextAreaElement>(null), composeRef = useRef<(add: string) => void>(() => undefined);
  composeRef.current = (add) => {
    const next = text.trim() ? `${text.replace(/\s+$/, '')}\n${add}` : add;
    draft.edit(next);
    requestAnimationFrame(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(next.length, next.length); } });
  };
  useEffect(() => listenCompose((req) => { if (!visible) return false; composeRef.current(req.text); return true; }), [visible]);
  const transcript = useRef<HTMLDivElement>(null), nearBottom = useRef(followTail), restored = useRef(false), initialScroll = useRef(scrollTop);
  // the place is written to the panel once the scrolling stops, and at once when the panel is hidden or goes (scroll-save.ts)
  const saveRef = useRef(saveScroll);
  saveRef.current = saveScroll;
  const scrollSave = useMemo(() => scrollSaver((place) => saveRef.current?.(place)), []);
  useEffect(() => { if (!visible) scrollSave.flush(); }, [visible, scrollSave]);
  useEffect(() => () => scrollSave.flush(), [scrollSave]);
  // in the workspace frame (2026-10-30) a run of tool calls shows as one step card between the messages
  const frame = document.documentElement.hasAttribute('data-frame');
  // the journal's rows, worked out again only when the journal grows; the stream's provisional events on top cost what they add
  const durable = useMemo(() => rowState(data?.events ?? [], frame), [data?.events, frame]);
  // the agent's notes between its calls fold into the run (work.ts foldRuns): one turn's work is one fold, its reply after it
  // the turns with nothing to show go first and the newest rows are counted after, so quiet turns never push out a real exchange
  const every = useMemo(() => allRows(continueRows(durable, data?.live ?? [], frame)), [durable, data?.live, frame]);
  const chat = useMemo(() => chatRows(foldRuns(every)), [every]);
  const [showing, setShowing] = useState(ROWS), keepPlace = useRef<number | undefined>(undefined);
  const rows = useMemo(() => (chat.length > showing ? chat.slice(-showing) : chat), [chat, showing]);
  const showMore = () => { const el = transcript.current; if (el) keepPlace.current = el.scrollHeight - el.scrollTop; nearBottom.current = false; setShowing((n) => n + ROWS); };
  // older rows come in above the one being read, which stays where it is
  useLayoutEffect(() => { const el = transcript.current; if (el && keepPlace.current !== undefined) el.scrollTop = el.scrollHeight - keepPlace.current; keepPlace.current = undefined; }, [showing]);
  // when the conversation's side panel opened by itself for a turn's work, that turn says where the work went (slice 3)
  const side = useSideWork();
  const pointerKey = useMemo(() => pointerRunKey(rows, side?.pointer), [rows, side?.pointer]);
  const showSide = side?.show, pointerSection = side?.pointer?.section;
  const onPointer = useCallback(() => { if (showSide && pointerSection) showSide(pointerSection); }, [showSide, pointerSection]);
  // the files this conversation changed, told to the conversation's tabs for the work view (slice 4); the newest run that
  // changed one carries the line that opens it, and every file chip opens it at that file's row
  const changes = side?.changes;
  const changedFiles = useMemo(() => appliedFiles(rows), [rows]);
  const changesKey = useMemo(() => changesRunKey(rows), [rows]);
  const report = changes?.report, review = changes?.review;
  const changedAt = useMemo(() => { const r = rows.find((x) => 'steps' in x && x.key === changesKey) as { startedAt?: string; endedAt?: string } | undefined; return r?.endedAt ?? r?.startedAt; }, [rows, changesKey]);
  // the files it read and changed, by the same reader as its rows (side-work.ts transcriptSources): the side panel's Sources
  const sources = useMemo(() => transcriptSources(rows.flatMap((r) => ('steps' in r ? r.steps : [])), data?.session.cwd, data?.session.projectId), [rows, data?.session.cwd, data?.session.projectId]);
  useEffect(() => { if (report && data) report({ sessionId: id, files: changedFiles, at: changedAt, cwd: data.session.cwd, projectId: data.session.projectId, who: runtimeLabel(data.session.provider), sources }); }, [report, id, changedFiles, changedAt, sources, data?.session.cwd, data?.session.projectId, data?.session.provider]); // eslint-disable-line react-hooks/exhaustive-deps
  const onChanges = useCallback((file?: string) => (review ? review(file) : false), [review]);
  const pending = useMemo(() => reconcile(echoes, [...(data?.events ?? []), ...(data?.live ?? [])]), [echoes, data?.events, data?.live]);
  const preflight = openCodePreflight(data);
  const preflightOnMessage = preflight && rows.some(e => !('steps' in e) && e.kind === 'user' && e.actionId === preflight.actionId);
  // an echo whose record is in and whose send has answered is forgotten; its row is the journal's now
  useEffect(() => { if (pending.settled.length) outbox.remove(id, pending.settled); }, [id, pending.settled]);
  // the newest row's length: a growing reply keeps the end in view while the reader is there, and only then
  const last = rows.at(-1), tailSize = `${rows.length}:${last && !('steps' in last) ? last.text.length : last ? last.steps.length : 0}:${pending.shown.length}:${preflight?.text ?? ''}`, loaded = data !== undefined;
  useLayoutEffect(() => {
    const el = transcript.current;
    if (!visible || !el) return;
    if (!restored.current) { el.scrollTop = initialScroll.current; restored.current = true; }
    if (nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [tailSize, visible, loaded]);
  // the floating composer and what sits with it (2026-12-01, Beautiful UI's harness): measured, so the thread keeps that much
  // room under its last row; while the reader is at the end, a change in that room or in the thread's own height (a fold
  // opening, a row arriving) keeps the end in view
  const [dockRef, dockH] = useMeasuredHeight<HTMLDivElement>();
  const column = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const el = transcript.current; if (visible && el && restored.current && nearBottom.current) el.scrollTop = el.scrollHeight; }, [dockH, visible]);
  useEffect(() => {
    const el = column.current, view = el?.ownerDocument.defaultView;
    if (!el || !view || typeof view.ResizeObserver === 'undefined' || !visible) return;
    const ro = new view.ResizeObserver(() => { const t = transcript.current; if (t && restored.current && nearBottom.current) t.scrollTop = t.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible, loaded]);
  // a request that starts waiting is brought into view once at the thread's end, its decisions resting above the floating
  // composer (thread-scroll.ts restDelta: the dock's height and 16px off the transcript's foot), however long the command;
  // only the transcript scrolls (scrollIntoView would scroll the boxes around it too)
  const pendingIds = (data?.requests ?? []).filter((r) => r.state === 'pending').map((r) => r.id), inlineRequest = pendingIds.length === 1 ? pendingIds[0] : undefined;
  // (slice 4, first real turn) and again while it waits whenever the thread's width, the dock's height or the card's own
  // height changes (thread-scroll.ts restNeeded): a request that arrived as the work view docked the thread at 400px, or
  // whose card laid itself out after the first look, had been left under the composer
  const rested = useRef<RestState | undefined>(undefined);
  const dockHNow = useRef(dockH);
  dockHNow.current = dockH;
  useEffect(() => {
    const t = transcript.current;
    if (!inlineRequest || !visible || !t) { rested.current = undefined; return undefined; }
    let watched: Element | undefined;
    const rest = () => {
      const card = t.querySelector<HTMLElement>('.tp-request'), foot = card?.querySelector('.rq-foot') ?? card;
      if (!card || !foot) return;
      if (watched !== card) { if (watched) ro?.unobserve(watched); ro?.observe(card); watched = card; }
      const now: RestState = { request: inlineRequest, width: t.clientWidth, dock: dockHNow.current, card: card.offsetHeight };
      if (!restNeeded(rested.current, now)) return;
      rested.current = now;
      restInView(t, foot, now.dock);
      nearBottom.current = t.scrollHeight - t.scrollTop - t.clientHeight < 100;
    };
    const view = t.ownerDocument.defaultView;
    const ro = view && typeof view.ResizeObserver !== 'undefined' ? new view.ResizeObserver(() => rest()) : undefined;
    ro?.observe(t);
    rest();
    const frame = view?.requestAnimationFrame(rest);
    return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); ro?.disconnect(); };
  }, [inlineRequest, visible, dockH]);
  // a turn started here or from elsewhere (a team, another window) makes this panel's last error about an earlier attempt
  const turn = data ? latestTurn(data.actions) : undefined;
  useEffect(() => { if (turn) setIssue(''); }, [turn]);
  // a Local · Strata agent's model server (WP11c, 2026-11-04): Start it here when it does not answer; Send waits for it
  const localStrata = data?.session.provider === 'local' && data.session.config.localRuntime !== 'hermes';
  const servers = useLocalServers(visible && localStrata), server = localStrata ? pickServer(servers.list, data?.session.config.localEndpoint) : undefined;
  const actions = useMemo(() => new Map((data?.actions ?? []).map((a) => [a.id, a])), [data?.actions]);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setIssue(''); try { await fn(); sessionQuery(id).refresh(); } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); } };
  const focusEnd = () => requestAnimationFrame(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
  // what a user row offers when its message was not delivered: its text back in the composer, in one action
  const putBackRef = useRef<(actionId: string) => void>(() => undefined);
  putBackRef.current = (actionId) => void act(async () => {
    const value = await managedApi.restoreText(actionId);
    if (value.handoffDispatchId) { if (draft.currentText().trim()) throw new Error('This was restored agent text: empty the composer first, then put it back to review it again.'); draft.restore(value.text, value.handoffDispatchId); }
    else if (!draft.putBack(value.text)) throw new Error('The message box has restored agent text. Send or clear it first.');
    outbox.markPutBack(actionId); focusEnd();
  });
  const onPutBack = useMemo(() => (actionId: string) => putBackRef.current(actionId), []);
  // a question's answer whose message ended (failed, held, cancelled; docs/COMPONENTS.md): its exact text into the composer
  // to send by hand, never sent from here
  const putBackTextRef = useRef<(text: string) => void>(() => undefined);
  putBackTextRef.current = (value) => { if (!draft.putBack(value)) { setIssue('The message box has restored agent text. Send or clear it first.'); return; } focusEnd(); };
  const onPutBackText = useMemo(() => (value: string) => putBackTextRef.current(value), []);
  // the snapshot's interactive components by id (2026-11-25): each component row draws its own record from here
  const componentsById = useMemo(() => new Map<string, ComponentView>((data?.components ?? []).map((c) => [c.id, c])), [data?.components]);
  // the newest pointer revision of each (a row whose record the snapshot does not hold reads it again for a newer one), and
  // which components have a row drawn (what needs the person and has none is drawn first in the Components list)
  const revs = useMemo(() => pointerRevs([...(data?.events ?? []), ...(data?.live ?? [])]), [data?.events, data?.live]);
  const drawnComponents = useMemo(() => new Set(rows.filter(isComponentRow).map((r) => r.component)), [rows]);
  // an answer whose held message the conversation's Retry takes (retryableHold over the snapshot's actions): its card points there
  const retryHolds = useMemo(() => {
    const out = new Set<string>(), all = data?.actions ?? [];
    for (const c of data?.components ?? []) { if (c.delivery?.state !== 'held' || !c.drawable) continue; const id = c.interactions.at(-1)?.actionId, a = id ? all.find((x) => x.id === id) : undefined; if (a && retryableHold(a, all)) out.add(c.id); }
    return out;
  }, [data?.components, data?.actions]);
  // "File an issue from this message" (Issues B1): what a row needs to name its conversation, kept stable for the memo
  const issueCtx = useMemo(() => ({ conversationId: id, label: data?.session.title || 'a managed conversation', projectId: data?.session.projectId }), [id, data?.session.title, data?.session.projectId]);
  // the turn's anatomy (TurnParts.tsx, 2026-11-30): who answers, once per turn, in its crew identity; the newest step card,
  // and whether any of the agent's text has come after it
  const ident = useTurnIdentity(id, data?.session.config.role, visible);
  const turns = useMemo(() => turnLayout(rows), [rows]);
  if (!data) return <div className="sw-quiet" role="status">{error ?? 'Loading conversation…'}</div>;
  const s = data.session, active = ACTIVE_EXECUTION.includes(s.execution), warning = recoveryDiagnostic(data) ? undefined : sessionWarning(s), records = sendRecords(data.actions);
  // an open question in an archived conversation, or one another front end holds, is shown read only with the reason
  const sendBlock = sendBlockOf(s);
  const hasHistory = s.provider !== 'antigravity' && s.provider !== 'local';
  const older = !!data.earlier || data.events.length >= CAP;
  // the agent's head (TurnParts.tsx): its name as the crew names it (shared/identity.ts runtimeLabel) and, in a team, its role
  const agentName = runtimeLabel(s.provider), headSub = ident.handle ? ident.role ?? '' : '';
  const headTitle = [agentName, ident.handle, ident.role].filter(Boolean).join(' · ');
  // how its last reply ended, only when it did not end well; a reply under way says so at its head
  const ended = s.execution === 'failed' ? 'Its last reply failed' : s.execution === 'interrupted' ? 'Stopped' : undefined;
  const outcome = s.outcome === 'accepted' ? 'Accepted' : s.outcome === 'needs-work' ? 'Needs work' : undefined;
  // a message that waits, or one that did not go through: its own words, never the instructions the app sent around them
  const record = (a: ManagedAction, earlier = false) => { const sent = a.text ? deliveredMessage(a.text) : undefined, words = sent ? `${sent.from ? `${sent.from}: ` : ''}${sent.text}` : a.text ?? ''; return <details className={earlier ? 'managed-earlier-send' : 'managed-queued'} key={a.id}><summary>{SEND_WORDS[a.delivery === 'pending' && a.failureCode === 'PAUSED' ? 'held' : a.delivery] ?? a.delivery}{earlier ? <> <time>{hhmm(a.createdAt)}</time></> : null} · {words.slice(0, 80)}</summary><pre>{words}</pre>{a.error ? <p>{a.error}</p> : null}{a.delivery === 'pending' ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.cancel(a.id))}>Cancel queued message</button> : <>{retryableHold(a, data.actions) && sendable ? <button className="btn sm" disabled={busy} title="Puts this message back in the agent’s queue. Lattice Aspect checks the repository again before the reply" onClick={() => void act(() => managedApi.retry(a.id))}>Retry</button> : null}<button className="btn ghost sm" disabled={busy || !!text.trim()} onClick={() => void act(async () => { const value = await managedApi.restoreText(a.id); draft.restore(value.text, value.handoffDispatchId); outbox.markPutBack(a.id); })}>Put back in the message box</button></>}</details>; };
  const requests = data.requests.filter((r) => r.state === 'pending');
  // while the Claude app holds it, or until it is taken back from there, nothing is sent from here (wave 5 P1)
  const sendable = !s.heldBy?.blocksSend && !s.archivedAt && s.execution !== 'unknown' && !data.shuttingDown && !data.availability && !data.custodyUnavailable && !(s.binding.nativeIdentityRequired && !s.binding.nativeId) && !(data.custody && !['released', 'attested'].includes(data.custody.state) && !active) && !(server && localServerView(server).sendBlocked);
  const cannotAttach = attachmentsUnsupported(s.provider, s.config);
  // what an attached image becomes for this runtime, said before it is sent (upgrade plan 3.3)
  const imageNote = att.items.some(a => a.image) ? attachmentImageNote(s.provider, s.config) : undefined;
  // what a send needs of this conversation once it is off the keypress (send-flow.ts); every part reads the present, not the
  // render the send began in
  const deps: SendDeps = { commit: draft.commit, post: (input) => managedApi.send(id, input), afterSend: draft.afterSend, editorText: draft.currentText, refreshAttachments: () => void att.refresh(), refreshSnapshot: () => sessionQuery(id).refresh() };
  const send = () => {
    const body = text.trim();
    if (!body || !version || !sendable || draft.error || draft.handoffDispatchId || att.uploading) return;
    if (cannotAttach && att.ids.length) { setIssue(cannotAttach); return; }
    // Enter shows the message and empties the composer in this frame; nothing is awaited before it
    const files: AttachmentInfo[] = att.items.map(({ id: fileId, name, size, type }) => ({ id: fileId, name, size, type }));
    const echo = outbox.add({ sessionId: id, text: body, attachments: files, after: data.cursor });
    draft.clear(); att.hide(files.map((f) => f.id)); setIssue(''); nearBottom.current = true; warm.sent();
    if (typeof performance !== 'undefined') performance.mark(`aos:echo:${echo.localId}`);
    void enqueueSend(id, () => deliverSend(id, echo, files.map((f) => f.id), deps));
  };
  // a lost one again with its exact request; a refused one as a new send of the same text (nothing was taken)
  const retryEcho = (echo: Echo) => {
    const lost = echo.state === 'lost' ? lostRequest(echo.localId) : undefined;
    outbox.update(id, echo.localId, { state: 'sending', error: undefined });
    void enqueueSend(id, () => deliverSend(id, echo, echo.attachments.map((f) => f.id), deps, lost));
  };
  const putBackEcho = (echo: Echo) => {
    if (!draft.putBack(echo.text)) { setIssue('The message box has restored agent text. Send or clear it first.'); return; }
    outbox.remove(id, [echo.localId]); focusEnd();
  };
  const more = (doc: Document): MenuEntry[] => [
    ...(hasHistory ? [{ id: 'history', label: 'Saved messages', icon: <History size={14} />, onSelect: () => setHistoryFor(id) }] : []),
    ...(records.earlier.length ? [{ id: 'unsent', label: 'Unsent messages', hint: String(records.earlier.length), icon: <Reply size={14} />, onSelect: () => setShowUnsent(true) }] : []),
    { id: 'settings', label: 'Settings and permissions', icon: <Settings2 size={14} />, onSelect: () => dock.open('managed-context', { sessionId: id }) },
    { id: 'activity', label: 'Runtime activity', icon: <Activity size={14} />, onSelect: () => dock.open('managed-activity', { sessionId: id }) },
    { id: 'workbench', label: 'Open workbench panels', icon: <PanelsTopLeft size={14} />, onSelect: () => openWorkbench(id, s.key) },
    'separator',
    { id: 'review', label: 'Request a review…', icon: <Share2 size={14} />, onSelect: () => useApp.getState().setModal({ kind: 'handoff', projectId: s.projectId, sourceKey: s.key, mode: 'review' }) },
    ...(canOpenInClaudeApp(s, data.actions.some((a) => a.delivery === 'pending')) ? [{ id: 'claude-app', label: 'Open in Claude app…', icon: <AppWindow size={14} />, onSelect: () => void openInClaudeApp(s, setIssue, doc) }] : []),
  ];
  return <div className="managed-conversation sw-fill">
    {/* only what the person can act on or must know (the owner, 2026-12-23); the tools are in the message box's More menu */}
    {ended || outcome || s.heldBy || data.kept?.length ? <div className="managed-info">
      {ended || outcome ? <header className="managed-header">{ended ? <span className="managed-status">{ended}</span> : null}{outcome ? <span className="faint">{outcome}</span> : null}</header> : null}
      <DesktopCustody session={s} />
      {data.kept?.length ? <KeptProcessesList processes={data.kept} compact onChanged={() => sessionQuery(id).refresh()} /> : null}
    </div> : null}
    <RuntimeCustody snapshot={data} />
    {warning ? <div className="sw-warn-note" role="alert">{warning}</div> : null}
    {error ? <div className="sw-warn-note">Connection unavailable: {error}</div> : null}
    {requests.length ? <div className="managed-waiting">
      <ListChecks size={14} aria-hidden />
      {requests.length === 1
        ? <WaitingDecision key={requests[0]!.id} request={requests[0]!} refresh={() => sessionQuery(id).refresh()} />
        : <span>{requests.length} requests waiting</span>}
      <button className="btn sm" onClick={() => dock.open('managed-requests', { sessionId: id })}>Open requests</button>
    </div> : null}
    <div className="tp-thread" style={{ '--tp-dock-h': `${dockH}px` } as CSSProperties}>
    <div className="managed-transcript tp-transcript" ref={transcript} onScroll={(e) => { if (!visible || !restored.current) return; const el = e.currentTarget; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100; scrollSave.note({ scrollTop: el.scrollTop, followTail: nearBottom.current }); }}>
      <div className="tp-column" ref={column}>
      {!rows.length && !pending.shown.length && !preflight && !older ? <div className="sw-quiet">{every.length ? 'This agent has read its team’s messages and had nothing to add yet.' : 'Say something to start.'}</div> : null}
      {chat.length > rows.length ? <button className="btn ghost sm" onClick={showMore}>Show earlier messages</button> : older && hasHistory ? <button className="btn ghost sm" onClick={() => setHistoryFor(id)}>Show earlier messages</button> : older ? <div className="faint">Only recent messages are available.</div> : null}
      {rows.map((e) => { const row = 'steps' in e ? <StepCard key={e.key} run={e} sessionId={id} pointer={e.key === pointerKey ? side?.pointer?.label : undefined} onPointer={onPointer} changes={e.key === changesKey ? changes?.pointer : undefined} onChanges={review ? onChanges : undefined} running={active && e.key === turns.newestSteps && (e.steps.some((st) => !st.done) || !turns.textAfter)} /> : isComponentRow(e) ? <ComponentRow key={e.key} componentId={e.component} sessionId={id} view={componentsById.get(e.component)} agentName={providerName(s.provider)} onPutBackText={onPutBackText} pointerRev={revs.get(e.component)} type={componentPointerOf(e.detail)?.type} blocked={sendBlock} retryHold={retryHolds.has(e.component)} /> : e.kind === 'state' ? pictureNoteOf(e.detail) ? <PictureNoteRow key={e.key} row={e} /> : <MediaResultRow key={e.key} row={e} provider={s.provider} /> : <MessageRowView key={e.key} row={e} provider={s.provider} issueCtx={issueCtx} named={e.kind !== 'text'} note={e.kind === 'user' && e.actionId ? noteOf(actions.get(e.actionId), putBackDone.has(e.actionId), s, data.actions, preflight) : undefined} onPutBack={onPutBack} />; const headAt = turns.heads.has(e.key) ? ('steps' in e ? e.startedAt : e.at ?? e.observedAt) : undefined; return turns.heads.has(e.key) ? <Fragment key={e.key}><AgentHead slot={ident.slot} name={agentName} sub={headSub} title={headTitle} at={headAt} time={headAt && !Number.isNaN(Date.parse(headAt)) ? hhmm(headAt) : undefined} pill={e.key === turns.lastHead && active ? turnPill(s.execution) : undefined} />{row}</Fragment> : row; })}
      {pending.shown.map((e) => <EchoRow key={`echo:${e.localId}`} echo={e} sessionId={id} onRetry={retryEcho} onPutBack={putBackEcho} onDiscard={(echo) => outbox.remove(id, [echo.localId])} />)}
      {preflight && !preflightOnMessage ? <div className="managed-send-note quiet" role="status">{preflight.text}</div> : null}
      {/* the waiting request at the thread's end, under the reply that led to it (2026-12-01, slice 2: Beautiful UI's
          harness puts its card in the thread); the Requests panel draws the same card */}
      {requests.length === 1 ? <details open key={requests[0]!.id} className="managed-inline-request tp-request"><summary>{markedRequestText(requests[0]!.title)}</summary><RequestCard request={requests[0]!} refresh={() => sessionQuery(id).refresh()} /></details> : null}
      </div>
    </div>
    <div className="tp-fade" aria-hidden />
    <div className="tp-dock" ref={dockRef}>
    <div className="tp-dock-notes">
    <ComponentsList sessionId={id} total={data.componentsTotal ?? 0} agentName={providerName(s.provider)} byId={componentsById} components={data.components ?? []} drawn={drawnComponents} onPutBackText={onPutBackText} blocked={sendBlock} retryHolds={retryHolds} />
    {showUnsent && records.earlier.length ? <div className="managed-earlier" role="group" aria-label="Unsent messages">{records.earlier.map((a) => record(a, true))}<button className="btn ghost sm" onClick={() => setShowUnsent(false)}>Hide unsent messages</button></div> : null}
    {/* a message on its way is already in the transcript above; Interrupt stops it */}
    {records.current.filter((a) => a.delivery !== 'transmitting').map((a) => record(a))}
    <LimitNotice session={s} actions={data.actions} />
    {s.archivedAt ? null : <ChatUpdate session={s} visible={visible} />}
    {s.modelNote ? <div className="tp-update" role="alert"><span>{s.modelNote}</span></div> : null}
    {server ? <LocalServerBlock server={server} onChange={servers.set} /> : null}
    </div>
    <div className={`ag-composer ag-simple managed-composer tp-composer${drop.dragging && !cannotAttach ? ' att-dragging' : ''}`} {...(cannotAttach ? {} : drop.handlers)}>
      {/* never locked while a send is on its way (package A): the next message can be typed and sent at once */}
      <textarea ref={box} aria-label="Message agent" placeholder={s.heldBy?.blocksSend ? (s.heldBy.state === 'released' ? 'Take it back to send from here…' : 'Lives in the Claude app: reply there, or archive it there and take it back…') : active ? 'Message for the next reply…' : 'Message…'} value={text} maxLength={20000} onChange={(e) => { typedAt.current = Date.now(); draft.edit(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
      <AttachmentChips kind="managed" id={s.id} state={att} disabled={busy} />
      {imageNote ? <div className="faint tiny" role="note">{imageNote}</div> : null}
      {att.issue ? <div className="err" role="alert">{att.issue}</div> : null}
      {draft.error ? <div className="err" role="alert">{draft.error} {draft.conflict ? <><button className="btn ghost sm" onClick={() => void act(async () => { await draft.recover(true); })}>Keep my text against latest draft</button><button className="btn ghost sm" onClick={() => void act(async () => { await draft.recover(false); })}>Load shared draft</button><button className="btn ghost sm" onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: 'Save a new user draft?', message: 'This explicitly replaces the shared draft with the text in this editor and marks it as your new intent. Use handoff review for retained agent-origin text.', confirmLabel: 'Save my new intent', doc }); if (answer.ok) await draft.newUserIntent(); }); }}>Save as a new user intent</button></> : <button className="btn ghost sm" onClick={() => void act(() => draft.retry())}>Check saved draft and retry</button>}</div> : null}
      {issue ? <div className="err" role="alert">{issue}</div> : null}
      <div className="ag-composer-bar tp-bar">
        {cannotAttach ? null : <AttachButton onFiles={att.add} disabled={busy || !!s.archivedAt} />}
        <button className="btn ghost sm tp-more" aria-label="More" title="More" aria-haspopup="menu" onClick={(e) => openMenuAt(e.currentTarget, more(e.currentTarget.ownerDocument), 'More')}><Ellipsis size={15} aria-hidden /></button>
        <span className="grow" />
        <ModelPicker session={s} locked={s.archivedAt ? 'This conversation is archived. Restore it to change its model.' : s.heldBy?.blocksSend ? 'It is open in the Claude app: change the model there, or take it back.' : undefined} onIssue={setIssue} />
        {active ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(async () => { const queued = data.actions.filter(a => a.delivery === 'pending'); if (queued.length && !(await useApp.getState().ask({ title: 'Interrupt and cancel queued messages?', message: `${queued.length} queued message(s) will stay in the delivery history with their text, and will not be sent.`, confirmLabel: 'Interrupt and cancel queue', doc: transcript.current?.ownerDocument })).ok) return; await managedApi.action(id, 'interrupt'); })}><CircleStop size={14} /> Interrupt</button> : null}
        {draft.handoffDispatchId ? <button className="btn primary sm" disabled={busy || !!draft.error} onClick={() => void act(async () => { const d = await api.dispatch(draft.handoffDispatchId!); if (d.kind === 'handoff' && !d.source.key) throw new Error('The original handoff isn’t available. Check its record in the outbox.'); const saved = await draft.save(); useApp.getState().setModal({ kind: 'handoff', projectId: d.projectId, sourceKey: d.source.key, targetKey: d.target.key, mode: d.kind, text: saved.text, restoredDraft: { sessionId: id, version: saved.version, dispatchId: draft.handoffDispatchId! } }); })}>Review restored handoff</button> : <button className={`btn primary sm tp-send${active ? ' is-queue' : ''}`} aria-label={active ? 'Queue for next reply' : 'Send message'} title={active ? 'Queue for the next reply (Enter)' : 'Send (Enter)'} disabled={!text.trim() || !version || !sendable || !!draft.error || att.uploading} onClick={send}><ArrowUp size={15} aria-hidden />{active ? <span>Queue</span> : null}</button>}
      </div>
    </div>
    </div>
    </div>
    {hasHistory && visible && historyFor === id && <SavedMessages key={id} id={id} provider={s.provider} close={() => setHistoryFor(undefined)} />}
  </div>;
}

/** Where the turns begin (steps.ts turnHeads), the newest head, the newest step card, and whether the agent's text came
 * after that card (then its turn has moved on from it). */
function turnLayout(rows: readonly Row[]): { heads: ReadonlySet<string>; lastHead?: string; newestSteps?: string; textAfter: boolean } {
  const heads = turnHeads(rows);
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i--) if ('steps' in rows[i]!) { at = i; break; }
  const textAfter = at >= 0 && rows.slice(at + 1).some((r) => !('steps' in r) && r.kind === 'text');
  return { heads: new Set(heads), lastHead: heads.at(-1), newestSteps: at >= 0 ? rows[at]!.key : undefined, textAfter };
}

/** The journal keeps this diagnostic after the wait. Show it only for the send still preparing to go out. */
function openCodePreflight(data: LiveSnapshot | undefined): RowNote | undefined {
  if (!data) return undefined;
  const s = data.session;
  if (s.provider !== 'opencode' || s.execution !== 'starting' || !s.activeAction) return undefined;
  const action = data.actions.find(a => a.id === s.activeAction);
  if (!action || action.kind !== 'send' || action.delivery !== 'transmitting' || action.terminalResult) return undefined;
  if (action.stage && action.stage !== 'preparing' && action.stage !== 'preflight') return undefined;
  if (data.custody?.actionId === action.id && data.custody.submitted) return undefined;
  const matches = (e: ManagedEvent) => e.kind === 'diagnostic' && e.sourceId === 'runtime-preflight' && e.actionId === action.id && e.generation === action.generation;
  const event = data.live?.find(matches) ?? data.events.find(matches);
  return event?.text ? { tone: 'quiet', text: event.text, actionId: action.id, recover: false, putBack: false, announce: true } : undefined;
}

/** What a user row says about its send (outbox.ts sendNote), and whether its text can still go back to the composer. */
function noteOf(action: ManagedAction | undefined, putBack: boolean, session: { activeAction?: string; execution: string }, all: ManagedAction[], preflight?: RowNote): RowNote | undefined {
  if (preflight && preflight.actionId === action?.id) return preflight;
  const note = sendNote(action, !!action && action.delivery === 'pending' && queuedBehind(action, session, all));
  return note && action ? { ...note, actionId: action.id, recover: !!note.recover && !putBack, putBack } : undefined;
}
type RowNote = { tone: 'quiet' | 'warn'; text: string; actionId: string; recover: boolean; putBack: boolean; announce?: true };
const sameNote = (a: RowNote | undefined, b: RowNote | undefined) => a === b || !!a && !!b && a.text === b.text && a.recover === b.recover && a.putBack === b.putBack && a.tone === b.tone && a.announce === b.announce;
/** What became of a message that is not on its way, in plain words. */
const SEND_WORDS: Partial<Record<ManagedAction['delivery'], string>> = { pending: 'Next', held: 'On hold', failed: 'Not completed', unknown: 'May not have arrived', cancelled: 'Cancelled' };
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * One message row. Only a row whose words, time or note changed renders again (package A): a streaming reply re-renders
 * its own row, never the transcript. named false: the agent's text under its turn's head (TurnParts.tsx), which already
 * names it; the row keeps its time and its controls.
 */
const MessageRowView = memo(function MessageRowView({ row: e, provider, note, onPutBack, issueCtx, named = true }: { row: MessageRow; provider: Backend; note?: RowNote; onPutBack: (actionId: string) => void; issueCtx?: { conversationId: string; label: string; projectId?: string }; named?: boolean }) {
  const room = e.kind === 'user' ? deliveredMessage(e.text) : undefined, said = e.kind === 'user' ? undefined : agentProse(e.text);
  // the person's answer to a question (2026-11-25, docs/COMPONENTS.md): one quiet line says so, under their own message
  const reply = e.kind === 'user' ? replyRefOf(e.detail) : undefined, answer = reply ? replyBody(reply) : undefined;
  return <article className={`managed-message ${e.kind}${e.kind === 'user' ? ' tp-you' : ''}${e.seq === 0 ? ' provisional' : ''}`}>
    <div className={named || e.kind === 'user' ? 'managed-message-meta' : 'managed-message-meta tp-row-tools'}>{e.kind === 'user' ? e.detail?.provenance === 'swarm' ? 'Swarm' : e.detail?.provenance === 'agent-review' ? 'Another agent' : e.detail?.provenance === 'handoff' ? 'Handoff' : room?.assignment ?? room?.from ?? 'You' : named ? providerName(provider) : null}{named || e.kind === 'user' ? ' ' : null}<time>{hhmm(e.at ?? e.observedAt)}</time>{issueCtx ? <FileIssueButton message={{ conversationKind: 'managed', conversationId: issueCtx.conversationId, seq: e.seq, label: issueCtx.label, who: e.kind === 'user' ? (e.detail?.provenance === 'swarm' ? 'Swarm' : 'You') : providerName(provider), text: room ? room.text : said ? said.text : e.text, ...(issueCtx.projectId ? { projectId: issueCtx.projectId } : {}) }} /> : null}{e.kind === 'user' ? null : <CopyReply text={e.text} />}</div>
    {answer ? <><div className="managed-message-text">{answer.labels.join(', ')}{answer.own ? <>{answer.labels.length ? <br /> : null}<span className="managed-reply-own">{answer.own}</span></> : null}</div><div className="managed-reply-note" role="note"><Reply size={13} aria-hidden /><span>{replyNote(providerName(provider), reply?.reply)}</span></div></> : room ? room.assignment ? <Folded text={room.text} short>{room.text}</Folded> : <div className="managed-message-text">{room.text}</div> : e.kind === 'user' ? <div className="managed-message-text">{e.text}</div> : <>{said!.text ? <ReplyMarkdown text={said!.text} className="managed-message-text" /> : null}{said!.actions.map((words, i) => <div key={i} className="managed-did"><Check size={13} aria-hidden /><span>{words}</span></div>)}</>}
    {e.kind === 'user' ? <MessageAttachments value={e.detail?.attachments as SentAttachments | undefined} /> : null}
    {e.outsideRestore ? <div className="managed-history-note" role="note">Not part of the restored database</div> : null}
    {note ? <div className={`managed-send-note ${note.tone}`} role={note.announce || note.tone === 'warn' ? 'status' : undefined}>{note.text}{note.recover ? <button className="btn ghost sm" onClick={() => onPutBack(note.actionId)}>Put back in composer</button> : note.putBack && note.tone === 'warn' ? <span className="faint"> · its text went back to the composer</span> : null}</div> : null}
  </article>;
}, (a, b) => a.row.key === b.row.key && a.row.outsideRestore === b.row.outsideRestore && a.row.text === b.row.text && a.row.detail === b.row.detail && a.row.at === b.row.at && a.row.observedAt === b.row.observedAt && a.row.seq === b.row.seq && a.provider === b.provider && a.onPutBack === b.onPutBack && a.issueCtx === b.issueCtx && a.named === b.named && sameNote(a.note, b.note));

/**
 * What became of the pictures attached to the message above (2026-11-23, shared/picture-note.ts): seen as pictures by the
 * model, or the plain reason they reached it as a path only. One quiet line under the message, as its send note is.
 */
const PictureNoteRow = memo(function PictureNoteRow({ row: e }: { row: MessageRow }) {
  const n = pictureNoteOf(e.detail);
  if (!n) return null;
  const seen = n.seen.length > 0;
  return <div className={`managed-picture-note${seen ? ' seen' : ''}`} role="note">{seen ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}<span>{n.words}</span></div>;
});

/**
 * A picture or a video one of the app's own tools made for this agent (media_result, 2026-11-23; shared/local-media-note.ts):
 * drawn as Creative Studio draws a result, each file from its own file route by the run's id, with the description and where
 * the file is on disk. A file no longer there (moved, or the result removed from the gallery) says so in place of the picture.
 */
const MediaResultRow = memo(function MediaResultRow({ row: e, provider }: { row: MessageRow; provider: Backend }) {
  const m = mediaNoteOf(e.detail);
  const [gone, setGone] = useState<Record<number, true>>({});
  if (!m) return null;
  return <article className="managed-message text media" aria-label={`${providerName(provider)} made ${m.kind === 'video' ? 'a video' : 'a picture'} with ${m.recipeName}`}>
    <div className="managed-message-meta">{providerName(provider)} · {m.recipeName} <time>{hhmm(e.at ?? e.observedAt)}</time></div>
    <div className="managed-media">{m.files.map((f) => gone[f.index]
      ? <div key={f.index} className="managed-media-missing">{f.filename} is not shown: it was moved, or removed from Creative Studio&apos;s gallery.</div>
      : f.kind === 'image'
        ? <a key={f.index} href={mediaFileUrl(m.runId, f.index)} target="_blank" rel="noreferrer" title={f.path ?? f.filename}><img src={mediaFileUrl(m.runId, f.index)} alt={m.prompt.slice(0, 200)} loading="lazy" onError={() => setGone((g) => ({ ...g, [f.index]: true }))} /></a>
        : <video key={f.index} src={mediaFileUrl(m.runId, f.index)} controls playsInline preload="metadata" aria-label={m.prompt.slice(0, 200)} onError={() => setGone((g) => ({ ...g, [f.index]: true }))} />)}</div>
    <div className="managed-media-caption">{m.prompt}{m.seconds !== undefined ? ` · made in ${m.seconds} s` : ''}{m.files.map((f) => f.path ? <div key={f.index}><code>{f.path}</code></div> : null)}</div>
  </article>;
}, (a, b) => a.row.key === b.row.key && a.row.detail === b.row.detail && a.provider === b.provider);

/** A message on its way, before the journal's record of it is here (outbox.ts): what happened to it, and what can be done. */
function EchoRow({ echo, sessionId, onRetry, onPutBack, onDiscard }: { echo: Echo; sessionId: string; onRetry: (echo: Echo) => void; onPutBack: (echo: Echo) => void; onDiscard: (echo: Echo) => void }) {
  // keypress to echo, measured where the browser lays the row out (performance marks, read by the QA measurement)
  useLayoutEffect(() => { try { performance.measure(`aos:echo-shown:${echo.localId}`, `aos:echo:${echo.localId}`); } catch { /* no mark: put back, or a reload */ } }, [echo.localId]);
  const state = echo.state === 'sending' ? 'Sending…' : echo.state === 'accepted' ? 'Sent' : echo.state === 'lost' ? 'Not confirmed' : 'Not sent';
  return <article className={`managed-message user tp-you echo e-${echo.state}`} aria-label={`Your message · ${state}`}>
    <div className="managed-message-meta">You <time>{hhmm(echo.createdAt)}</time> <span className="faint">· {state}</span></div>
    <div className="managed-message-text">{echo.text}</div>
    <MessageAttachments value={echo.attachments.length ? { kind: 'managed', conversationId: sessionId, files: echo.attachments } : undefined} />
    {echo.state === 'refused' || echo.state === 'lost' ? <div className="managed-send-note warn" role="alert">{echo.error ?? 'It was not sent.'}
      {echo.state === 'lost' ? <button className="btn ghost sm" onClick={() => onRetry(echo)}>Retry</button> : <><button className="btn ghost sm" onClick={() => onPutBack(echo)}>Put back in composer</button><button className="btn ghost sm" onClick={() => onRetry(echo)}>Send again</button><button className="btn ghost sm" onClick={() => onDiscard(echo)}>Discard</button></>}
    </div> : null}
  </article>;
}

// the in-turn request card lives with the question component it shares its form elements with (components/RequestCard.tsx);
// exported here too, where the Requests panel, a team's requests and the setup guide have always taken it
export { RequestCard };

// a run of tool calls as one card, its chips and the agent's head at the start of each turn: TurnParts.tsx (2026-11-30)

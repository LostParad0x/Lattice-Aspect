import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, dropCursor } from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import * as Y from 'yjs';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import { CircleAlert, Copy, MessageSquarePlus, RefreshCw, Wand2, X } from 'lucide-react';
import { identity } from '@shared/identity';
import { DOC_LIVE_LIMITS, type DocListEntry, type DocSuggestionView, type DocThreadView } from '@shared/collab/doc-live';
import { ApiError } from '../../api';
import { subscribeCollab } from '../../queries/live';
import { onThemeFor } from '../../themes/useTheme';
import { defaultEditorColors, editorTheme, languageFor, themeCompartment } from '../../panels/editor/cm';
import { StateTag } from '../ProjectsView';
import { docsApi, docToken } from './api';
import { setAnchors, setPeers, sharedMarks, type AnchorMark, type PeerMark } from './cursors';
import { LiveDoc, type SocketLike } from './live';
import { docRefusalWords, liveWords, personOf, type PersonLabel } from './words';

/**
 * One open shared document (package 4E): the live editor, who else is in it, its comments and suggestions, and its save
 * state in words. Loaded only when a document is opened, so CodeMirror and Yjs stay out of the panel until then.
 *
 * The editor is CodeMirror 6 bound to the document's Y.Text with y-codemirror.next: typing changes the page's own copy
 * first and is sent behind it (live.ts); undo undoes only this person's own changes (Yjs' undo manager, scoped to this
 * editor's transactions), and the editor keeps no history of its own for a shared file. Other people's carets carry their
 * names (cursors.ts); a list above the text says who is here and on which line, for a screen reader and the keyboard.
 */

const wsBase = (): string => `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
const lineOf = (text: Y.Text, pos: number): number => { const s = text.toString(); let n = 1; for (let i = 0; i < Math.min(pos, s.length); i++) if (s.charCodeAt(i) === 10) n++; return n; };

export interface DocPaneProps {
  projectId: string;
  entry: DocListEntry;
  labels: Map<string, PersonLabel>;
  thisDevice: string | null;
  /** Something changed the person did (a checkpoint, a decided suggestion): lists read again. */
  onChanged(): void;
  onClose(): void;
}

interface Selection { from: number; to: number }

export default function DocPane({ projectId, entry, labels, thisDevice, onChanged, onClose }: DocPaneProps) {
  const live = useMemo(() => new LiveDoc({ projectId, docId: entry.docId, base: wsBase(), token: docToken, open: (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike }), [projectId, entry.docId]);
  useEffect(() => () => live.destroy(), [live]);
  const state = useSyncExternalStore(useCallback((fn: () => void) => live.subscribe(fn), [live]), () => live.state);
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const editable = useRef(new Compartment());
  const [sel, setSel] = useState<Selection>({ from: 0, to: 0 });
  const [notice, setNotice] = useState<string | null>(null);
  const writable = state.writable && entry.writable && state.status === 'live';

  // the editor, made again only when the Y.Doc is replaced (a reset); read-only and theme change in place
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const undoManager = new Y.UndoManager(live.text);
    let colors = defaultEditorColors();
    const v = new EditorView({
      parent: el,
      state: EditorState.create({
        doc: live.text.toString(),
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), drawSelection(), dropCursor(), indentOnInput(), bracketMatching(),
          highlightActiveLine(), highlightSelectionMatches(), search({ top: true }),
          keymap.of([...yUndoManagerKeymap, ...defaultKeymap, ...searchKeymap, indentWithTab]),
          languageFor(entry.path), themeCompartment.of(editorTheme(colors)), EditorView.lineWrapping,
          editable.current.of([EditorState.readOnly.of(true), EditorView.editable.of(false)]),
          yCollab(live.text, null, { undoManager }),
          sharedMarks(),
          // one change inserts at most what one push carries; a larger paste is refused with words, not sent in half
          EditorState.transactionFilter.of((tr) => {
            if (!tr.docChanged || tr.annotation(ySyncAnnotation)) return tr;
            let inserted = 0;
            tr.changes.iterChanges((_fa, _ta, _fb, _tb, ins) => { inserted += ins.length; });
            if (inserted <= DOC_LIVE_LIMITS.insertChars) return tr;
            setNotice(`A shared document takes at most ${DOC_LIVE_LIMITS.insertChars.toLocaleString()} characters in one change. Paste it in parts.`);
            return [];
          }),
          EditorView.updateListener.of((u) => {
            if (!u.selectionSet && !u.docChanged) return;
            const m = u.state.selection.main;
            setSel({ from: m.from, to: m.to });
            live.setCursor({ anchor: m.anchor, head: m.head });
          }),
          EditorView.contentAttributes.of({ 'aria-label': `Shared text of ${entry.path}` }),
        ],
      }),
    });
    view.current = v;
    const offTheme = onThemeFor(() => host.current, (tv) => { if (tv.compiled.editor === colors) return; colors = tv.compiled.editor; v.dispatch({ effects: themeCompartment.reconfigure(editorTheme(colors)) }); });
    return () => { offTheme(); undoManager.destroy(); v.destroy(); view.current = null; };
  }, [live, state.generation, entry.path]);

  useEffect(() => {
    view.current?.dispatch({ effects: editable.current.reconfigure([EditorState.readOnly.of(!writable), EditorView.editable.of(writable)]) });
  }, [writable, state.generation]);

  // other people's carets, resolved against this page's copy each time the engine passes them on
  const peers = useMemo(() => state.peers.filter((p) => p.deviceId !== thisDevice).map((p) => {
    const abs = (r: Y.RelativePosition | null) => (r ? Y.createAbsolutePositionFromRelativePosition(r, live.doc)?.index ?? null : null);
    const a = abs(p.anchor), h = abs(p.head);
    const who = personOf(labels, p.deviceId);
    return { deviceId: p.deviceId, who, from: a, to: h };
  }), [state.peers, labels, live, thisDevice]);
  useEffect(() => {
    const marks: PeerMark[] = peers.filter((p) => p.to !== null).map((p) => ({ key: p.deviceId, name: p.who.name, color: identity(p.who.slot).color, from: p.from ?? p.to!, to: p.to!, head: p.to! }));
    view.current?.dispatch({ effects: setPeers.of(marks) });
  }, [peers, state.generation]);

  // comments and suggestions: read when opened and when the project changes
  const [threads, setThreads] = useState<{ threads: DocThreadView[]; suggestions: DocSuggestionView[] } | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const readThreads = useCallback(() => {
    docsApi.comments(projectId, entry.docId).then((r) => { setThreads(r); setThreadsError(null); }, (e: unknown) => setThreadsError(e instanceof ApiError ? docRefusalWords(e.code, e.message) : 'Comments could not be read.'));
  }, [projectId, entry.docId]);
  useEffect(() => { readThreads(); return subscribeCollab((c) => { if (c.p === projectId) readThreads(); }); }, [readThreads, projectId]);
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    const marks: AnchorMark[] = [];
    for (const t of threads?.threads ?? []) if (!t.resolved && t.anchor.status === 'anchored') marks.push({ id: t.id, from: t.anchor.from!, to: t.anchor.to!, kind: 'comment', focused: focus === t.id });
    for (const s of threads?.suggestions ?? []) if (s.status === 'open' && s.anchor.status === 'anchored') marks.push({ id: s.id, from: s.anchor.from!, to: s.anchor.to!, kind: 'suggestion', focused: focus === s.id });
    view.current?.dispatch({ effects: setAnchors.of(marks) });
  }, [threads, focus, state.generation]);

  const show = (id: string, from: number | null, to: number | null) => {
    setFocus(id);
    const v = view.current;
    if (!v || from === null || to === null) return;
    v.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
    v.focus();
  };

  const [busy, setBusy] = useState<string | null>(null);
  const act = async (what: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(what);
    try { await fn(); if (done) setNotice(done); readThreads(); onChanged(); }
    catch (e) { setNotice(e instanceof ApiError ? docRefusalWords(e.code, e.message) : 'That did not work.'); }
    finally { setBusy(null); }
  };

  // composing a comment or a suggestion on the selection
  const [compose, setCompose] = useState<{ kind: 'comment' | 'suggest'; from: number; to: number; body: string; note: string } | null>(null);
  const hasSel = sel.to > sel.from;
  const positionsSure = state.unsent === 0 && state.status === 'live';
  const why = !hasSel ? 'Select some text first.' : !positionsSure ? 'Wait until your changes are sent, so the place is the same for everyone.' : null;

  const w = liveWords(state);
  const here = peers.filter((p) => p.to !== null);

  return <div className="sdoc-pane">
    <header className="sdoc-pane-head">
      <div className="sdoc-pane-title">
        <h4 title={entry.path}>{entry.path}</h4>
        <p className="sdoc-status" role="status" aria-live="polite"><StateTag tone={w.tone} label={w.label} />{w.detail ? <span className="faint"> · {w.detail}</span> : null}</p>
      </div>
      <span className="grow" />
      {state.status === 'reconnecting' || state.status === 'closed' ? <button className="btn sm" onClick={() => live.retry()}><RefreshCw size={12} aria-hidden /> {state.status === 'closed' ? 'Open again here' : 'Try now'}</button> : null}
      {entry.writable ? <button className="btn sm" disabled={!!busy || state.unsent > 0 || state.status !== 'live'} title={state.status !== 'live' ? 'Wait until the document is open.' : state.unsent > 0 ? 'Wait until your changes are sent.' : undefined} onClick={() => void act('checkpoint', () => docsApi.checkpoint(projectId, entry.docId).then((r) => setNotice(`Checkpoint ${r.checkpointId.slice(3, 11)} recorded: builds and agents can name this exact text.`)))}>Checkpoint</button> : null}
      <button className="btn sm ghost" onClick={onClose} aria-label={`Close ${entry.path}`}><X size={12} aria-hidden /> Close</button>
    </header>

    {state.door ? <p className="shp-banner" role="note"><CircleAlert size={14} aria-hidden /><span className="grow">Read-only through remote access. Edit documents on the PC. You can still comment and suggest.</span></p> : null}
    {!state.door && state.status === 'live' && !writable ? <p className="sdoc-note faint">{entry.writable ? 'Waiting for the host to let this PC write. You can read meanwhile.' : `Read-only for you${entry.suggest ? ': select text to comment or suggest' : entry.discuss ? ': select text to comment' : ''}.`}</p> : null}
    {state.message ? <div className="shp-banner" role="alert"><CircleAlert size={14} aria-hidden /><span className="grow">{state.message}</span>{state.status !== 'closed' ? <button className="btn sm ghost" onClick={() => live.dismissMessage()}>Dismiss</button> : null}</div> : null}
    {notice ? <div className="shp-banner" role="status"><span className="grow">{notice}</span><button className="btn sm ghost" onClick={() => setNotice(null)}>Dismiss</button></div> : null}
    {state.kept !== null ? (
      <section className="sdoc-kept" aria-label="Text kept from before">
        <p><b>Text kept for you.</b> This page had changes that could not be sent as they were (the document was reset, or a change was refused). Nothing of it was put into the shared document. Copy what you need.</p>
        <textarea className="textarea" readOnly value={state.kept} aria-label="The text this page had" rows={6} />
        <div className="tl-row">
          <button className="btn sm" onClick={() => { void navigator.clipboard?.writeText(state.kept ?? '').then(() => setNotice('Copied.'), () => setNotice('Copying was refused. Select the text and copy it.')); }}><Copy size={12} aria-hidden /> Copy</button>
          <button className="btn sm ghost" onClick={() => live.dropKept()}>Dismiss</button>
        </div>
      </section>
    ) : null}

    <div className="sdoc-work">
      <div className="sdoc-editor-col">
        <div className="sdoc-here" aria-label="Who else is in this document">
          {here.length ? <>
            <span className="faint">Here now:</span>
            {here.map((p) => <span key={p.deviceId} className="sdoc-person" style={{ ['--ident' as string]: identity(p.who.slot).color }}><i aria-hidden />{p.who.name}<span className="faint"> · line {lineOf(live.text, p.to!)}</span></span>)}
          </> : <span className="faint">{state.status === 'live' ? 'No one else has this document open.' : ' '}</span>}
        </div>
        <div className={`sdoc-editor${state.status === 'live' ? '' : ' waiting'}`} ref={host} />
        {state.status !== 'live' ? <p className="sdoc-loading faint" role="status">{state.status === 'closed' ? (state.message ?? 'Closed.') : state.status === 'reconnecting' ? `Reconnecting${state.retryAt ? ` in about ${Math.max(1, Math.round((state.retryAt - Date.now()) / 1000))} s` : ''}. What you typed stays on screen and is sent once it is back.` : 'Opening the document…'}</p> : null}
      </div>

      <aside className="sdoc-side" aria-label="Comments and suggestions">
        <div className="sdoc-side-actions">
          {entry.discuss ? <button className="btn sm" disabled={!!why || !!compose} title={why ?? undefined} onClick={() => setCompose({ kind: 'comment', from: sel.from, to: sel.to, body: '', note: '' })}><MessageSquarePlus size={12} aria-hidden /> Comment on selection</button> : null}
          {entry.suggest ? <button className="btn sm" disabled={!!why || !!compose} title={why ?? undefined} onClick={() => setCompose({ kind: 'suggest', from: sel.from, to: sel.to, body: live.text.toString().slice(sel.from, sel.to), note: '' })}><Wand2 size={12} aria-hidden /> Suggest a change</button> : null}
        </div>
        {(entry.discuss || entry.suggest) && why && !compose ? <p className="faint tiny">{why}</p> : null}
        {compose ? (
          <form className="sdoc-compose" onSubmit={(ev) => {
            ev.preventDefault();
            const c = compose;
            void act(c.kind, () => (c.kind === 'comment' ? docsApi.comment(projectId, entry.docId, { from: c.from, to: c.to, body: c.body.trim() }) : docsApi.suggest(projectId, entry.docId, { from: c.from, to: c.to, replacement: c.body, ...(c.note.trim() ? { note: c.note.trim() } : {}) })), c.kind === 'comment' ? 'Comment sent.' : 'Suggestion sent.').then(() => setCompose(null));
          }}>
            <p className="sdoc-quote" title="The selected text">“{live.text.toString().slice(compose.from, compose.to).slice(0, 200)}”</p>
            <label className="field"><span className="label">{compose.kind === 'comment' ? 'Comment' : 'Replace it with'}</span>
              <textarea className="textarea" autoFocus rows={compose.kind === 'comment' ? 3 : 4} value={compose.body} maxLength={compose.kind === 'comment' ? 4000 : 64 * 1024} onChange={(e) => setCompose({ ...compose, body: e.target.value })} />
            </label>
            {compose.kind === 'suggest' ? <label className="field"><span className="label">Why (optional)</span><input className="input" value={compose.note} maxLength={4000} onChange={(e) => setCompose({ ...compose, note: e.target.value })} /></label> : null}
            <div className="tl-row">
              <button className="btn sm primary" type="submit" disabled={!!busy || (compose.kind === 'comment' && !compose.body.trim())}>{busy ? 'Sending…' : compose.kind === 'comment' ? 'Send comment' : 'Send suggestion'}</button>
              <button className="btn sm ghost" type="button" onClick={() => setCompose(null)}>Cancel</button>
            </div>
          </form>
        ) : null}
        {threadsError ? <p className="shp-error" role="status">{threadsError} <button className="btn sm ghost" onClick={readThreads}>Read again</button></p> : null}
        {!threads && !threadsError ? <p className="faint tiny" role="status">Reading comments…</p> : null}
        {threads ? <Threads {...{ threads, labels, thisDevice, entry, busy, focus, show, act, projectId }} /> : null}
      </aside>
    </div>
  </div>;
}

function anchorLine(a: DocThreadView['anchor']): string {
  if (a.status === 'orphaned') return 'The text it was on is gone.';
  if (a.status === 'invalid') return 'Its place could not be read.';
  return a.quoteChanged ? 'The text it was on has changed since.' : '';
}

function Threads({ threads, labels, thisDevice, entry, busy, focus, show, act, projectId }: {
  threads: { threads: DocThreadView[]; suggestions: DocSuggestionView[] }; labels: Map<string, PersonLabel>; thisDevice: string | null; entry: DocListEntry; busy: string | null; focus: string | null;
  show: (id: string, from: number | null, to: number | null) => void; act: (what: string, fn: () => Promise<unknown>, done?: string) => Promise<void>; projectId: string;
}) {
  const [reply, setReply] = useState<{ id: string; body: string } | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const open = threads.threads.filter((t) => !t.resolved), resolved = threads.threads.filter((t) => t.resolved);
  const suggestions = threads.suggestions.filter((s) => s.status === 'open'), decided = threads.suggestions.filter((s) => s.status !== 'open');
  const who = (a: { deviceId: string; agent: string | null }) => `${personOf(labels, a.deviceId).name}${a.agent ? ` (agent ${a.agent})` : ''}`;
  if (!threads.threads.length && !threads.suggestions.length) return <p className="faint tiny">No comments or suggestions yet.</p>;
  const thread = (t: DocThreadView) => (
    <li key={t.id} className={`sdoc-thread${focus === t.id ? ' focus' : ''}${t.resolved ? ' resolved' : ''}`} aria-current={focus === t.id ? 'true' : undefined}>
      <button className="sdoc-quote-btn" onClick={() => show(t.id, t.anchor.from, t.anchor.to)} disabled={t.anchor.status !== 'anchored'} aria-label={`Show the commented text: ${t.anchor.quote.slice(0, 80)}`}>“{t.anchor.quote.slice(0, 160)}”</button>
      {anchorLine(t.anchor) ? <p className="faint tiny">{anchorLine(t.anchor)}</p> : null}
      <p className="sdoc-by">{who(t.author)}</p>
      <p className="sdoc-body">{t.body}</p>
      {t.replies.map((r) => <div key={r.id} className="sdoc-reply"><p className="sdoc-by">{who(r.author)}</p><p className="sdoc-body">{r.body}</p></div>)}
      {reply?.id === t.id ? (
        <form className="sdoc-compose" onSubmit={(ev) => { ev.preventDefault(); const b = reply.body.trim(); void act('reply', () => docsApi.comment(projectId, entry.docId, { from: 0, to: 0, body: b, replyTo: t.id }), 'Reply sent.').then(() => setReply(null)); }}>
          <label className="field"><span className="label">Reply</span><textarea className="textarea" autoFocus rows={2} maxLength={4000} value={reply.body} onChange={(e) => setReply({ id: t.id, body: e.target.value })} /></label>
          <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!busy || !reply.body.trim()}>Send reply</button><button className="btn sm ghost" type="button" onClick={() => setReply(null)}>Cancel</button></div>
        </form>
      ) : entry.discuss ? (
        <div className="tl-row">
          <button className="btn sm ghost" onClick={() => setReply({ id: t.id, body: '' })}>Reply</button>
          <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('resolve', () => docsApi.resolveThread(projectId, entry.docId, t.id, !t.resolved), t.resolved ? 'Reopened.' : 'Resolved.')}>{t.resolved ? 'Reopen' : 'Resolve'}</button>
        </div>
      ) : null}
    </li>
  );
  return <>
    {suggestions.length ? <h5 className="sdoc-sub">Suggestions · {suggestions.length}</h5> : null}
    <ul className="sdoc-threads">
      {suggestions.map((s) => {
        const mine = s.author.deviceId === thisDevice;
        return <li key={s.id} className={`sdoc-thread suggestion${focus === s.id ? ' focus' : ''}`} aria-current={focus === s.id ? 'true' : undefined}>
          <button className="sdoc-quote-btn" onClick={() => show(s.id, s.anchor.from, s.anchor.to)} disabled={s.anchor.status !== 'anchored'} aria-label="Show the text it would replace">Replace “{s.anchor.quote.slice(0, 120)}”</button>
          {anchorLine(s.anchor) ? <p className="faint tiny">{anchorLine(s.anchor)}</p> : null}
          <p className="sdoc-by">{who(s.author)} suggests</p>
          <pre className="sdoc-replacement">{s.replacement || '(remove it)'}</pre>
          {s.note ? <p className="sdoc-body">{s.note}</p> : null}
          <div className="tl-row">
            {entry.writable ? <>
              <button className="btn sm primary" disabled={!!busy || s.anchor.status !== 'anchored'} onClick={() => void act('accept', () => docsApi.decide(projectId, entry.docId, s.id, 'accepted').then((r) => { if (!r.applied) throw new ApiError('The text it was on has changed, so it was not applied. It is marked as a conflict.', 409, 'REFUSED'); }), 'Accepted: the change is yours, made now.')}>Accept</button>
              <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('decline', () => docsApi.decide(projectId, entry.docId, s.id, 'declined'), 'Declined.')}>Decline</button>
            </> : null}
            {mine ? <button className="btn sm ghost" disabled={!!busy} onClick={() => void act('withdraw', () => docsApi.decide(projectId, entry.docId, s.id, 'withdrawn'), 'Withdrawn.')}>Withdraw</button> : null}
          </div>
        </li>;
      })}
    </ul>
    {open.length ? <h5 className="sdoc-sub">Comments · {open.length}</h5> : null}
    <ul className="sdoc-threads">{open.map(thread)}</ul>
    {resolved.length || decided.length ? <button className="btn sm ghost" onClick={() => setShowResolved(!showResolved)} aria-expanded={showResolved}>{showResolved ? 'Hide' : 'Show'} resolved and decided ({resolved.length + decided.length})</button> : null}
    {showResolved ? <ul className="sdoc-threads">
      {resolved.map(thread)}
      {decided.map((s) => <li key={s.id} className="sdoc-thread resolved"><p className="sdoc-by">{who(s.author)} suggested · {s.status}</p><pre className="sdoc-replacement">{s.replacement || '(remove it)'}</pre></li>)}
    </ul> : null}
  </>;
}
